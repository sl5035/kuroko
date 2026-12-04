import { describe, expect, it } from "vitest"
import { RpcError } from "../src/errors"
import {
  buildErrorResponse,
  buildNotification,
  buildRequest,
  buildSuccessResponse,
  JSON_RPC_ERROR_RESPONSE_SCHEMA,
  JSON_RPC_NOTIFICATION_SCHEMA,
  JSON_RPC_REQUEST_SCHEMA,
  JSON_RPC_SUCCESS_RESPONSE_SCHEMA,
  parseMessage
} from "../src/jsonrpc"
import { thrownRpcError } from "./support/rpcErrors"

const ERROR = { code: -32000, message: "meeting 42 does not exist", data: { code: "not_found" } }

const REQUEST = { jsonrpc: "2.0", id: 1, method: "health", params: {} }
const NOTIFICATION = { jsonrpc: "2.0", method: "core.status", params: { status: "stopping" } }
const SUCCESS_RESPONSE = { jsonrpc: "2.0", id: 1, result: { topics: [] } }
const ERROR_RESPONSE = { jsonrpc: "2.0", id: 1, error: ERROR }

describe("parseMessage", () => {
  it.each([
    ["a request", REQUEST],
    ["a request with a string id", { ...REQUEST, id: "call-1" }],
    ["a request with a negative id", { ...REQUEST, id: -3 }],
    ["a request with id zero", { ...REQUEST, id: 0 }],
    ["a request without params", { jsonrpc: "2.0", id: 2, method: "health" }],
    ["a notification", NOTIFICATION],
    ["a notification without params", { jsonrpc: "2.0", method: "core.status" }],
    ["a success response", SUCCESS_RESPONSE],
    ["a success response with a string id", { ...SUCCESS_RESPONSE, id: "call-1" }],
    ["a success response whose result is null", { ...SUCCESS_RESPONSE, result: null }],
    ["an error response", ERROR_RESPONSE],
    ["an error response without an id", { ...ERROR_RESPONSE, id: null }]
  ])("reads %s", (_label, envelope) => {
    expect(parseMessage(JSON.stringify(envelope))).toStrictEqual(envelope)
  })

  it.each([
    ["an empty text", ""],
    ["a cut-off object", '{"jsonrpc":"2.0","id":1'],
    ["a bare word", "health"],
    ["a trailing comma", '{"jsonrpc":"2.0","id":1,"method":"health",}']
  ])("refuses %s as a parse_error", (_label, text) => {
    expect(thrownRpcError(() => parseMessage(text)).code).toBe("parse_error")
  })

  it.each([
    ["a number", 42],
    ["a string", "health"],
    ["null", null],
    ["true", true],
    ["an empty list", []],
    ["a batch of requests", [REQUEST]],
    ["an empty object", {}],
    ["an id and nothing else", { jsonrpc: "2.0", id: 1 }],
    ["a request without the version", { id: 1, method: "health", params: {} }],
    ["a request with version 1.0", { ...REQUEST, jsonrpc: "1.0" }],
    ["a request whose version is a number", { ...REQUEST, jsonrpc: 2 }],
    ["a request with a fractional id", { ...REQUEST, id: 1.5 }],
    ["a request with a null id", { ...REQUEST, id: null }],
    ["a request with a boolean id", { ...REQUEST, id: true }],
    ["a request with an object id", { ...REQUEST, id: {} }],
    ["a request with an id past the safe integers", { ...REQUEST, id: 2 ** 53 }],
    ["a request whose method is a number", { ...REQUEST, method: 7 }],
    ["a request with an unknown key", { ...REQUEST, extra: true }],
    ["a request that also has a result", { ...REQUEST, result: {} }],
    ["a notification whose method is a number", { ...NOTIFICATION, method: 7 }],
    ["a notification with an unknown key", { ...NOTIFICATION, extra: true }],
    ["a success response without the version", { id: 1, result: {} }],
    ["a success response with a null id", { ...SUCCESS_RESPONSE, id: null }],
    ["a success response with an unknown key", { ...SUCCESS_RESPONSE, extra: true }],
    ["a response with both a result and an error", { ...SUCCESS_RESPONSE, error: ERROR }],
    ["an error response with an unknown key", { ...ERROR_RESPONSE, extra: true }],
    ["an error response with a fractional id", { ...ERROR_RESPONSE, id: 1.5 }],
    ["an error response whose error is a string", { ...ERROR_RESPONSE, error: "not_found" }],
    ["an error response whose error has no data", { ...ERROR_RESPONSE, error: { code: -32000, message: "gone" } }],
    ["an error response whose stable code is unknown", { ...ERROR_RESPONSE, error: { ...ERROR, data: { code: "exploded" } } }],
    ["an error response whose error has an unknown key", { ...ERROR_RESPONSE, error: { ...ERROR, extra: true } }]
  ])("refuses %s as an invalid_request", (_label, value) => {
    expect(thrownRpcError(() => parseMessage(JSON.stringify(value))).code).toBe("invalid_request")
  })

  it("says how long the unreadable text was", () => {
    expect(thrownRpcError(() => parseMessage("{oops")).message).toBe("text of 5 characters is not valid JSON")
  })

  it("says which members of the envelope are wrong", () => {
    const error = thrownRpcError(() => parseMessage(JSON.stringify({ jsonrpc: "1.0", id: 1.5, method: "health", extra: true })))

    expect(error.message).toBe(
      "message is not a valid JSON-RPC 2.0 envelope: jsonrpc: invalid_value; id: invalid_union; (root): unrecognized_keys"
    )
  })

  it("never repeats what it was given in its message", () => {
    const content = "when-do-we-ship"

    const notJson = thrownRpcError(() => parseMessage(`{"question": "${content}`))
    const notAnEnvelope = thrownRpcError(() => parseMessage(JSON.stringify({ question: content })))
    const badEnvelope = thrownRpcError(() => parseMessage(JSON.stringify({ jsonrpc: content, id: 1, method: 7, [content]: content })))

    expect(notJson.message).not.toContain(content)
    expect(notAnEnvelope.message).not.toContain(content)
    expect(badEnvelope.message).not.toContain(content)
  })
})

describe("the envelope schemas", () => {
  const schemas = [
    ["request", JSON_RPC_REQUEST_SCHEMA, REQUEST],
    ["notification", JSON_RPC_NOTIFICATION_SCHEMA, NOTIFICATION],
    ["success response", JSON_RPC_SUCCESS_RESPONSE_SCHEMA, SUCCESS_RESPONSE],
    ["error response", JSON_RPC_ERROR_RESPONSE_SCHEMA, ERROR_RESPONSE]
  ] as const

  it.each(schemas)("the %s schema accepts its own envelope and none of the others", (name, schema) => {
    const accepted = schemas.filter(([, , envelope]) => schema.safeParse(envelope).success).map(([other]) => other)

    expect(accepted).toEqual([name])
  })

  it("require a success response to carry a result", () => {
    expect(JSON_RPC_SUCCESS_RESPONSE_SCHEMA.safeParse({ jsonrpc: "2.0", id: 1 }).success).toBe(false)
  })

  it("let only an error response have a null id", () => {
    expect(JSON_RPC_ERROR_RESPONSE_SCHEMA.safeParse({ ...ERROR_RESPONSE, id: null }).success).toBe(true)
    expect(JSON_RPC_REQUEST_SCHEMA.safeParse({ ...REQUEST, id: null }).success).toBe(false)
    expect(JSON_RPC_SUCCESS_RESPONSE_SCHEMA.safeParse({ ...SUCCESS_RESPONSE, id: null }).success).toBe(false)
  })
})

describe("the envelope builders", () => {
  it("build a request", () => {
    expect(buildRequest(7, "hello", { client: "cli", protocolVersion: 1 })).toStrictEqual({
      jsonrpc: "2.0",
      id: 7,
      method: "hello",
      params: { client: "cli", protocolVersion: 1 }
    })
  })

  it("build a notification", () => {
    expect(buildNotification("core.status", { status: "stopping" })).toStrictEqual({
      jsonrpc: "2.0",
      method: "core.status",
      params: { status: "stopping" }
    })
  })

  it("build a success response", () => {
    expect(buildSuccessResponse("call-1", { topics: ["core.status"] })).toStrictEqual({
      jsonrpc: "2.0",
      id: "call-1",
      result: { topics: ["core.status"] }
    })
  })

  it("build an error response from an RpcError", () => {
    const error = new RpcError("invalid_params", "hello params are invalid: client: too_small", { messageKey: "errors.invalidParams" })

    expect(buildErrorResponse(7, error)).toStrictEqual({
      jsonrpc: "2.0",
      id: 7,
      error: {
        code: -32602,
        message: "hello params are invalid: client: too_small",
        data: { code: "invalid_params", messageKey: "errors.invalidParams" }
      }
    })
  })

  it("build an error response with a null id for a message whose id could not be read", () => {
    const response = buildErrorResponse(null, new RpcError("parse_error", "text of 5 characters is not valid JSON"))

    expect(response.id).toBeNull()
    expect(response.error.code).toBe(-32700)
  })

  it.each([
    ["a request", buildRequest(1, "health", {})],
    ["a notification", buildNotification("core.status", { status: "stopping" })],
    ["a success response", buildSuccessResponse(1, {})],
    ["an error response", buildErrorResponse(1, new RpcError("internal", "health result is invalid: status: invalid_value"))],
    ["an error response without an id", buildErrorResponse(null, new RpcError("invalid_request", "message is not an object"))]
  ])("build %s that parseMessage reads back unchanged", (_label, envelope) => {
    expect(parseMessage(JSON.stringify(envelope))).toStrictEqual(envelope)
  })
})
