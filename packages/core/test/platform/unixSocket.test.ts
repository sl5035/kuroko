import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import {
  clearStaleSocket,
  connectUnixSocket,
  listenUnixSocket,
  SocketInUseError,
  SocketPathTooLongError,
  type SocketConnection,
  type SocketServer
} from "../../src/platform/unixSocket"
import { FakeClock } from "../../src/testing/index"
import { fileMode, leaveStaleSocket, nextUncaughtException, ownTempHome, upgradedSocket } from "./support"

type Frame = string | Uint8Array

/** Listens on a path of the test's own and closes when the test finishes; the clock stands still unless the test moves it. */
async function serve(
  socketPath: string,
  onConnection: (connection: SocketConnection) => void = () => {},
  clock = new FakeClock()
): Promise<SocketServer> {
  const server = await listenUnixSocket(socketPath, onConnection, clock)
  onTestFinished(() => server.close())
  return server
}

function echo(connection: SocketConnection): void {
  connection.onMessage((data) => connection.send(data))
}

function frames(connection: SocketConnection, count: number): Promise<Frame[]> {
  return new Promise((resolve) => {
    const received: Frame[] = []
    connection.onMessage((data) => {
      received.push(data)
      if (received.length === count) resolve(received)
    })
  })
}

function closed(connection: SocketConnection): Promise<void> {
  return new Promise((resolve) => connection.onClose(resolve))
}

/** A path of exactly `bytes` bytes inside the folder. */
function pathOfLength(folder: string, bytes: number): string {
  return path.join(folder, "s".repeat(bytes - Buffer.byteLength(folder) - 1))
}

describe("listenUnixSocket", () => {
  test("serves on a socket file only its owner can use, in a folder only its owner can enter", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket)

    expect(fs.statSync(paths.socket).isSocket()).toBe(true)
    expect(fileMode(paths.socket)).toBe("600")
    expect(fileMode(paths.runDir)).toBe("700")
  })

  test("creates a missing folder for its owner only", async () => {
    const folder = path.join(ownTempHome().home, "fresh", "run")
    await serve(path.join(folder, "core.sock"))

    expect(fileMode(folder)).toBe("700")
  })

  test("tightens a folder that others could enter", async () => {
    const { paths } = ownTempHome()
    fs.chmodSync(paths.runDir, 0o755)
    await serve(paths.socket)

    expect(fileMode(paths.runDir)).toBe("700")
  })

  test("carries text and bytes both ways, as strings and as plain byte arrays at both ends", async () => {
    const { paths } = ownTempHome()
    const atServer: Frame[] = []
    await serve(paths.socket, (connection) => {
      connection.onMessage((data) => {
        atServer.push(data)
        connection.send(data)
      })
    })
    const client = await connectUnixSocket(paths.socket)
    const atClient = frames(client, 2)
    const bytes = Uint8Array.from([0, 1, 2, 253, 254, 255])

    client.send("héllo, 世界")
    client.send(bytes)

    expect(await atClient).toEqual(["héllo, 世界", bytes])
    expect(atServer).toEqual(["héllo, 世界", bytes])
    expect([...atServer, ...(await atClient)].map((frame) => Buffer.isBuffer(frame))).toEqual([false, false, false, false])
  })

  test("a frame sent the moment a client connects is not lost", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket, (connection) => {
      connection.send("first")
      connection.send(Uint8Array.from([7, 8]))
    })

    const client = await connectUnixSocket(paths.socket)

    expect(await frames(client, 2)).toEqual(["first", Uint8Array.from([7, 8])])
  })

  test("works on a path that holds a space", async () => {
    const socketPath = path.join(ownTempHome().home, "with space", "core.sock")
    await serve(socketPath, echo)
    const client = await connectUnixSocket(socketPath)
    const reply = frames(client, 1)

    client.send("over a spaced path")

    expect(await reply).toEqual(["over a spaced path"])
  })

  test("closing one end is heard at the other", async () => {
    const { paths } = ownTempHome()
    const accepted: SocketConnection[] = []
    await serve(paths.socket, (connection) => accepted.push(connection))
    const first = await connectUnixSocket(paths.socket)
    const second = await connectUnixSocket(paths.socket)
    const [firstAtServer, secondAtServer] = accepted
    if (firstAtServer === undefined || secondAtServer === undefined) throw new Error("the server accepted fewer than two connections")
    const heardAtServer = closed(firstAtServer)
    const heardAtClient = closed(second)

    first.close()
    secondAtServer.close()

    await expect(Promise.all([heardAtServer, heardAtClient])).resolves.toEqual([undefined, undefined])
  })

  test("bufferedAmount is zero when nothing is waiting, and counts what a large frame leaves waiting to be written", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket)
    const client = await connectUnixSocket(paths.socket)
    const idle = client.bufferedAmount()

    // More than the socket takes in one write, so part of it is still queued when send returns.
    client.send(new Uint8Array(4 * 1024 * 1024))

    expect(idle).toBe(0)
    expect(client.bufferedAmount()).toBeGreaterThan(0)
  })

  test("a frame callback that throws ends the connection at both ends, and its error is thrown again outside the socket", async () => {
    const { paths } = ownTempHome()
    let droppedAtServer: Promise<void> = Promise.resolve()
    await serve(paths.socket, (connection) => {
      droppedAtServer = closed(connection)
      connection.send("first")
      connection.send("second")
    })
    const failure = new Error("the callback broke")
    const uncaught = nextUncaughtException()
    const client = await connectUnixSocket(paths.socket)
    const droppedAtClient = closed(client)
    const heard: Frame[] = []
    client.onMessage((data) => {
      heard.push(data)
      throw failure
    })

    // An exception left to unwind into the socket would leave it deaf and never closed, at either end.
    await expect(Promise.all([droppedAtClient, droppedAtServer])).resolves.toEqual([undefined, undefined])
    expect(await uncaught).toBe(failure)
    expect(heard).toEqual(["first"])
  })

  test("a connection whose handler throws is dropped, and the server goes on serving the next one", async () => {
    const { paths } = ownTempHome()
    const failure = new Error("the handler broke")
    const uncaught = nextUncaughtException()
    let connections = 0
    await serve(paths.socket, (connection) => {
      connections += 1
      if (connections === 1) throw failure
      echo(connection)
    })

    // Left open, a connection nobody serves would keep its client waiting for answers that never come.
    await expect(closed(await connectUnixSocket(paths.socket))).resolves.toBeUndefined()
    expect(await uncaught).toBe(failure)
    const next = await connectUnixSocket(paths.socket)
    const reply = frames(next, 1)
    next.send("still serving")
    expect(await reply).toEqual(["still serving"])
  })

  test("a close listener that throws does not keep the close listeners behind it from hearing", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket, (connection) => connection.close())
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    const client = await connectUnixSocket(paths.socket)
    client.onClose(() => {
      throw failure
    })

    await expect(closed(client)).resolves.toBeUndefined()
    expect(await uncaught).toBe(failure)
  })

  test("a second listen on a path that is being served throws SocketInUseError and leaves the first serving", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket, echo)
    const again = (): Promise<SocketServer> => listenUnixSocket(paths.socket, () => {}, new FakeClock())

    await expect(again()).rejects.toThrow(SocketInUseError)
    await expect(again()).rejects.toThrow(`cannot listen on ${paths.socket}: a socket file is already there`)

    const client = await connectUnixSocket(paths.socket)
    const reply = frames(client, 1)
    client.send("still here")
    expect(await reply).toEqual(["still here"])
  })

  test("of two listens on one path at the same moment, exactly one serves and the other throws SocketInUseError", async () => {
    const { paths } = ownTempHome()
    const said = (label: string) => (connection: SocketConnection) => connection.send(label)

    const attempts = await Promise.allSettled([serve(paths.socket, said("first")), serve(paths.socket, said("second"))])

    const refusals = attempts.flatMap((attempt): unknown[] => (attempt.status === "rejected" ? [attempt.reason] : []))
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(refusals).toEqual([expect.any(SocketInUseError)])
    // The winner is reachable: the loser did not take the path from under it.
    const [greeting] = await frames(await connectUnixSocket(paths.socket), 1)
    expect(greeting).toBe(attempts[0]?.status === "fulfilled" ? "first" : "second")
  })

  test("does not replace a socket file that is already there, even one nobody answers on", async () => {
    const { paths } = ownTempHome()
    await leaveStaleSocket(paths.socket)
    const before = fs.statSync(paths.socket).ino

    await expect(listenUnixSocket(paths.socket, () => {}, new FakeClock())).rejects.toThrow(SocketInUseError)

    expect(fs.statSync(paths.socket).ino).toBe(before)
  })

  test("close removes the socket file, ends open connections and refuses new ones", async () => {
    const { paths } = ownTempHome()
    const server = await serve(paths.socket)
    const client = await connectUnixSocket(paths.socket)
    const ended = closed(client)

    await server.close()

    await expect(ended).resolves.toBeUndefined()
    expect(fs.existsSync(paths.socket)).toBe(false)
    await expect(connectUnixSocket(paths.socket)).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("close can be called twice, and the path can be served again afterwards", async () => {
    const { paths } = ownTempHome()
    const server = await serve(paths.socket)

    expect(server.close()).toBe(server.close())
    await server.close()
    await serve(paths.socket, echo)

    expect(fs.statSync(paths.socket).isSocket()).toBe(true)
  })

  test("close cuts off a client that never answers the close frame, two seconds after it was asked to go", async () => {
    const { paths } = ownTempHome()
    const clock = new FakeClock()
    const settled: string[] = []
    let dropped: Promise<unknown> = Promise.resolve()
    const server = await serve(
      paths.socket,
      (connection) => {
        dropped = closed(connection).then(() => settled.push("connection dropped"))
      },
      clock
    )
    // It completes the handshake and then reads nothing more, as a suspended process would.
    const silent = await upgradedSocket(paths.socket)
    silent.pause()

    const closing = server.close().then(() => settled.push("server closed"))
    clock.advance(1_999)
    // One round trip to the system, by which a close that did not wait for the client would have shown.
    await expect(connectUnixSocket(paths.socket)).rejects.toMatchObject({ code: "ENOENT" })
    const beforeTheGraceWasOver = [...settled]
    clock.advance(1)
    await Promise.all([closing, dropped])

    expect(beforeTheGraceWasOver).toEqual([])
    expect([...settled].sort()).toEqual(["connection dropped", "server closed"])
  })

  test("close sets its timer aside once every client has gone, so nothing is left pending", async () => {
    const { paths } = ownTempHome()
    const clock = new FakeClock()
    const fired: string[] = []
    const server = await serve(paths.socket, () => {}, clock)
    const client = await connectUnixSocket(paths.socket)
    const ended = closed(client)

    await server.close()
    await ended
    // A timer set later than the cut-off: had the cut-off still been pending, it would have run first.
    clock.setTimeout(() => fired.push("later"), 2_000)
    clock.advance(2_000)

    expect(fired).toEqual(["later"])
  })

  test("close lets a frame that is still being written reach the client", async () => {
    const { paths } = ownTempHome()
    const large = new Uint8Array(4 * 1024 * 1024).fill(7)
    const server = await serve(paths.socket, (connection) => connection.send(large))
    const client = await connectUnixSocket(paths.socket)
    const received = frames(client, 1)

    await server.close()

    const [frame] = await received
    expect(frame).toHaveLength(large.length)
  })

  test("a client that breaks the protocol is closed with a protocol error, and the server carries on", async () => {
    const { paths } = ownTempHome()
    let dropped: Promise<void> = Promise.resolve()
    await serve(paths.socket, (connection) => {
      dropped = closed(connection)
      echo(connection)
    })
    const raw = await upgradedSocket(paths.socket)

    // A text frame with no mask, which a client is never allowed to send.
    raw.write(Uint8Array.from([0x81, 0x02, 0x68, 0x69]))
    const [reply] = await once(raw, "data")
    raw.end()
    await dropped

    expect(reply).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xea]))
    const client = await connectUnixSocket(paths.socket)
    const echoed = frames(client, 1)
    client.send("still serving")
    expect(await echoed).toEqual(["still serving"])
  })

  test("refuses a path longer than 103 bytes, stating the length and the limit, before creating anything", async () => {
    const folder = path.join(ownTempHome().home, "run2")
    const tooLong = pathOfLength(folder, 104)

    const listen = (): Promise<SocketServer> => listenUnixSocket(tooLong, () => {}, new FakeClock())

    await expect(listen()).rejects.toThrow(SocketPathTooLongError)
    await expect(listen()).rejects.toThrow(`the socket path ${tooLong} is 104 bytes long; the limit is 103`)
    expect(fs.existsSync(folder)).toBe(false)
  })

  test("counts a path's length in bytes, and serves one of exactly 103", async () => {
    const { home } = ownTempHome()
    const longest = pathOfLength(home, 103)
    const accented = path.join(home, "é".repeat(Math.ceil((104 - Buffer.byteLength(home) - 1) / 2)))

    await serve(longest, echo)

    expect(Buffer.byteLength(longest)).toBe(103)
    expect(accented.length).toBeLessThan(104)
    await expect(listenUnixSocket(accented, () => {}, new FakeClock())).rejects.toThrow(SocketPathTooLongError)
  })
})

describe("clearStaleSocket", () => {
  test("removes a socket file nobody answers on, after which the path can be served", async () => {
    const { paths } = ownTempHome()
    await leaveStaleSocket(paths.socket)
    await expect(connectUnixSocket(paths.socket)).rejects.toMatchObject({ code: "ECONNREFUSED" })

    await clearStaleSocket(paths.socket)
    const gone = !fs.existsSync(paths.socket)
    await serve(paths.socket, echo)
    const client = await connectUnixSocket(paths.socket)
    const reply = frames(client, 1)
    client.send("fresh")

    expect(gone).toBe(true)
    expect(await reply).toEqual(["fresh"])
    expect(fileMode(paths.socket)).toBe("600")
  })

  test("throws SocketInUseError when something answers on the path, and leaves it serving", async () => {
    const { paths } = ownTempHome()
    await serve(paths.socket, echo)

    await expect(clearStaleSocket(paths.socket)).rejects.toThrow(SocketInUseError)
    await expect(clearStaleSocket(paths.socket)).rejects.toThrow(
      `something answers on ${paths.socket}: a running core already owns this data folder`
    )

    const client = await connectUnixSocket(paths.socket)
    const reply = frames(client, 1)
    client.send("still here")
    expect(await reply).toEqual(["still here"])
  })

  test("does nothing when the path holds no file, or its folder does not exist", async () => {
    const { home, paths } = ownTempHome()

    await expect(clearStaleSocket(paths.socket)).resolves.toBeUndefined()
    await expect(clearStaleSocket(path.join(home, "absent", "core.sock"))).resolves.toBeUndefined()
    expect(fs.existsSync(path.join(home, "absent"))).toBe(false)
  })

  test("refuses a path longer than 103 bytes, as listening on it would", async () => {
    const tooLong = pathOfLength(ownTempHome().home, 104)

    await expect(clearStaleSocket(tooLong)).rejects.toThrow(SocketPathTooLongError)
  })
})

describe("connectUnixSocket", () => {
  test("rejects with the system's error when no socket is there", async () => {
    const { paths } = ownTempHome()

    await expect(connectUnixSocket(paths.socket)).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("rejects a path longer than 103 bytes, stating the length and the limit, where the system would only say EINVAL", async () => {
    const tooLong = pathOfLength(ownTempHome().home, 104)

    await expect(connectUnixSocket(tooLong)).rejects.toThrow(SocketPathTooLongError)
    await expect(connectUnixSocket(tooLong)).rejects.toThrow(`the socket path ${tooLong} is 104 bytes long; the limit is 103`)
  })
})
