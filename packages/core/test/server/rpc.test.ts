import {
  AUDIO_CHANNEL_SYSTEM,
  type AudioFrame,
  encodeAudioFrame,
  type EventParams,
  type MethodResult,
  PROTOCOL_VERSION,
  RpcError
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { seededRandom } from "../../src/platform/random"
import type { SocketConnection } from "../../src/platform/unixSocket"
import { createRpcServer } from "../../src/server/rpc"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import {
  aborted,
  connectPeer,
  errorOf,
  type Frame,
  greetedPeer,
  HEALTH,
  requestOf,
  SEEDED,
  serveRpc,
  STAND_IN_HANDLERS,
  successOf
} from "./support"

const NOT_GREETED = "hello must succeed on a connection before it calls any other method"
const NO_SUCH_METHOD = "the request names a method that is not in the method table"
const CONNECTION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

function frameOf(firstSample: number, samples: number[]): AudioFrame {
  return { channel: AUDIO_CHANNEL_SYSTEM, firstSample, samples: Int16Array.from(samples) }
}

/**
 * A connection whose far end is the test itself, which a real socket cannot give: the test decides when a frame arrives,
 * also after the server has let go of the connection, and sees each frame the server sends.
 */
function heldConnection() {
  let receive: (frame: Frame) => void = () => {}
  const waiting: ((frame: Frame) => void)[] = []
  const connection: SocketConnection = {
    send: (frame) => waiting.shift()?.(frame),
    close: () => {},
    onMessage: (fn) => void (receive = fn),
    onClose: () => {},
    bufferedAmount: () => 0
  }
  return {
    connection,
    deliver: (frame: Frame): void => receive(frame),
    /** The next frame the server sends; ask before the frame that provokes it is delivered. */
    nextSent: (): Promise<Frame> => new Promise((resolve) => waiting.push(resolve))
  }
}

/** A promise and the function that settles it, for a handler the test holds back. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

describe("a text frame that is not a call", () => {
  test("text that is not JSON is answered with parse_error and no id", async () => {
    const { socketPath } = await serveRpc()
    const peer = await connectPeer(socketPath)

    peer.send("{ not json: axolotl")

    expect(await peer.nextJson()).toEqual(errorOf(null, "parse_error", "text of 19 characters is not valid JSON"))
  })

  test.each([
    ["an array", "[]", 'message is not an object with a "method", "result" or "error" member'],
    ["a string", '"health"', 'message is not an object with a "method", "result" or "error" member'],
    ["an object that names no method", '{"jsonrpc":"2.0","id":1}', 'message is not an object with a "method", "result" or "error" member'],
    [
      "a request of another JSON-RPC version",
      '{"jsonrpc":"1.0","id":1,"method":"health"}',
      "message is not a valid JSON-RPC 2.0 envelope: jsonrpc: invalid_value"
    ],
    [
      "a request with a member the envelope does not have",
      '{"jsonrpc":"2.0","id":1,"method":"health","numbatKey":true}',
      "message is not a valid JSON-RPC 2.0 envelope: (root): unrecognized_keys"
    ],
    [
      "a request whose id is neither a whole number nor a string",
      '{"jsonrpc":"2.0","id":1.5,"method":"health"}',
      "message is not a valid JSON-RPC 2.0 envelope: id: invalid_union"
    ]
  ])("%s is answered with invalid_request and no id", async (_label, text, message) => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    peer.send(text)

    expect(await peer.nextJson()).toEqual(errorOf(null, "invalid_request", message))
  })

  test("a response is answered with invalid_request, since the core asks its clients nothing", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    peer.sendJson(successOf(1, { status: "wombat-value" }))
    expect(await peer.nextJson()).toEqual(errorOf(null, "invalid_request", "received a response, but the core sends no requests"))
    peer.sendJson(errorOf(2, "internal", "wombat-value"))
    expect(await peer.nextJson()).toEqual(errorOf(null, "invalid_request", "received a response, but the core sends no requests"))
  })

  test("the connection goes on serving after frames it could not read", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)
    peer.send("{ not json: axolotl")
    peer.send("[]")
    await peer.nextJson()
    await peer.nextJson()

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, HEALTH))
  })
})

describe("hello", () => {
  test("until it has succeeded, every other method is refused with invalid_request, known or not", async () => {
    const { socketPath } = await serveRpc()
    const peer = await connectPeer(socketPath)

    expect(await peer.request(1, "health", {})).toEqual(errorOf(1, "invalid_request", NOT_GREETED))
    expect(await peer.request(2, "events.subscribe", { topics: ["core.status"] })).toEqual(errorOf(2, "invalid_request", NOT_GREETED))
    expect(await peer.request(3, "quokka.method", {})).toEqual(errorOf(3, "invalid_request", NOT_GREETED))
  })

  test("once it has succeeded the connection may call the other methods, and may say hello again", async () => {
    const { socketPath } = await serveRpc()
    const peer = await connectPeer(socketPath)
    const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: HEALTH.coreVersion, capabilities: [], pid: 4242 }

    expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toEqual(successOf(1, greeting))
    expect(await peer.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    expect(await peer.request(3, "hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toEqual(successOf(3, greeting))
    expect(await peer.request(4, "health", {})).toEqual(successOf(4, HEALTH))
  })

  test("a hello that is refused leaves the connection unable to call anything else", async () => {
    const refusal = new RpcError("version_mismatch", "the stand-in refuses every version")
    const { socketPath } = await serveRpc({
      hello: () => {
        throw refusal
      }
    })
    const peer = await connectPeer(socketPath)

    expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion: 1 })).toEqual(
      errorOf(1, "version_mismatch", "the stand-in refuses every version")
    )
    expect(await peer.request(2, "health", {})).toEqual(errorOf(2, "invalid_request", NOT_GREETED))
  })

  test("a hello with params of the wrong shape leaves the connection unable to call anything else", async () => {
    const { socketPath } = await serveRpc()
    const peer = await connectPeer(socketPath)

    await peer.request(1, "hello", { client: "zebra-client" })

    expect(await peer.request(2, "health", {})).toEqual(errorOf(2, "invalid_request", NOT_GREETED))
  })

  test("each connection says hello for itself", async () => {
    const { socketPath } = await serveRpc()
    await greetedPeer(socketPath)
    const other = await connectPeer(socketPath)

    expect(await other.request(1, "health", {})).toEqual(errorOf(1, "invalid_request", NOT_GREETED))
  })
})

describe("a call", () => {
  test("to a method that is not in the table is refused with method_not_found, without repeating the name", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "quokka.method", { any: "wombat-value" })).toEqual(errorOf(1, "method_not_found", NO_SUCH_METHOD))
    expect(await peer.request(2, "toString", {})).toEqual(errorOf(2, "method_not_found", NO_SUCH_METHOD))
  })

  test("with params of the wrong shape is refused with invalid_params, naming paths and issue kinds but no value", async () => {
    const { socketPath } = await serveRpc()
    const peer = await connectPeer(socketPath)

    const refusal = await peer.request(1, "hello", { client: "", protocolVersion: "wombat-value", numbatKey: "wombat-value" })

    expect(refusal).toEqual(
      errorOf(
        1,
        "invalid_params",
        "hello params are invalid: client: too_small; protocolVersion: invalid_type; (root): unrecognized_keys",
        {
          details: {
            issues: [
              { path: ["client"], code: "too_small" },
              { path: ["protocolVersion"], code: "invalid_type" },
              { path: [], code: "unrecognized_keys" }
            ]
          }
        }
      )
    )
    expect(JSON.stringify(refusal)).not.toMatch(/wombat|numbat/)
  })

  test("with a wrong value inside a list is refused with invalid_params that points at its position", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    const refusal = await peer.request(1, "events.subscribe", { topics: ["core.status", "wombat.topic"] })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "events.subscribe params are invalid: topics.1: invalid_value", {
        details: { issues: [{ path: ["topics", 1], code: "invalid_value" }] }
      })
    )
    expect(JSON.stringify(refusal)).not.toContain("wombat")
  })

  test("with no params at all is refused with invalid_params under its own id", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health")).toEqual(
      errorOf(1, "invalid_params", "health params are invalid: (root): invalid_type", {
        details: { issues: [{ path: [], code: "invalid_type" }] }
      })
    )
  })

  test("does not reach its handler when its params are of the wrong shape", async () => {
    let calls = 0
    const { socketPath } = await serveRpc({
      health: () => {
        calls += 1
        return HEALTH
      }
    })
    const peer = await greetedPeer(socketPath)

    await peer.request(1, "health", { surplus: true })

    expect(calls).toBe(0)
  })

  test("whose handler throws an RpcError is answered with that error, whole", async () => {
    const { socketPath, logger } = await serveRpc({
      health: () => {
        throw new RpcError("not_configured", "no answer model is configured", {
          messageKey: "models.missing",
          details: { role: "answer.fast" }
        })
      }
    })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toEqual(
      errorOf(1, "not_configured", "no answer model is configured", { messageKey: "models.missing", details: { role: "answer.fast" } })
    )
    expect(logger.records.filter((record) => record.level === "error")).toEqual([])
  })

  test("whose handler throws any other error is answered with internal, and only the error's name and code are logged", async () => {
    const { socketPath, logger } = await serveRpc({
      health: () => {
        throw Object.assign(new TypeError("the transcript said: wombat-value"), { code: "ERR_STAND_IN" })
      }
    })
    const peer = await greetedPeer(socketPath)

    const answer = await peer.request(1, "health", {})

    expect(answer).toEqual(errorOf(1, "internal", "health failed inside the core"))
    expect(logger.records.filter((record) => record.level === "error")).toEqual([
      {
        level: "error",
        scope: "rpc",
        event: "handler_failed",
        fields: { connectionId: expect.stringMatching(CONNECTION_ID), method: "health", error: "TypeError", code: "ERR_STAND_IN" }
      }
    ])
    logger.assertNoContent(["wombat-value"])
  })

  test("whose handler rejects with one of Kuroko's own errors is answered with internal, and the error's message is logged", async () => {
    const { socketPath, logger } = await serveRpc({
      health: () => Promise.reject(new KurokoError("setting language does not match its schema"))
    })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toEqual(errorOf(1, "internal", "health failed inside the core"))
    expect(logger.records.filter((record) => record.level === "error")).toEqual([
      {
        level: "error",
        scope: "rpc",
        event: "handler_failed",
        fields: {
          connectionId: expect.stringMatching(CONNECTION_ID),
          method: "health",
          error: "KurokoError",
          message: "setting language does not match its schema"
        }
      }
    ])
  })

  test("whose handler throws something that is not an error is still answered with internal", async () => {
    const { socketPath, logger } = await serveRpc({
      health: () => {
        // A library may throw anything at all, and the server has to survive it.
        throw "wombat-value"
      }
    })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toEqual(errorOf(1, "internal", "health failed inside the core"))
    expect(logger.records.filter((record) => record.level === "error").map((record) => record.fields.error)).toEqual(["string"])
    logger.assertNoContent(["wombat-value"])
  })

  test("whose handler returns a result that breaks its schema is answered with internal, and the breach is logged", async () => {
    const wrong = { ...HEALTH, status: "wombat-value", surplus: true } as unknown as MethodResult<"health">
    const { socketPath, logger } = await serveRpc({ health: () => wrong })
    const peer = await greetedPeer(socketPath)

    const answer = await peer.request(1, "health", {})

    expect(answer).toEqual(errorOf(1, "internal", "health produced a result that does not match its schema"))
    expect(logger.records.filter((record) => record.level === "error")).toEqual([
      {
        level: "error",
        scope: "rpc",
        event: "result_invalid",
        fields: {
          connectionId: expect.stringMatching(CONNECTION_ID),
          method: "health",
          issues: "status: invalid_value; (root): unrecognized_keys"
        }
      }
    ])
    logger.assertNoContent(["wombat-value"])
  })

  test("is answered under its own id while an earlier call on the same connection is still running", async () => {
    const held = gate()
    const { socketPath } = await serveRpc({
      health: async () => {
        await held.opened
        return HEALTH
      }
    })
    const peer = await greetedPeer(socketPath)

    peer.sendJson(requestOf("id-plugh-42", "health", {}))
    peer.sendJson(requestOf(2, "events.subscribe", { topics: [] }))
    expect(await peer.nextJson()).toEqual(successOf(2, { topics: [] }))
    held.open()

    expect(await peer.nextJson()).toEqual(successOf("id-plugh-42", HEALTH))
  })

  test("is told which connection it came from", async () => {
    const seen: string[] = []
    const { socketPath } = await serveRpc({
      health: (_params, { connectionId }) => {
        seen.push(connectionId)
        return HEALTH
      }
    })
    const first = await greetedPeer(socketPath)
    const second = await greetedPeer(socketPath)

    await first.request(1, "health", {})
    await first.request(2, "health", {})
    await second.request(1, "health", {})

    const [firstId, firstIdAgain, secondId] = seen
    expect(firstId).toMatch(CONNECTION_ID)
    expect(firstIdAgain).toBe(firstId)
    expect(secondId).toMatch(CONNECTION_ID)
    expect(secondId).not.toBe(firstId)
  })

  test("is handed a signal that aborts when its connection closes, and only that connection's", async () => {
    const signals: AbortSignal[] = []
    const { socketPath, rpc } = await serveRpc({
      health: (_params, { signal }) => {
        signals.push(signal)
        return HEALTH
      }
    })
    const leaving = await greetedPeer(socketPath)
    const staying = await greetedPeer(socketPath)
    await leaving.request(1, "health", {})
    await staying.request(1, "health", {})
    const [leavingSignal, stayingSignal] = signals
    if (leavingSignal === undefined || stayingSignal === undefined) throw new Error("the handler was called fewer than twice")
    expect(leavingSignal.aborted).toBe(false)

    leaving.close()
    await aborted(leavingSignal)

    expect(stayingSignal.aborted).toBe(false)
    expect(rpc.connectionCount()).toBe(1)
  })

  test("runs what it left for after the response only once the response is on its way", async () => {
    const order: string[] = []
    let closeAll = (): void => {}
    const { socketPath, rpc } = await serveRpc({
      shutdown: (_params, { afterResponse }) => {
        afterResponse(() => {
          order.push("after the response")
          closeAll()
        })
        order.push("handler")
        return {}
      }
    })
    closeAll = () => rpc.closeAll()
    const peer = await greetedPeer(socketPath)

    // Closing every connection before the answer was sent would have cut the answer off.
    expect(await peer.request(1, "shutdown", {})).toEqual(successOf(1, {}))
    await peer.closed

    expect(order).toEqual(["handler", "after the response"])
  })

  test("drops what it left for after the response when its handler fails", async () => {
    const ran: string[] = []
    const { socketPath } = await serveRpc({
      shutdown: (_params, { afterResponse }) => {
        afterResponse(() => ran.push("after the response"))
        throw new RpcError("conflict", "the stand-in is busy")
      }
    })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "shutdown", {})).toEqual(errorOf(1, "conflict", "the stand-in is busy"))
    expect(await peer.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    expect(ran).toEqual([])
  })
})

describe("a development method", () => {
  const WORKSPACE = { path: "/made-up/wombat-workspace" }

  test("is answered exactly as a method that does not exist while the server does not serve development methods", async () => {
    let calls = 0
    const { socketPath, logger } = await serveRpc({
      "dev.seed": () => {
        calls += 1
        return SEEDED
      }
    })
    const peer = await greetedPeer(socketPath)

    const refusal = await peer.request(1, "dev.seed", WORKSPACE)

    expect(refusal).toEqual(errorOf(1, "method_not_found", NO_SUCH_METHOD))
    expect(refusal).toEqual(await peer.request(1, "quokka.method", WORKSPACE))
    expect(calls).toBe(0)
    logger.assertNoContent(["wombat-workspace"])
  })

  test("that is off is no more told apart by its params: a wrong shape is still method_not_found, not invalid_params", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "dev.seed", { path: 7, numbatKey: true })).toEqual(errorOf(1, "method_not_found", NO_SUCH_METHOD))
    expect(await peer.request(2, "dev.seed")).toEqual(errorOf(2, "method_not_found", NO_SUCH_METHOD))
  })

  test("that is off leaves the connection serving every other method", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "dev.seed", WORKSPACE)

    expect(await peer.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    expect(await peer.request(3, "sources.list", {})).toEqual(successOf(3, { accounts: [] }))
  })

  test("is served like any other method once the server is told to serve development methods", async () => {
    const { socketPath } = await serveRpc({}, undefined, { devMethods: true })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "dev.seed", WORKSPACE)).toEqual(successOf(1, SEEDED))
    expect(await peer.request(2, "dev.seed", { path: "relative/wombat-workspace" })).toEqual(
      errorOf(2, "invalid_params", "dev.seed params are invalid: path: invalid_format", {
        details: { issues: [{ path: ["path"], code: "invalid_format" }] }
      })
    )
  })

  test("still waits for hello, on or off", async () => {
    for (const devMethods of [false, true]) {
      const { socketPath } = await serveRpc({}, undefined, { devMethods })
      const peer = await connectPeer(socketPath)

      expect(await peer.request(1, "dev.seed", WORKSPACE)).toEqual(errorOf(1, "invalid_request", NOT_GREETED))
    }
  })
})

describe("a notification", () => {
  test("runs its handler and is never answered, whether it worked, failed or named no method", async () => {
    const ran: string[] = []
    const { socketPath } = await serveRpc({
      shutdown: () => {
        ran.push("shutdown")
        return {}
      },
      health: () => {
        ran.push("health")
        throw new RpcError("conflict", "the stand-in is busy")
      }
    })
    const peer = await greetedPeer(socketPath)

    peer.sendJson({ jsonrpc: "2.0", method: "shutdown", params: {} })
    peer.sendJson({ jsonrpc: "2.0", method: "health", params: {} })
    peer.sendJson({ jsonrpc: "2.0", method: "shutdown", params: { surplus: true } })
    peer.sendJson({ jsonrpc: "2.0", method: "quokka.method", params: {} })

    // Whatever came back for the notifications would have arrived before this answer.
    expect(await peer.request(1, "events.subscribe", { topics: [] })).toEqual(successOf(1, { topics: [] }))
    expect(ran).toEqual(["shutdown", "health"])
  })

  test("is not run before hello has succeeded", async () => {
    const ran: string[] = []
    const { socketPath } = await serveRpc({
      shutdown: () => {
        ran.push("shutdown")
        return {}
      }
    })
    const peer = await connectPeer(socketPath)

    peer.sendJson({ jsonrpc: "2.0", method: "shutdown", params: {} })

    expect(await peer.request(1, "health", {})).toEqual(errorOf(1, "invalid_request", NOT_GREETED))
    expect(ran).toEqual([])
  })
})

describe("events", () => {
  test("subscribe and unsubscribe answer with every topic the connection is then subscribed to", async () => {
    const { socketPath } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "events.subscribe", { topics: [] })).toEqual(successOf(1, { topics: [] }))
    expect(await peer.request(2, "events.subscribe", { topics: ["core.status", "core.status"] })).toEqual(
      successOf(2, { topics: ["core.status"] })
    )
    expect(await peer.request(3, "events.subscribe", { topics: ["core.status"] })).toEqual(successOf(3, { topics: ["core.status"] }))
    expect(await peer.request(4, "events.unsubscribe", { topics: [] })).toEqual(successOf(4, { topics: ["core.status"] }))
    expect(await peer.request(5, "events.unsubscribe", { topics: ["core.status"] })).toEqual(successOf(5, { topics: [] }))
    expect(await peer.request(6, "events.unsubscribe", { topics: ["core.status"] })).toEqual(successOf(6, { topics: [] }))
  })

  test("publish sends a notification to the connections subscribed to the topic, and to no other", async () => {
    const { socketPath, rpc } = await serveRpc()
    const subscribed = await greetedPeer(socketPath)
    const other = await greetedPeer(socketPath)
    await subscribed.request(1, "events.subscribe", { topics: ["core.status"] })

    rpc.publish("core.status", { status: "stopping" })

    expect(await subscribed.nextJson()).toEqual({ jsonrpc: "2.0", method: "core.status", params: { status: "stopping" } })
    // Had the event been sent to the other connection too, it would have arrived there before this answer.
    expect(await other.request(1, "health", {})).toEqual(successOf(1, HEALTH))
  })

  test("a connection subscribed twice to a topic receives each event once", async () => {
    const { socketPath, rpc } = await serveRpc()
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "events.subscribe", { topics: ["core.status"] })
    await peer.request(2, "events.subscribe", { topics: ["core.status"] })

    rpc.publish("core.status", { status: "stopping" })

    expect(await peer.nextJson()).toEqual({ jsonrpc: "2.0", method: "core.status", params: { status: "stopping" } })
    expect(await peer.request(3, "health", {})).toEqual(successOf(3, HEALTH))
  })

  test("a connection that unsubscribed receives the topic no longer", async () => {
    const { socketPath, rpc } = await serveRpc()
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "events.subscribe", { topics: ["core.status"] })
    await peer.request(2, "events.unsubscribe", { topics: ["core.status"] })

    rpc.publish("core.status", { status: "stopping" })

    expect(await peer.request(3, "health", {})).toEqual(successOf(3, HEALTH))
  })

  test("publish reaches nobody once the subscribed connection has closed", async () => {
    const signals: AbortSignal[] = []
    const { socketPath, rpc } = await serveRpc({
      health: (_params, { signal }) => {
        signals.push(signal)
        return HEALTH
      }
    })
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "events.subscribe", { topics: ["core.status"] })
    await peer.request(2, "health", {})
    const [signal] = signals
    if (signal === undefined) throw new Error("the handler was not called")

    peer.close()
    await aborted(signal)

    expect(rpc.connectionCount()).toBe(0)
    expect(() => rpc.publish("core.status", { status: "stopping" })).not.toThrow()
  })

  test("a handler is handed the server's publish, so a call can tell the subscribers of what it did, and when", async () => {
    const { socketPath } = await serveRpc({
      health: (_params, { publish }) => {
        publish("core.status", { status: "stopping" })
        return HEALTH
      },
      shutdown: (_params, { afterResponse, publish }) => {
        afterResponse(() => publish("core.status", { status: "stopping" }))
        return {}
      }
    })
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "events.subscribe", { topics: ["core.status"] })
    const stopping = { jsonrpc: "2.0", method: "core.status", params: { status: "stopping" } }

    // What a request returns is the next message on its connection: the event when it was sent at once, else the answer.
    expect([await peer.request(2, "health", {}), await peer.nextJson()]).toEqual([stopping, successOf(2, HEALTH)])
    expect([await peer.request(3, "shutdown", {}), await peer.nextJson()]).toEqual([successOf(3, {}), stopping])
  })

  test("publish refuses params that break the event's schema, and sends nothing", async () => {
    const { socketPath, rpc } = await serveRpc()
    const peer = await greetedPeer(socketPath)
    await peer.request(1, "events.subscribe", { topics: ["core.status"] })
    const wrong = { status: "wombat-value" } as unknown as EventParams<"core.status">

    expect(() => rpc.publish("core.status", wrong)).toThrow(KurokoError)
    expect(() => rpc.publish("core.status", wrong)).toThrow("core.status event params do not match their schema: status: invalid_value")
    expect(await peer.request(2, "health", {})).toEqual(successOf(2, HEALTH))
  })
})

describe("a binary frame", () => {
  test("is decoded and handed to the audio hook with the id of the connection it came from", async () => {
    const heard: { connectionId: string; frame: AudioFrame }[] = []
    const ids: string[] = []
    const { socketPath } = await serveRpc(
      {
        health: (_params, { connectionId }) => {
          ids.push(connectionId)
          return HEALTH
        }
      },
      (connectionId, frame) => heard.push({ connectionId, frame })
    )
    const peer = await greetedPeer(socketPath)

    peer.send(encodeAudioFrame(frameOf(0, [1, -2, 3])))
    peer.send(encodeAudioFrame(frameOf(3, [])))
    // Frames are handled in the order they arrive, so both have been heard once this call is answered.
    await peer.request(1, "health", {})

    expect(heard).toEqual([
      { connectionId: ids[0], frame: frameOf(0, [1, -2, 3]) },
      { connectionId: ids[0], frame: frameOf(3, []) }
    ])
  })

  test("that cannot be decoded is dropped and counted in the log, and the frames after it still arrive", async () => {
    const heard: AudioFrame[] = []
    const { socketPath, logger } = await serveRpc({}, (_connectionId, frame) => heard.push(frame))
    const peer = await greetedPeer(socketPath)
    const wrongChannel = encodeAudioFrame(frameOf(0, [7]))
    wrongChannel[1] = 9

    peer.send(new TextEncoder().encode("narwhal"))
    peer.send(wrongChannel)
    peer.send(encodeAudioFrame(frameOf(1, [8])))
    await peer.request(1, "health", {})

    expect(heard).toEqual([frameOf(1, [8])])
    expect(logger.records.filter((record) => record.level !== "info")).toEqual([
      {
        level: "warn",
        scope: "rpc",
        event: "audio_frame_dropped",
        fields: { connectionId: expect.stringMatching(CONNECTION_ID), dropped: 1 }
      },
      {
        level: "warn",
        scope: "rpc",
        event: "audio_frame_dropped",
        fields: { connectionId: expect.stringMatching(CONNECTION_ID), dropped: 2 }
      }
    ])
    logger.assertNoContent(["narwhal"])
  })

  test("is dropped and counted when it arrives before hello has succeeded", async () => {
    const heard: AudioFrame[] = []
    const { socketPath, logger } = await serveRpc({}, (_connectionId, frame) => heard.push(frame))
    const peer = await connectPeer(socketPath)

    peer.send(encodeAudioFrame(frameOf(0, [7])))
    await peer.request(1, "hello", { client: "zebra-client", protocolVersion: 1 })
    peer.send(encodeAudioFrame(frameOf(1, [8])))
    await peer.request(2, "health", {})

    expect(heard).toEqual([frameOf(1, [8])])
    expect(logger.records.filter((record) => record.event === "audio_frame_dropped").map((record) => record.fields.dropped)).toEqual([1])
  })

  test("is decoded and dropped quietly when the server has no audio hook", async () => {
    const { socketPath, logger } = await serveRpc()
    const peer = await greetedPeer(socketPath)

    peer.send(encodeAudioFrame(frameOf(0, [7])))

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, HEALTH))
    expect(logger.records.filter((record) => record.level !== "info")).toEqual([])
  })

  test("whose hook throws is logged by the error's name, and the connection goes on serving", async () => {
    const { socketPath, logger } = await serveRpc({}, () => {
      throw new RangeError("the samples were: wombat-value")
    })
    const peer = await greetedPeer(socketPath)

    peer.send(encodeAudioFrame(frameOf(0, [7])))

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, HEALTH))
    expect(logger.records.filter((record) => record.level === "error")).toEqual([
      {
        level: "error",
        scope: "rpc",
        event: "frame_failed",
        fields: { connectionId: expect.stringMatching(CONNECTION_ID), error: "RangeError", code: undefined }
      }
    ])
    logger.assertNoContent(["wombat-value"])
  })
})

describe("the connections", () => {
  test("are counted while they are open, and each is logged as it opens and closes", async () => {
    const signals: AbortSignal[] = []
    const { socketPath, rpc, logger } = await serveRpc({
      health: (_params, { signal }) => {
        signals.push(signal)
        return HEALTH
      }
    })
    expect(rpc.connectionCount()).toBe(0)
    const first = await greetedPeer(socketPath)
    const second = await greetedPeer(socketPath)
    await first.request(1, "health", {})
    expect(rpc.connectionCount()).toBe(2)
    const [signal] = signals
    if (signal === undefined) throw new Error("the handler was not called")

    first.close()
    await aborted(signal)

    expect(rpc.connectionCount()).toBe(1)
    expect(await second.request(1, "health", {})).toEqual(successOf(1, HEALTH))
    expect(logger.records.map((record) => [record.event, record.fields.connections])).toEqual([
      ["connection_opened", 1],
      ["connection_opened", 2],
      ["connection_closed", 1]
    ])
  })

  test("closeAll closes every connection at once, so a call still running there is never answered", async () => {
    const held = gate()
    const signals: AbortSignal[] = []
    const { socketPath, rpc, logger } = await serveRpc({
      health: async (_params, { signal }) => {
        signals.push(signal)
        await held.opened
        return HEALTH
      }
    })
    const calling = await greetedPeer(socketPath)
    const idle = await greetedPeer(socketPath)
    calling.sendJson(requestOf(1, "health", {}))
    // The second call is answered after the first has reached its handler, since frames are handled in order.
    await calling.request(2, "events.subscribe", { topics: [] })

    rpc.closeAll()
    held.open()
    await Promise.all([calling.closed, idle.closed])

    expect(rpc.connectionCount()).toBe(0)
    expect(signals.map((signal) => signal.aborted)).toEqual([true])
    expect(calling.unread()).toEqual([])
    expect(logger.records.filter((record) => record.level === "error")).toEqual([])
  })

  test("a frame that still arrives on a connection closeAll has dropped is not served: no call runs and no audio is heard", async () => {
    const ran: string[] = []
    const rpc = createRpcServer({
      handlers: {
        ...STAND_IN_HANDLERS,
        health: () => {
          ran.push("health")
          return HEALTH
        },
        shutdown: (_params, { afterResponse }) => {
          afterResponse(() => ran.push("after shutdown"))
          return {}
        }
      },
      logger: new MemoryLogger(),
      clock: new FakeClock(),
      random: seededRandom(1),
      onAudio: () => ran.push("audio")
    })
    const held = heldConnection()
    rpc.accept(held.connection)
    const greeted = held.nextSent()
    held.deliver(JSON.stringify(requestOf(1, "hello", { client: "zebra-client", protocolVersion: 1 })))
    await greeted

    rpc.closeAll()
    // A socket goes on handing over what its peer had already sent, until the peer answers the close.
    held.deliver(JSON.stringify(requestOf(2, "health", {})))
    held.deliver(JSON.stringify(requestOf(3, "shutdown", {})))
    held.deliver(encodeAudioFrame(frameOf(0, [7])))
    // A frame on a connection that is still served goes all the way through, so the late frames would have by now.
    const stillServed = heldConnection()
    rpc.accept(stillServed.connection)
    const answered = stillServed.nextSent()
    stillServed.deliver(JSON.stringify(requestOf(1, "hello", { client: "zebra-client", protocolVersion: 1 })))
    await answered

    expect(ran).toEqual([])
  })

  test("closeAll on a server with no connections does nothing, and the server accepts new ones afterwards", async () => {
    const { socketPath, rpc } = await serveRpc()

    rpc.closeAll()
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, HEALTH))
  })
})

describe("the log", () => {
  test("never holds anything a client sent, whatever the client sends", async () => {
    const samples = ["zebra-client", "quokka.method", "wombat-value", "numbatKey", "id-plugh-42", "axolotl", "narwhal"]
    const { socketPath, logger } = await serveRpc(
      {
        health: () => {
          throw new Error("the client asked: wombat-value")
        },
        shutdown: () => ({ surplus: "wombat-value" }) as unknown as MethodResult<"shutdown">
      },
      () => {
        throw new Error("the frame held: narwhal")
      }
    )
    const peer = await connectPeer(socketPath)
    const answers = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) await peer.nextJson()
    }

    peer.send("{ not json: axolotl")
    peer.send(new TextEncoder().encode("narwhal"))
    peer.sendJson(requestOf("id-plugh-42", "quokka.method", { numbatKey: "wombat-value" }))
    peer.sendJson(requestOf("id-plugh-42", "hello", { client: "zebra-client", protocolVersion: 1, numbatKey: "wombat-value" }))
    await answers(3)
    await peer.request("id-plugh-42", "hello", { client: "zebra-client", protocolVersion: 1 })
    peer.sendJson(requestOf("id-plugh-42", "quokka.method", { numbatKey: "wombat-value" }))
    peer.sendJson(requestOf("id-plugh-42", "events.subscribe", { topics: ["wombat-value"], numbatKey: 1 }))
    peer.sendJson(requestOf("id-plugh-42", "health", {}))
    peer.sendJson(requestOf("id-plugh-42", "shutdown", {}))
    peer.sendJson({ jsonrpc: "2.0", method: "quokka.method", params: { numbatKey: "wombat-value" } })
    peer.sendJson({ jsonrpc: "2.0", id: "id-plugh-42", result: "wombat-value" })
    peer.send(new TextEncoder().encode("narwhal"))
    peer.send(encodeAudioFrame(frameOf(0, [1])))
    await answers(5)

    // Every kind of record the server writes about a client is there, so the check below has something to check.
    expect(logger.records.map((record) => record.event).sort()).toEqual([
      "audio_frame_dropped",
      "audio_frame_dropped",
      "connection_opened",
      "frame_failed",
      "handler_failed",
      "result_invalid"
    ])
    logger.assertNoContent(samples)
  })
})
