import { describe, expect, expectTypeOf, it } from "vitest"
import { type Client, createClient, type Transport } from "../src/client"
import { RpcError } from "../src/errors"
import { buildErrorResponse, buildNotification, buildRequest, buildSuccessResponse, parseMessage } from "../src/jsonrpc"
import type { MethodResult } from "../src/methods"
import { rejectedRpcError, thrownRpcError } from "./support/rpcErrors"
import { createTransportPair } from "./support/transportPair"
import { nextUncaughtException } from "./support/uncaught"

type Data = string | Uint8Array

const HELLO_RESULT: MethodResult<"hello"> = { protocolVersion: 1, coreVersion: "0.1.0", capabilities: ["events"], pid: 4242 }
const HEALTH_RESULT: MethodResult<"health"> = {
  status: "ok",
  coreVersion: "0.1.0",
  uptimeMs: 1200,
  schemaVersion: 3,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0.4, p99: 7.9 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: true, embedding: true },
  vectors: { embedded: 33, waiting: 0 },
  notes: { read: 30, waiting: 0, failing: 0, failure: null, unembedded: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}

interface Connection {
  client: Client
  // The core's end of the connection.
  core: Transport
  // Everything the client has sent, in order.
  wire: Data[]
  protocolErrors: RpcError[]
}

function connect(): Connection {
  const [clientEnd, core] = createTransportPair()
  const wire: Data[] = []
  core.onMessage((data) => wire.push(data))
  const client = createClient(clientEnd)
  const protocolErrors: RpcError[] = []
  client.onProtocolError((err) => protocolErrors.push(err))
  return { client, core, wire, protocolErrors }
}

// A transport that goes nowhere: it counts what the client does to it, and the test delivers by hand.
function createLooseTransport() {
  const messageHandlers: ((data: Data) => void)[] = []
  const closeHandlers: (() => void)[] = []
  const counts = { sent: 0, closed: 0 }
  const transport: Transport = {
    send: () => void counts.sent++,
    close: () => void counts.closed++,
    onMessage: (fn) => void messageHandlers.push(fn),
    onClose: (fn) => void closeHandlers.push(fn)
  }
  return {
    transport,
    counts,
    deliver: (data: Data) => messageHandlers.forEach((handler) => handler(data)),
    drop: () => closeHandlers.forEach((handler) => handler())
  }
}

function answer(core: Transport, envelope: unknown): void {
  core.send(JSON.stringify(envelope))
}

// The JSON-RPC messages among what the client sent.
function messagesOn(wire: Data[]) {
  return wire.filter((data) => typeof data === "string").map((text) => parseMessage(text))
}

describe("a call", () => {
  it("goes out as a request and resolves with the core's result", async () => {
    const { client, core, wire } = connect()

    const result = client.call("hello", { client: "cli", protocolVersion: 1 })

    expect(messagesOn(wire)).toStrictEqual([{ jsonrpc: "2.0", id: 1, method: "hello", params: { client: "cli", protocolVersion: 1 } }])
    answer(core, buildSuccessResponse(1, HELLO_RESULT))
    await expect(result).resolves.toStrictEqual(HELLO_RESULT)
  })

  it("takes the next integer as its id, counted for each client on its own", async () => {
    const first = connect()
    const second = connect()

    const calls = [first.client.call("health", {}), first.client.call("health", {}), first.client.call("health", {})]
    const other = second.client.call("health", {})

    expect(messagesOn(first.wire).map((message) => "id" in message && message.id)).toEqual([1, 2, 3])
    expect(messagesOn(second.wire).map((message) => "id" in message && message.id)).toEqual([1])
    for (const id of [1, 2, 3]) answer(first.core, buildSuccessResponse(id, HEALTH_RESULT))
    answer(second.core, buildSuccessResponse(1, HEALTH_RESULT))
    await Promise.all([...calls, other])
  })

  it("is matched to its response by id, whatever order the responses come in", async () => {
    const { client, core } = connect()

    const hello = client.call("hello", { client: "cli", protocolVersion: 1 })
    const health = client.call("health", {})
    answer(core, buildSuccessResponse(2, HEALTH_RESULT))
    answer(core, buildSuccessResponse(1, HELLO_RESULT))

    await expect(health).resolves.toStrictEqual(HEALTH_RESULT)
    await expect(hello).resolves.toStrictEqual(HELLO_RESULT)
  })

  it("rejects with the error the core answered", async () => {
    const { client, core, protocolErrors } = connect()

    const result = client.call("health", {})
    answer(
      core,
      buildErrorResponse(
        1,
        new RpcError("not_configured", "no key is stored for the answer model", {
          messageKey: "errors.notConfigured",
          details: { role: "answer.fast" }
        })
      )
    )

    const error = await rejectedRpcError(result)
    expect(error.code).toBe("not_configured")
    expect(error.message).toBe("no key is stored for the answer model")
    expect(error.messageKey).toBe("errors.notConfigured")
    expect(error.details).toEqual({ role: "answer.fast" })
    expect(protocolErrors).toEqual([])
  })

  it.each([
    ["an empty client name", { client: "", protocolVersion: 1 }, "hello params are invalid: client: too_small"],
    ["a fractional version", { client: "cli", protocolVersion: 1.5 }, "hello params are invalid: protocolVersion: invalid_type"],
    ["an unknown key", { client: "cli", protocolVersion: 1, extra: true }, "hello params are invalid: (root): unrecognized_keys"]
  ])("with %s rejects with invalid_params and sends nothing", async (_label, params, message) => {
    const { client, wire } = connect()

    const error = await rejectedRpcError(client.call("hello", params))

    expect(error.code).toBe("invalid_params")
    expect(error.message).toBe(message)
    expect(wire).toEqual([])
  })

  it("sends the copy of its params that was checked, so nothing unchecked rides along", async () => {
    const { client, core, wire } = connect()
    class HelloParams {
      client = "cli"
      protocolVersion = 1
      toJSON(): unknown {
        return { ...this, smuggled: true }
      }
    }

    const result = client.call("hello", new HelloParams())

    expect(messagesOn(wire)).toStrictEqual([buildRequest(1, "hello", { client: "cli", protocolVersion: 1 })])
    answer(core, buildSuccessResponse(1, HELLO_RESULT))
    await result
  })

  it("rejects with internal when the result does not fit the method's schema", async () => {
    const { client, core } = connect()

    const result = client.call("health", {})
    answer(core, buildSuccessResponse(1, { ...HEALTH_RESULT, status: "fine", extra: true }))

    const error = await rejectedRpcError(result)
    expect(error.code).toBe("internal")
    expect(error.message).toBe("health result is invalid: status: invalid_value; (root): unrecognized_keys")
  })

  it("rejects with cancelled when its signal aborts, and ignores the answer that comes too late", async () => {
    const { client, core, protocolErrors } = connect()
    const controller = new AbortController()

    const result = client.call("health", {}, { signal: controller.signal })
    controller.abort()
    const error = await rejectedRpcError(result)
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))

    expect(error.code).toBe("cancelled")
    expect(error.message).toBe("health call 1 was cancelled")
    expect(protocolErrors).toEqual([])
  })

  it("ignores an error that comes too late for a cancelled call", async () => {
    const { client, core, protocolErrors } = connect()
    const controller = new AbortController()

    const result = client.call("health", {}, { signal: controller.signal })
    controller.abort()
    answer(core, buildErrorResponse(1, new RpcError("internal", "health failed")))

    expect((await rejectedRpcError(result)).code).toBe("cancelled")
    expect(protocolErrors).toEqual([])
  })

  it("forgets a cancelled call once its late answer has come, so a second answer is reported", async () => {
    const { client, core, protocolErrors } = connect()
    const controller = new AbortController()

    const result = client.call("health", {}, { signal: controller.signal })
    controller.abort()
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))

    expect((await rejectedRpcError(result)).code).toBe("cancelled")
    expect(protocolErrors.map((err) => err.code)).toEqual(["invalid_request"])
  })

  it("cancels only itself, leaving other calls to finish", async () => {
    const { client, core } = connect()
    const controller = new AbortController()

    const cancelled = client.call("health", {}, { signal: controller.signal })
    const kept = client.call("hello", { client: "cli", protocolVersion: 1 })
    controller.abort()
    answer(core, buildSuccessResponse(2, HELLO_RESULT))

    expect((await rejectedRpcError(cancelled)).code).toBe("cancelled")
    await expect(kept).resolves.toStrictEqual(HELLO_RESULT)
  })

  it("rejects with cancelled and sends nothing when its signal has already aborted", async () => {
    const { client, wire } = connect()

    const error = await rejectedRpcError(client.call("health", {}, { signal: AbortSignal.abort() }))

    expect(error.code).toBe("cancelled")
    expect(error.message).toBe("health was cancelled before it was sent")
    expect(wire).toEqual([])
  })

  it("stops watching its signal once it has settled", async () => {
    const { client, core, protocolErrors } = connect()
    const controller = new AbortController()

    const result = client.call("health", {}, { signal: controller.signal })
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))
    await result
    controller.abort()
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))

    // Had the abort still counted, the call would be remembered as cancelled and this second answer ignored.
    expect(protocolErrors.map((err) => err.code)).toEqual(["invalid_request"])
  })

  it("is typed by its method's name", () => {
    const { client } = connect()

    expectTypeOf(client.call<"hello">)
      .parameter(1)
      .toEqualTypeOf<{ client: string; protocolVersion: number }>()
    expectTypeOf(client.call<"hello">).returns.resolves.toEqualTypeOf<MethodResult<"hello">>()
    expectTypeOf(client.call<"health">)
      .parameter(1)
      .toEqualTypeOf<Record<string, never>>()
    expectTypeOf(client.call<"health">).returns.resolves.toEqualTypeOf<MethodResult<"health">>()
  })
})

describe("closing", () => {
  it("rejects every pending call with unavailable and resolves closed when the connection closes", async () => {
    const { client, core } = connect()

    const hello = client.call("hello", { client: "cli", protocolVersion: 1 })
    const health = client.call("health", {})
    core.close()
    const [helloError, healthError] = await Promise.all([rejectedRpcError(hello), rejectedRpcError(health)])

    expect(helloError.code).toBe("unavailable")
    expect(helloError.message).toBe("connection closed before hello call 1 got a response")
    expect(healthError.code).toBe("unavailable")
    expect(healthError.message).toBe("connection closed before health call 2 got a response")
    await expect(client.closed).resolves.toBeUndefined()
  })

  it("rejects every pending call, closes the transport and resolves closed on close()", async () => {
    const { client, core } = connect()
    let coreSawClose = false
    core.onClose(() => {
      coreSawClose = true
    })

    const health = client.call("health", {})
    client.close()

    expect((await rejectedRpcError(health)).code).toBe("unavailable")
    expect(coreSawClose).toBe(true)
    await expect(client.closed).resolves.toBeUndefined()
  })

  it("ends its calls at close(), but resolves closed only once the transport reports the close", async () => {
    const { transport, drop } = createLooseTransport()
    const client = createClient(transport)
    let hasClosed = false
    void client.closed.then(() => {
      hasClosed = true
    })

    const health = client.call("health", {})
    await Promise.resolve()
    expect(hasClosed).toBe(false)

    client.close()
    expect((await rejectedRpcError(health)).code).toBe("unavailable")
    expect(hasClosed).toBe(false)

    drop()
    await client.closed
    expect(hasClosed).toBe(true)
  })

  it("rejects a call made after the close with unavailable and sends nothing", async () => {
    const { client, wire } = connect()

    client.close()
    const error = await rejectedRpcError(client.call("health", {}))

    expect(error.code).toBe("unavailable")
    expect(error.message).toBe("health was not sent: the connection is closed")
    expect(wire).toEqual([])
  })

  it("rejects a call made after the connection closed on its own", async () => {
    const { client, core } = connect()

    core.close()

    expect((await rejectedRpcError(client.call("health", {}))).code).toBe("unavailable")
  })

  it("closes the transport once, however often close() is called", () => {
    const { transport, counts } = createLooseTransport()
    const client = createClient(transport)

    client.close()
    client.close()

    expect(counts.closed).toBe(1)
  })

  it("does not close a transport that has already closed on its own", async () => {
    const { transport, counts, drop } = createLooseTransport()
    const client = createClient(transport)

    drop()
    client.close()

    expect(counts.closed).toBe(0)
    await expect(client.closed).resolves.toBeUndefined()
  })

  it("needs only one close handler, so it works over a transport that keeps just the last one it was given", async () => {
    let closeHandler = (): void => {}
    const transport: Transport = {
      send: () => {},
      close: () => {},
      onMessage: () => {},
      onClose: (fn) => {
        closeHandler = fn
      }
    }
    const client = createClient(transport)

    const health = client.call("health", {})
    closeHandler()

    expect((await rejectedRpcError(health)).code).toBe("unavailable")
    await expect(client.closed).resolves.toBeUndefined()
  })

  it("ignores what a slow connection still delivers after close()", async () => {
    const { transport, deliver } = createLooseTransport()
    const client = createClient(transport)
    const heard: unknown[] = []
    client.on("core.status", (params) => heard.push(params))
    client.onProtocolError((err) => heard.push(err))

    const health = client.call("health", {})
    client.close()
    deliver(JSON.stringify(buildSuccessResponse(1, HEALTH_RESULT)))
    deliver(JSON.stringify(buildNotification("core.status", { status: "stopping" })))
    deliver("not json")

    expect((await rejectedRpcError(health)).code).toBe("unavailable")
    expect(heard).toEqual([])
  })
})

describe("an event", () => {
  it("reaches every listener for it when its params fit its schema", () => {
    const { client, core, protocolErrors } = connect()
    const heard: string[] = []
    client.on("core.status", (params) => heard.push(`first heard ${params.status}`))
    client.on("core.status", (params) => heard.push(`second heard ${params.status}`))

    answer(core, buildNotification("core.status", { status: "stopping" }))

    expect(heard).toEqual(["first heard stopping", "second heard stopping"])
    expect(protocolErrors).toEqual([])
  })

  it("no longer reaches a listener whose unsubscribe function was called", () => {
    const { client, core } = connect()
    const heard: string[] = []
    const stop = client.on("core.status", (params) => heard.push(params.status))

    answer(core, buildNotification("core.status", { status: "stopping" }))
    stop()
    answer(core, buildNotification("core.status", { status: "stopping" }))

    expect(heard).toEqual(["stopping"])
  })

  it("reaches a function once for each time it was registered, and each registration stops on its own", () => {
    const { client, core } = connect()
    let calls = 0
    const listener = (): void => {
      calls += 1
    }
    const stopFirst = client.on("core.status", listener)
    client.on("core.status", listener)

    answer(core, buildNotification("core.status", { status: "stopping" }))
    expect(calls).toBe(2)

    stopFirst()
    stopFirst()
    answer(core, buildNotification("core.status", { status: "stopping" }))
    expect(calls).toBe(3)
  })

  it("still reaches the other listeners when one throws, and the failure is thrown again outside the connection", async () => {
    const { client, core, protocolErrors } = connect()
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    const heard: string[] = []
    client.on("core.status", () => {
      throw failure
    })
    client.on("core.status", (params) => heard.push(params.status))

    // Had the failure unwound into the connection, this send would have thrown it.
    answer(core, buildNotification("core.status", { status: "stopping" }))

    expect(heard).toEqual(["stopping"])
    expect(await uncaught).toBe(failure)
    expect(protocolErrors).toEqual([])
  })

  it("leaves the connection working after a listener threw", async () => {
    const { client, core } = connect()
    const uncaught = nextUncaughtException()
    let deliveries = 0
    client.on("core.status", () => {
      deliveries += 1
      throw new Error("the listener broke")
    })

    answer(core, buildNotification("core.status", { status: "stopping" }))
    await uncaught
    const laterFailure = nextUncaughtException()
    const result = client.call("health", {})
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))
    answer(core, buildNotification("core.status", { status: "stopping" }))
    await laterFailure

    await expect(result).resolves.toStrictEqual(HEALTH_RESULT)
    expect(deliveries).toBe(2)
  })

  it("is reported and dropped when its params do not fit its schema", () => {
    const { client, core, protocolErrors } = connect()
    const heard: unknown[] = []
    client.on("core.status", (params) => heard.push(params))

    answer(core, buildNotification("core.status", { status: "asleep" }))

    expect(heard).toEqual([])
    expect(protocolErrors).toHaveLength(1)
    expect(protocolErrors[0]?.code).toBe("invalid_params")
    expect(protocolErrors[0]?.message).toBe("core.status event params are invalid: status: invalid_value")
  })

  it("is reported when its params are invalid even if nobody listens", () => {
    const { core, protocolErrors } = connect()

    answer(core, buildNotification("core.status", { status: "stopping", extra: true }))

    expect(protocolErrors.map((err) => err.code)).toEqual(["invalid_params"])
  })

  it("is reported and dropped when it is not in the event table", () => {
    const { client, core, protocolErrors } = connect()
    const heard: unknown[] = []
    client.on("core.status", (params) => heard.push(params))

    answer(core, buildNotification("core.unheard-of", { status: "stopping" }))

    expect(heard).toEqual([])
    expect(protocolErrors).toHaveLength(1)
    expect(protocolErrors[0]?.code).toBe("method_not_found")
    expect(protocolErrors[0]?.message).not.toContain("core.unheard-of")
  })

  it("is typed by its name", () => {
    const { client } = connect()

    expectTypeOf(client.on<"core.status">)
      .parameter(1)
      .parameter(0)
      .toEqualTypeOf<{ status: "stopping" }>()
  })
})

describe("subscribe", () => {
  it("calls events.subscribe with the topics and resolves with nothing", async () => {
    const { client, core, wire } = connect()

    const subscribed = client.subscribe(["core.status"])

    expect(messagesOn(wire)).toStrictEqual([buildRequest(1, "events.subscribe", { topics: ["core.status"] })])
    answer(core, buildSuccessResponse(1, { topics: ["core.status"] }))
    await expect(subscribed).resolves.toBeUndefined()
  })

  it("rejects with the error the core answered", async () => {
    const { client, core } = connect()

    const subscribed = client.subscribe(["core.status"])
    answer(core, buildErrorResponse(1, new RpcError("unavailable", "the core is stopping")))

    expect((await rejectedRpcError(subscribed)).code).toBe("unavailable")
  })
})

describe("audio", () => {
  it("goes out as one binary message: the 16-byte header, then little-endian samples", () => {
    const { client, wire } = connect()

    client.sendAudio({ channel: 1, firstSample: 258, samples: Int16Array.of(1, -2) })

    expect(wire).toStrictEqual([Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0x01, 0x00, 0xfe, 0xff)])
  })

  it("is refused with invalid_params, and nothing is sent, when the frame cannot be encoded", () => {
    const { client, wire } = connect()

    const error = thrownRpcError(() => client.sendAudio({ channel: 0, firstSample: -1, samples: new Int16Array(2) }))

    expect(error.code).toBe("invalid_params")
    expect(wire).toEqual([])
  })

  it("is dropped once the connection has closed", () => {
    const { transport, counts, drop } = createLooseTransport()
    const client = createClient(transport)

    client.sendAudio({ channel: 0, firstSample: 0, samples: new Int16Array(2) })
    drop()
    client.sendAudio({ channel: 0, firstSample: 2, samples: new Int16Array(2) })

    expect(counts.sent).toBe(1)
  })
})

describe("a protocol error", () => {
  it("is reported for text that is not JSON", () => {
    const { core, protocolErrors } = connect()

    core.send("not json")

    expect(protocolErrors.map((err) => err.code)).toEqual(["parse_error"])
  })

  it("is reported for JSON that is not an envelope", () => {
    const { core, protocolErrors } = connect()

    answer(core, { jsonrpc: "1.0", id: 1, result: {} })

    expect(protocolErrors.map((err) => err.code)).toEqual(["invalid_request"])
  })

  it("is reported for a binary message, which the core never sends", () => {
    const { core, protocolErrors } = connect()

    core.send(new Uint8Array(20))

    expect(protocolErrors).toHaveLength(1)
    expect(protocolErrors[0]?.code).toBe("invalid_request")
    expect(protocolErrors[0]?.message).toBe("received a binary message of 20 bytes, but the core sends text only")
  })

  it("is reported for a response that matches no pending call", () => {
    const { core, protocolErrors } = connect()

    answer(core, buildSuccessResponse(99, HEALTH_RESULT))
    answer(core, buildErrorResponse(98, new RpcError("internal", "health failed")))

    expect(protocolErrors.map((err) => [err.code, err.message])).toEqual([
      ["invalid_request", "response id = 99 matches no pending call"],
      ["invalid_request", "response id = 98 matches no pending call"]
    ])
  })

  it("is reported for a second response to a call that has its answer", async () => {
    const { client, core, protocolErrors } = connect()

    const result = client.call("health", {})
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))

    await expect(result).resolves.toStrictEqual(HEALTH_RESULT)
    expect(protocolErrors.map((err) => err.code)).toEqual(["invalid_request"])
  })

  it("describes a string id it never issued by its length only", () => {
    const { core, protocolErrors } = connect()

    answer(core, buildSuccessResponse("when-do-we-ship", HEALTH_RESULT))

    expect(protocolErrors.map((err) => err.message)).toEqual(["response id = a string of 15 characters matches no pending call"])
  })

  it("is the core's own error when an error response has no id", () => {
    const { core, protocolErrors } = connect()

    answer(core, buildErrorResponse(null, new RpcError("invalid_request", "audio frame format version = 2, expected 1")))

    expect(protocolErrors).toHaveLength(1)
    expect(protocolErrors[0]?.code).toBe("invalid_request")
    expect(protocolErrors[0]?.message).toBe("audio frame format version = 2, expected 1")
  })

  it("is reported for a request, because a client serves no methods", () => {
    const { core, wire, protocolErrors } = connect()

    answer(core, buildRequest(1, "health", {}))

    expect(protocolErrors.map((err) => err.code)).toEqual(["method_not_found"])
    expect(wire).toEqual([])
  })

  it("reaches every function registered for it", () => {
    const { client, core } = connect()
    const heard: string[] = []
    client.onProtocolError((err) => heard.push(`first heard ${err.code}`))
    client.onProtocolError((err) => heard.push(`second heard ${err.code}`))

    core.send("not json")

    expect(heard).toEqual(["first heard parse_error", "second heard parse_error"])
  })

  it("still reaches the other functions when one throws, and the failure is thrown again outside the connection", async () => {
    const { client, core } = connect()
    const failure = new Error("the listener broke")
    const uncaught = nextUncaughtException()
    const heard: string[] = []
    client.onProtocolError(() => {
      throw failure
    })
    client.onProtocolError((err) => heard.push(err.code))

    core.send("not json")

    expect(heard).toEqual(["parse_error"])
    expect(await uncaught).toBe(failure)
  })

  it("leaves pending calls waiting for their own answers", async () => {
    const { client, core } = connect()

    const result = client.call("health", {})
    core.send("not json")
    answer(core, buildSuccessResponse(1, HEALTH_RESULT))

    await expect(result).resolves.toStrictEqual(HEALTH_RESULT)
  })
})
