import { describe, expect, test } from "vitest"
import { createAllowList, HostNotAllowedError } from "../../src/platform/http"
import { HandshakeRefusedError } from "../../src/platform/websockets"
import { MemoryLogger, ScriptedSocket, ScriptedSockets } from "../../src/testing/index"

const URL_TEXT = "wss://stream.example.com/v1/listen?model=fast"
const ALLOWED = ["stream.example.com", "other.example.com", "localhost:8080"]

/** The double with the hosts these tests talk to allowed, and the logger its refusals go to. */
function scripted() {
  const logger = new MemoryLogger()
  return { logger, sockets: new ScriptedSockets({ allowList: createAllowList(ALLOWED), logger }) }
}

/** A socket as the code under test would get it, with everything it hears written down in order. */
function connected() {
  const { sockets } = scripted()
  const socket = sockets.connect(URL_TEXT)
  const heard: unknown[][] = []
  socket.onOpen(() => heard.push(["open"]))
  socket.onMessage((data) => heard.push(["message", data]))
  socket.onClose((code, reason) => heard.push(["close", code, reason]))
  socket.onError((err) => heard.push(["error", err.message]))
  return { sockets, socket, heard }
}

describe("ScriptedSockets", () => {
  test("hands out a socket for each connection and keeps them for the test, oldest first", () => {
    const { sockets } = scripted()
    const first = sockets.connect(URL_TEXT, { headers: { authorization: "Token made-up" }, protocols: ["v1"] })
    const second = sockets.connect("wss://other.example.com/")

    expect(first).toBeInstanceOf(ScriptedSocket)
    expect(sockets.sockets).toEqual([first, second])
    expect(sockets.last()).toBe(second)
    expect([first.url, first.options]).toEqual([URL_TEXT, { headers: { authorization: "Token made-up" }, protocols: ["v1"] }])
    expect([second.url, second.options]).toEqual(["wss://other.example.com/", {}])
  })

  test("last throws while the code under test has opened no socket", () => {
    expect(() => scripted().sockets.last()).toThrow("the code under test has not opened a socket")
  })

  test.each([
    [
      "a host that is not on the list",
      "wss://unlisted.example.invalid/v1/listen?token=abc123",
      "unlisted.example.invalid",
      "the host is not on the allow-list"
    ],
    ["an allowed host on another port", "wss://stream.example.com:8443/", "stream.example.com:8443", "the host is not on the allow-list"],
    ["plain ws to an allowed host", "ws://stream.example.com/v1", "stream.example.com", "plain ws is allowed only to a loopback host"],
    ["a loopback host on a port that is not listed", "ws://localhost:9000/", "localhost:9000", "the host is not on the allow-list"],
    [
      "a username and password in the URL",
      "wss://someone:hunter22@stream.example.com/",
      "stream.example.com",
      "the URL carries a username or password"
    ],
    ["an https URL", "https://stream.example.com/v1", "stream.example.com", "the URL is not wss"],
    ["text that is not a URL", "not a url", null, "the URL has no host"]
  ])("refuses %s as the real seam does, and hands out no socket", (_label, url, host, reason) => {
    const { sockets, logger } = scripted()
    let failure: unknown
    try {
      sockets.connect(url)
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(HostNotAllowedError)
    expect(failure).toMatchObject({ message: `request to ${host ?? "an unreadable address"} refused: ${reason}` })
    expect(logger.records).toEqual([{ level: "warn", scope: "ws", event: "refused", fields: { host } }])
    expect(sockets.sockets).toEqual([])
    logger.assertNoContent(["listen", "abc123", "someone", "hunter22"])
  })

  test("hands out a socket for plain ws to a loopback host that is on the list with its port", () => {
    const { sockets } = scripted()

    expect(sockets.connect("ws://localhost:8080/stream").state).toBe("connecting")
  })
})

describe("ScriptedSocket", () => {
  test("starts connecting, and opens when the test says so", () => {
    const { socket, heard } = connected()
    const before = socket.state
    socket.open()

    expect([before, socket.state]).toEqual(["connecting", "open"])
    expect(heard).toEqual([["open"]])
  })

  test("delivers what the test sends to the code, text and bytes alike", () => {
    const { socket, heard } = connected()
    socket.open()
    socket.deliver('{"type":"partial"}')
    socket.deliver(Uint8Array.from([1, 2, 3]))

    expect(heard).toEqual([["open"], ["message", '{"type":"partial"}'], ["message", Uint8Array.from([1, 2, 3])]])
  })

  test("keeps what the code sent while open, for the test to read", () => {
    const { socket } = connected()
    socket.open()
    socket.send('{"type":"start"}')
    socket.send(Uint8Array.from([9, 8]))

    expect(socket.sent).toEqual(['{"type":"start"}', Uint8Array.from([9, 8])])
  })

  test("like a real socket, throws on a send before it opens and drops one after it closed", () => {
    const { socket } = connected()

    expect(() => socket.send("too early")).toThrow("the socket to stream.example.com is not open yet")
    socket.open()
    socket.send("in time")
    socket.peerClose()
    socket.send("too late")
    expect(socket.sent).toEqual(["in time"])
  })

  test("the peer closing reaches the code with the code and reason, a normal closure unless given", () => {
    const normal = connected()
    normal.socket.open()
    normal.socket.peerClose()
    const custom = connected()
    custom.socket.open()
    custom.socket.peerClose(4001, "session over")

    expect(normal.heard).toEqual([["open"], ["close", 1000, ""]])
    expect(custom.heard).toEqual([["open"], ["close", 4001, "session over"]])
    expect([normal.socket.state, custom.socket.state]).toEqual(["closed", "closed"])
  })

  test("a failure reaches the code as an error and then an abnormal close, also before the socket opened", () => {
    const whileOpen = connected()
    whileOpen.socket.open()
    whileOpen.socket.fail(new Error("the line dropped"))
    const whileConnecting = connected()
    whileConnecting.socket.fail(new Error("refused"))

    expect(whileOpen.heard).toEqual([["open"], ["error", "the line dropped"], ["close", 1006, ""]])
    expect(whileConnecting.heard).toEqual([
      ["error", "refused"],
      ["close", 1006, ""]
    ])
    expect(whileConnecting.socket.state).toBe("closed")
  })

  test("a refused handshake reaches the code as an error that carries the HTTP status, and then an abnormal close", () => {
    const socket = scripted().sockets.connect(URL_TEXT)
    const errors: Error[] = []
    const closes: number[] = []
    socket.onError((err) => errors.push(err))
    socket.onClose((code) => closes.push(code))
    socket.refuse(429)

    expect(errors).toEqual([expect.any(HandshakeRefusedError)])
    expect(errors[0]).toMatchObject({ status: 429, message: "Unexpected server response: 429" })
    expect(closes).toEqual([1006])
    expect(socket.state).toBe("closed")
  })

  test("only a handshake can be refused: a socket that opened or closed cannot be", () => {
    const opened = connected().socket
    opened.open()
    const closed = connected().socket
    closed.peerClose()

    expect(() => opened.refuse(401)).toThrow("the socket to stream.example.com is open, so the peer cannot do this")
    expect(() => closed.refuse(401)).toThrow("the socket to stream.example.com is closed, so the peer cannot do this")
  })

  test("a close by the code is heard by its own listeners a moment later, never inside the call", async () => {
    const { socket, heard } = connected()
    socket.open()
    socket.close(4002, "finished")
    const insideTheCall = [...heard]
    const stateAtOnce = socket.state
    await Promise.resolve()

    expect(insideTheCall).toEqual([["open"]])
    expect(stateAtOnce).toBe("closed")
    expect(heard).toEqual([["open"], ["close", 4002, "finished"]])
  })

  test("a close by the code with no code is heard as a close with no status, and only once", async () => {
    const { socket, heard } = connected()
    socket.close()
    socket.close(4002, "again")
    await Promise.resolve()

    expect(heard).toEqual([["close", 1005, ""]])
  })

  test("every listener of a kind is called", () => {
    const { socket, heard } = connected()
    socket.onOpen(() => heard.push(["open again"]))
    socket.onMessage(() => heard.push(["message again"]))
    socket.open()
    socket.deliver("x")

    expect(heard).toEqual([["open"], ["open again"], ["message", "x"], ["message again"]])
  })

  test("refuses a script no real peer could play", () => {
    const { socket } = connected()

    expect(() => socket.deliver("before open")).toThrow("the socket to stream.example.com is connecting, so the peer cannot do this")
    socket.open()
    expect(() => socket.open()).toThrow("the socket to stream.example.com is open, so the peer cannot do this")
    socket.peerClose()
    for (const act of [() => socket.open(), () => socket.deliver("x"), () => socket.peerClose(), () => socket.fail(new Error("x"))]) {
      expect(act).toThrow("the socket to stream.example.com is closed, so the peer cannot do this")
    }
  })
})
