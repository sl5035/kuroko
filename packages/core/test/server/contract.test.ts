import {
  JSON_RPC_ERROR_RESPONSE_SCHEMA,
  JSON_RPC_SUCCESS_RESPONSE_SCHEMA,
  METHOD_NAMES,
  type MethodName,
  type MethodParams,
  METHODS,
  PROTOCOL_VERSION
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { connectPeer, greetedPeer, ownTestCore, type Peer } from "./support"

// One valid call for every method: adding a method to the protocol's table without adding it here does not compile.
const VALID_PARAMS: { [M in MethodName]: MethodParams<M> } = {
  hello: { client: "zebra-client", protocolVersion: PROTOCOL_VERSION },
  health: {},
  shutdown: {},
  "events.subscribe": { topics: ["core.status"] },
  "events.unsubscribe": { topics: ["core.status"] }
}

// No method takes any of these.
const WRONG_SHAPES: [label: string, params: unknown][] = [
  ["a string", "wombat-value"],
  ["a number", 7],
  ["null", null],
  ["an array", ["wombat-value"]],
  ["an object with a member no method takes", { numbatKey: "wombat-value" }],
  ["missing", undefined]
]

/** A connection to a whole core that may call the method: every method but hello needs hello first. */
async function peerFor(method: MethodName, socketPath: string): Promise<Peer> {
  return method === "hello" ? connectPeer(socketPath) : greetedPeer(socketPath)
}

describe("the protocol's method table", () => {
  test("is covered here method for method", () => {
    expect(Object.keys(VALID_PARAMS).sort()).toEqual([...METHOD_NAMES].sort())
  })
})

describe.each(METHOD_NAMES)("%s, called on a core over its socket", (method) => {
  test("has a handler, whose result for a valid call fits the method's result schema", async () => {
    const { core, platform } = await ownTestCore()
    const peer = await peerFor(method, core.socketPath)

    const answer = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request("id-plugh-42", method, VALID_PARAMS[method]))

    expect(answer.id).toBe("id-plugh-42")
    expect(METHODS[method].result.safeParse(answer.result)).toMatchObject({ success: true })
    expect(platform.logger.records.filter((record) => record.level === "error")).toEqual([])
    platform.logger.assertNoContent(["zebra-client", "id-plugh-42"])
  })

  test.each(WRONG_SHAPES)("refuses params that are %s with invalid_params", async (_label, params) => {
    const { core, platform } = await ownTestCore()
    const peer = await peerFor(method, core.socketPath)

    const refusal = JSON_RPC_ERROR_RESPONSE_SCHEMA.parse(await peer.request(7, method, params))

    expect(refusal.id).toBe(7)
    expect(refusal.error.data.code).toBe("invalid_params")
    expect(refusal.error.message).toMatch(new RegExp(`^${method.replace(".", "\\.")} params are invalid: `))
    expect(JSON.stringify(refusal)).not.toMatch(/wombat|numbat/)
    platform.logger.assertNoContent(["wombat-value", "numbatKey"])
  })
})
