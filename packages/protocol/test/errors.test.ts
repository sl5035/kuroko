import { describe, expect, it } from "vitest"
import * as z from "zod"
import {
  describeIssues,
  ERROR_CODES,
  ERROR_OBJECT_SCHEMA,
  JSON_RPC_ERROR_NUMBERS,
  MODELS_NOT_LISTED,
  NO_QUESTION_HEARD,
  RpcError
} from "../src/errors"

function issuesOf(schema: z.ZodType, value: unknown): z.ZodError {
  const parsed = schema.safeParse(value)
  if (parsed.success) throw new Error("expected the schema to reject the value")
  return parsed.error
}

describe("error codes", () => {
  it("are the thirteen stable codes", () => {
    expect(ERROR_CODES).toEqual([
      "parse_error",
      "invalid_request",
      "method_not_found",
      "invalid_params",
      "internal",
      "not_configured",
      "not_found",
      "conflict",
      "provider_error",
      "rate_limited",
      "unavailable",
      "version_mismatch",
      "cancelled"
    ])
  })

  it("map to the numbers JSON-RPC reserves, and to -32000 for the rest", () => {
    expect(JSON_RPC_ERROR_NUMBERS).toEqual({
      parse_error: -32700,
      invalid_request: -32600,
      method_not_found: -32601,
      invalid_params: -32602,
      internal: -32603,
      not_configured: -32000,
      not_found: -32000,
      conflict: -32000,
      provider_error: -32000,
      rate_limited: -32000,
      unavailable: -32000,
      version_mismatch: -32000,
      cancelled: -32000
    })
  })
})

describe("the message key of a question that was to be taken from a meeting in which the other side said nothing", () => {
  it("is the one an interface has its words under", () => {
    expect(NO_QUESTION_HEARD).toBe("answer.noQuestionHeard")
  })
})

describe("the message key of a listing of models that the provider refused for the key the core holds", () => {
  it("is the one an interface has its words under", () => {
    expect(MODELS_NOT_LISTED).toBe("models.notListedForKey")
  })
})

describe("RpcError", () => {
  it("is an Error that carries its code, message key and details", () => {
    const error = new RpcError("rate_limited", "slack answered 429", { messageKey: "errors.rateLimited", details: { retryAfterMs: 3000 } })

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("RpcError")
    expect(error.message).toBe("slack answered 429")
    expect(error.code).toBe("rate_limited")
    expect(error.messageKey).toBe("errors.rateLimited")
    expect(error.details).toEqual({ retryAfterMs: 3000 })
  })

  it.each(ERROR_CODES)("%s survives the trip through an error response", (code) => {
    const sent = new RpcError(code, "no key is stored for the answer model", {
      messageKey: "errors.answerModel.missingKey",
      details: { role: "answer.fast", attempts: 2 }
    })

    const onTheWire: unknown = JSON.parse(JSON.stringify(sent.toObject()))
    const received = RpcError.fromObject(ERROR_OBJECT_SCHEMA.parse(onTheWire))

    expect(received).toBeInstanceOf(RpcError)
    expect(received.code).toBe(code)
    expect(received.message).toBe("no key is stored for the answer model")
    expect(received.messageKey).toBe("errors.answerModel.missingKey")
    expect(received.details).toEqual({ role: "answer.fast", attempts: 2 })
    expect(received.toObject()).toStrictEqual(sent.toObject())
  })

  it.each(ERROR_CODES)("%s travels with its own JSON-RPC number", (code) => {
    expect(new RpcError(code, "anything").toObject().code).toBe(JSON_RPC_ERROR_NUMBERS[code])
  })

  it("leaves the message key and details out of the object when it has none", () => {
    expect(new RpcError("not_found", "meeting 42 does not exist").toObject()).toStrictEqual({
      code: -32000,
      message: "meeting 42 does not exist",
      data: { code: "not_found" }
    })
  })

  it("has no message key or details when the object carried none", () => {
    const error = RpcError.fromObject({ code: -32000, message: "meeting 42 does not exist", data: { code: "not_found" } })

    expect(error.messageKey).toBeUndefined()
    expect(error.details).toBeUndefined()
  })

  it("keeps details that are null", () => {
    const error = RpcError.fromObject({ code: -32000, message: "busy", data: { code: "conflict", details: null } })

    expect(error.details).toBeNull()
    expect(error.toObject().data).toStrictEqual({ code: "conflict", details: null })
  })

  it("takes its code from the stable code when the number disagrees", () => {
    const error = RpcError.fromObject({ code: -32700, message: "meeting 42 does not exist", data: { code: "not_found" } })

    expect(error.code).toBe("not_found")
    expect(error.toObject().code).toBe(-32000)
  })
})

describe("the error object schema", () => {
  const valid = { code: -32000, message: "no key is stored for the answer model", data: { code: "not_configured" } }

  it("accepts an error with only a stable code", () => {
    expect(ERROR_OBJECT_SCHEMA.parse(valid)).toStrictEqual(valid)
  })

  it.each([
    ["an object", { role: "answer.fast" }],
    ["a list", [1, 2]],
    ["a string", "answer.fast"],
    ["a number", 7],
    ["null", null]
  ])("accepts a message key and details that are %s", (_label, details) => {
    const error = { ...valid, data: { code: "not_configured", messageKey: "errors.notConfigured", details } }

    expect(ERROR_OBJECT_SCHEMA.parse(error)).toStrictEqual(error)
  })

  it.each([
    ["an unknown key beside the code", { ...valid, extra: true }],
    ["an unknown key inside data", { ...valid, data: { code: "not_configured", extra: true } }],
    ["a code that is not in the list", { ...valid, data: { code: "exploded" } }],
    ["a number with a fraction", { ...valid, code: -32000.5 }],
    ["a number written as a string", { ...valid, code: "-32000" }],
    ["no number", { message: valid.message, data: valid.data }],
    ["no message", { code: valid.code, data: valid.data }],
    ["a message that is not a string", { ...valid, message: 404 }],
    ["no data", { code: valid.code, message: valid.message }],
    ["data without a stable code", { ...valid, data: {} }],
    ["a message key that is not a string", { ...valid, data: { code: "not_configured", messageKey: 7 } }],
    ["a string instead of an object", "not_configured"],
    ["null", null]
  ])("rejects %s", (_label, value) => {
    expect(ERROR_OBJECT_SCHEMA.safeParse(value).success).toBe(false)
  })
})

describe("describeIssues", () => {
  const schema = z.strictObject({
    name: z.string().min(1),
    topics: z.array(z.enum(["core.status"])),
    delay: z.strictObject({ p50: z.number() })
  })

  it("names each failing path and the kind of failure", () => {
    const error = issuesOf(schema, { name: "", topics: ["core.status", "other"], delay: { p50: "slow" }, extra: 1 })

    expect(describeIssues(error)).toBe("name: too_small; topics.1: invalid_value; delay.p50: invalid_type; (root): unrecognized_keys")
  })

  it("calls the value itself the root", () => {
    expect(describeIssues(issuesOf(schema, "not an object"))).toBe("(root): invalid_type")
  })

  it("never repeats what was received, not even an unknown key", () => {
    const content = "when-do-we-ship"
    const error = issuesOf(schema, { name: 7, topics: [content], delay: { p50: content, [content]: content }, [content]: content })

    expect(describeIssues(error)).not.toContain(content)
  })
})
