import { once } from "node:events"
import http from "node:http"
import net from "node:net"
import { describe, expect, onTestFinished, test } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"
import { createAllowList, HostNotAllowedError } from "../../src/platform/http"
import {
  createWebSockets,
  decodeFrame,
  HANDSHAKE_TIMEOUT_MS,
  HandshakeRefusedError,
  HandshakeTimeoutError,
  type ClientSocket
} from "../../src/platform/websockets"
import { MemoryLogger } from "../../src/testing/index"
import { CountingClock, nextUncaughtException, portOf, unusedLoopbackHost } from "./support"

// The peer in these tests is a server on this machine's loopback interface, the one place the seam allows plain ws to.
// Addresses that must be refused end in .invalid, which never resolves, so even a broken check could reach no real host.
type Frame = string | Uint8Array

/** A WebSocket server on a loopback port the system picks, closed with its connections when the test finishes. */
async function loopbackServer(onConnection: (socket: WebSocket, request: http.IncomingMessage) => void): Promise<string> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 })
  server.on("connection", onConnection)
  await once(server, "listening")
  onTestFinished(async () => {
    for (const socket of server.clients) socket.terminate()
    server.close()
    await once(server, "close")
  })
  return `127.0.0.1:${portOf(server)}`
}

/**
 * A server on a loopback port that takes a connection and never answers the handshake asked of it, as a network that
 * swallows the request does. `accepted` resolves with the first connection it took.
 */
async function mutePeer(): Promise<{ host: string; accepted: Promise<net.Socket> }> {
  const taken = new Set<net.Socket>()
  // What arrives is read and dropped, so that the peer notices when the other side has gone.
  const server = net.createServer((socket) => void taken.add(socket.resume()))
  const accepted = once(server, "connection").then(([socket]) => socket as net.Socket)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    for (const socket of taken) socket.destroy()
    server.close()
  })
  return { host: `127.0.0.1:${portOf(server)}`, accepted }
}

/** The seam on a clock that stands still, so that its wait for a handshake ends only when a test moves the clock past it. */
function seam(hosts: string[]) {
  const logger = new MemoryLogger()
  const clock = new CountingClock()
  return { logger, clock, sockets: createWebSockets({ allowList: createAllowList(hosts), clock, logger }) }
}

function opened(socket: ClientSocket): Promise<void> {
  return new Promise((resolve) => socket.onOpen(resolve))
}

function closed(socket: ClientSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => socket.onClose((code, reason) => resolve({ code, reason })))
}

function frames(socket: ClientSocket, count: number): Promise<Frame[]> {
  return new Promise((resolve) => {
    const received: Frame[] = []
    socket.onMessage((data) => {
      received.push(data)
      if (received.length === count) resolve(received)
    })
  })
}

describe("createWebSockets", () => {
  test.each([
    [
      "a host that is not on the list",
      "wss://other.example.invalid/v1/listen?token=abc123",
      "other.example.invalid",
      "the host is not on the allow-list"
    ],
    [
      "an allowed host on another port",
      "wss://stream.example.invalid:8443/",
      "stream.example.invalid:8443",
      "the host is not on the allow-list"
    ],
    [
      "plain ws to an allowed host",
      "ws://stream.example.invalid/v1",
      "stream.example.invalid",
      "plain ws is allowed only to a loopback host"
    ],
    ["a loopback host that is not on the list", "ws://127.0.0.1:8080/", "127.0.0.1:8080", "the host is not on the allow-list"],
    ["a loopback host listed without the port", "ws://localhost:8080/", "localhost:8080", "the host is not on the allow-list"],
    [
      "a username and password in the URL",
      "wss://someone:hunter22@stream.example.invalid/",
      "stream.example.invalid",
      "the URL carries a username or password"
    ],
    ["an https URL", "https://stream.example.invalid/v1", "stream.example.invalid", "the URL is not wss"],
    ["text that is not a URL", "not a url", null, "the URL has no host"]
  ])("refuses %s before connecting, and logs a warning with the host only", (_label, url, host, reason) => {
    const { sockets, logger } = seam(["stream.example.invalid", "localhost"])
    let failure: unknown
    try {
      sockets.connect(url)
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(HostNotAllowedError)
    expect(failure).toMatchObject({ message: `request to ${host ?? "an unreadable address"} refused: ${reason}` })
    expect(logger.records).toEqual([{ level: "warn", scope: "ws", event: "refused", fields: { host } }])
    logger.assertNoContent(["listen", "abc123", "someone", "hunter22"])
  })

  test("connects to a loopback host that is on the list with its port, and carries text and bytes both ways", async () => {
    const host = await loopbackServer((peer) => peer.on("message", (data, isBinary) => peer.send(data, { binary: isBinary })))
    const { sockets } = seam([host])
    const socket = sockets.connect(`ws://${host}/echo`)
    const echoed = frames(socket, 2)

    await opened(socket)
    socket.send("héllo, 世界")
    socket.send(Uint8Array.from([0, 1, 2, 253, 254, 255]))

    const [text, bytes] = await echoed
    expect(text).toBe("héllo, 世界")
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(Buffer.isBuffer(bytes)).toBe(false)
    expect(bytes).toEqual(Uint8Array.from([0, 1, 2, 253, 254, 255]))
  })

  test("a frame callback that throws ends the connection, and its error is thrown again outside the socket", async () => {
    let peerSaw: Promise<unknown[]> = Promise.resolve([])
    const host = await loopbackServer((peer) => {
      peerSaw = once(peer, "close")
      peer.send("first")
      peer.send("second")
    })
    const failure = new Error("the callback broke")
    const uncaught = nextUncaughtException()
    const socket = seam([host]).sockets.connect(`ws://${host}/`)
    const closing = closed(socket)
    const heard: Frame[] = []
    socket.onMessage((data) => {
      heard.push(data)
      throw failure
    })

    // An exception left to unwind into the socket would leave it deaf and never closed.
    expect(await closing).toEqual({ code: 1006, reason: "" })
    expect(await uncaught).toBe(failure)
    expect(heard).toEqual(["first"])
    expect(await peerSaw).toEqual([1006, Buffer.alloc(0)])
  })

  test("an error listener that throws does not keep the close from being heard", async () => {
    const host = await unusedLoopbackHost()
    const socket = seam([host]).sockets.connect(`ws://${host}/`)
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    socket.onError(() => {
      throw failure
    })

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
    expect(await uncaught).toBe(failure)
  })

  test("an open listener that throws ends the connection, after the open listeners behind it were told", async () => {
    const host = await loopbackServer(() => {})
    const socket = seam([host]).sockets.connect(`ws://${host}/`)
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    const heard: string[] = []
    socket.onOpen(() => {
      throw failure
    })
    socket.onOpen(() => heard.push("open"))

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
    expect(await uncaught).toBe(failure)
    expect(heard).toEqual(["open"])
  })

  test("a close listener that throws does not keep the close listeners behind it from hearing", async () => {
    const host = await loopbackServer((peer) => peer.close(4001, "session over"))
    const socket = seam([host]).sockets.connect(`ws://${host}/`)
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    socket.onClose(() => {
      throw failure
    })

    expect(await closed(socket)).toEqual({ code: 4001, reason: "session over" })
    expect(await uncaught).toBe(failure)
  })

  test("sending before the socket has opened throws", async () => {
    const host = await loopbackServer(() => {})
    const socket = seam([host]).sockets.connect(`ws://${host}/`)

    expect(() => socket.send("too early")).toThrow(/not open/)
    await opened(socket)
  })

  test("sends the headers and subprotocols it was given", async () => {
    let seen: http.IncomingHttpHeaders = {}
    const host = await loopbackServer((_peer, request) => {
      seen = request.headers
    })
    const socket = seam([host]).sockets.connect(`ws://${host}/`, {
      headers: { "x-session": "s_123" },
      protocols: ["kuroko.v1", "kuroko.v2"]
    })

    await opened(socket)

    expect(seen).toMatchObject({ "x-session": "s_123", "sec-websocket-protocol": "kuroko.v1,kuroko.v2" })
  })

  test("reports the code and reason the peer closed with", async () => {
    const host = await loopbackServer((peer) => peer.close(4001, "session over"))
    const socket = seam([host]).sockets.connect(`ws://${host}/`)

    expect(await closed(socket)).toEqual({ code: 4001, reason: "session over" })
  })

  test("close sends its code and reason to the peer", async () => {
    let peerSaw: Promise<unknown[]> = Promise.resolve([])
    const host = await loopbackServer((peer) => {
      peerSaw = once(peer, "close")
    })
    const socket = seam([host]).sockets.connect(`ws://${host}/`)
    const closing = closed(socket)

    await opened(socket)
    socket.close(4002, "finished")

    expect(await closing).toEqual({ code: 4002, reason: "finished" })
    expect(await peerSaw).toEqual([4002, Buffer.from("finished")])
  })

  test("a connection that fails reaches onError and then onClose, and is logged without the path", async () => {
    const host = await unusedLoopbackHost()
    const { sockets, logger } = seam([host])
    const socket = sockets.connect(`ws://${host}/v1/listen?token=abc123`)
    const heard: unknown[] = []
    socket.onError((err) => heard.push(err))
    socket.onClose((code) => heard.push(code))

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
    expect(heard).toEqual([expect.objectContaining({ code: "ECONNREFUSED" }), 1006])
    expect(logger.records).toEqual([{ level: "warn", scope: "ws", event: "error", fields: { host, error: "Error", code: "ECONNREFUSED" } }])
    logger.assertNoContent(["listen", "abc123"])
  })

  test("a failed connection with no error listener does not throw", async () => {
    const host = await unusedLoopbackHost()
    const socket = seam([host]).sockets.connect(`ws://${host}/`)

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
  })

  test("never follows a redirect, even to another allowed host", async () => {
    let arrivals = 0
    const target = await loopbackServer(() => {
      arrivals += 1
    })
    const redirecting = http.createServer((_request, response) => response.writeHead(302, { location: `ws://${target}/` }).end())
    redirecting.listen(0, "127.0.0.1")
    await once(redirecting, "listening")
    onTestFinished(() => {
      redirecting.close()
      redirecting.closeAllConnections()
    })
    const host = `127.0.0.1:${portOf(redirecting)}`
    const socket = seam([host, target]).sockets.connect(`ws://${host}/`)
    const errors: Error[] = []
    let opens = 0
    socket.onError((err) => errors.push(err))
    socket.onOpen(() => {
      opens += 1
    })

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
    expect(errors).toEqual([expect.objectContaining({ message: "Unexpected server response: 302" })])
    expect([opens, arrivals]).toEqual([0, 0])
  })

  test("a handshake answered with an HTTP status reaches onError as that status and then onClose, and is logged with it", async () => {
    const refusing = http.createServer((_request, response) => {
      response.writeHead(401, { "x-refusal": "that key is not one of ours" }).end("that key is not one of ours")
    })
    refusing.listen(0, "127.0.0.1")
    await once(refusing, "listening")
    onTestFinished(() => {
      refusing.close()
      refusing.closeAllConnections()
    })
    const host = `127.0.0.1:${portOf(refusing)}`
    const { sockets, logger } = seam([host])
    const socket = sockets.connect(`ws://${host}/v1/listen?token=abc123`)
    const heard: unknown[] = []
    let opens = 0
    socket.onError((err) => heard.push(err))
    socket.onClose((code) => heard.push(code))
    socket.onOpen(() => {
      opens += 1
    })

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
    expect(heard).toEqual([expect.any(HandshakeRefusedError), 1006])
    expect(heard[0]).toMatchObject({ status: 401, message: "Unexpected server response: 401" })
    expect(opens).toBe(0)
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "ws",
        event: "error",
        fields: { host, error: "HandshakeRefusedError", message: "Unexpected server response: 401" }
      }
    ])
    logger.assertNoContent(["listen", "abc123", "not one of ours"])
  })

  test("gives up on a peer that takes the connection and never answers the handshake: onError hears that, then onClose, and it is logged", async () => {
    const { host, accepted } = await mutePeer()
    const { sockets, logger, clock } = seam([host])
    const socket = sockets.connect(`ws://${host}/v1/listen?token=abc123`)
    const heard: unknown[] = []
    socket.onError((err) => heard.push(err))
    socket.onClose((code) => heard.push(code))
    const peer = await accepted
    const peerSawTheEnd = once(peer, "close")

    clock.advance(HANDSHAKE_TIMEOUT_MS - 1)
    await clock.turn()
    const early = [...heard]
    clock.advance(1)
    await clock.turn()

    expect(early).toEqual([])
    expect(heard).toEqual([expect.any(HandshakeTimeoutError), 1006])
    expect(heard[0]).toMatchObject({ message: `the handshake was not answered within ${HANDSHAKE_TIMEOUT_MS} ms` })
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "ws",
        event: "error",
        fields: { host, error: "HandshakeTimeoutError", message: `the handshake was not answered within ${HANDSHAKE_TIMEOUT_MS} ms` }
      }
    ])
    logger.assertNoContent(["listen", "abc123"])
    // The connection is let go of on this side too: the peer is not left holding one that nobody listens on.
    await peerSawTheEnd
  })

  test("gives a handshake five seconds, the same for every connection", () => {
    expect(HANDSHAKE_TIMEOUT_MS).toBe(5_000)
  })

  test("leaves a connection that opened in time alone once that wait is over", async () => {
    const host = await loopbackServer((peer) => peer.on("message", (data, isBinary) => peer.send(data, { binary: isBinary })))
    const { sockets, clock } = seam([host])
    const socket = sockets.connect(`ws://${host}/`)
    const echoed = frames(socket, 1)

    await opened(socket)
    clock.advance(HANDSHAKE_TIMEOUT_MS)
    socket.send("still here")

    expect(await echoed).toEqual(["still here"])
  })

  test("waits for a handshake no longer than the handshake lasts: no timer is left once a connection has opened, failed or been refused", async () => {
    const answering = await loopbackServer(() => {})
    const refusing = http.createServer((_request, response) => response.writeHead(503).end())
    refusing.listen(0, "127.0.0.1")
    await once(refusing, "listening")
    onTestFinished(() => {
      refusing.close()
      refusing.closeAllConnections()
    })
    const hosts = [answering, await unusedLoopbackHost(), `127.0.0.1:${portOf(refusing)}`]
    const { sockets, clock } = seam(hosts)

    const [open, failed, refused] = hosts.map((host) => sockets.connect(`ws://${host}/`))
    const pendingWhileTheyConnect = clock.pendingTimers
    if (open === undefined || failed === undefined || refused === undefined) throw new Error("a connection was not asked for")
    await Promise.all([opened(open), closed(failed), closed(refused)])

    expect(pendingWhileTheyConnect).toBe(3)
    expect(clock.pendingTimers).toBe(0)
  })

  test("a refused handshake with no error listener does not throw", async () => {
    const refusing = http.createServer((_request, response) => response.writeHead(503).end())
    refusing.listen(0, "127.0.0.1")
    await once(refusing, "listening")
    onTestFinished(() => {
      refusing.close()
      refusing.closeAllConnections()
    })
    const host = `127.0.0.1:${portOf(refusing)}`
    const socket = seam([host]).sockets.connect(`ws://${host}/`)

    expect(await closed(socket)).toEqual({ code: 1006, reason: "" })
  })
})

describe("decodeFrame", () => {
  test("gives a text frame as a string", () => {
    expect(decodeFrame(Buffer.from("héllo, 世界"), false)).toBe("héllo, 世界")
  })

  test("gives a binary frame as bytes of its own, starting at offset zero", () => {
    const larger = Buffer.from([9, 9, 9, 1, 2, 3, 9])
    const frame = decodeFrame(larger.subarray(3, 6), true)
    larger.fill(0)

    expect(frame).toEqual(Uint8Array.from([1, 2, 3]))
    expect(Buffer.isBuffer(frame)).toBe(false)
    expect(frame instanceof Uint8Array && frame.byteOffset).toBe(0)
  })

  test("joins a frame that arrives in pieces, and reads one that arrives as an ArrayBuffer", () => {
    expect(decodeFrame([Buffer.from("hel"), Buffer.from("lo")], false)).toBe("hello")
    expect(decodeFrame([Buffer.from([1, 2]), Buffer.from([3])], true)).toEqual(Uint8Array.from([1, 2, 3]))
    expect(decodeFrame(Uint8Array.from([104, 105]).buffer, false)).toBe("hi")
    expect(decodeFrame(Uint8Array.from([4, 5, 6]).buffer, true)).toEqual(Uint8Array.from([4, 5, 6]))
  })
})
