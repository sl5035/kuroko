import { describe, expect, expectTypeOf, it } from "vitest"
import { isMethodName, METHOD_NAMES, type MethodName, type MethodParams, type MethodResult, METHODS, WINDOW_METHODS } from "../src/methods"

// One valid call of every method; its type makes the compiler ask for a sample whenever a method is added.
const SAMPLES: { [M in MethodName]: { params: MethodParams<M>; result: MethodResult<M> } } = {
  hello: {
    params: { client: "cli", protocolVersion: 1 },
    result: { protocolVersion: 1, coreVersion: "0.1.0", capabilities: ["events"] }
  },
  health: {
    params: {},
    result: {
      status: "ok",
      coreVersion: "0.1.0",
      uptimeMs: 1234.5,
      schemaVersion: 3,
      vectorSearch: true,
      eventLoopDelayMs: { p50: 0.4, p99: 7.9 }
    }
  },
  shutdown: { params: {}, result: {} },
  "events.subscribe": { params: { topics: ["core.status"] }, result: { topics: ["core.status"] } },
  "events.unsubscribe": { params: { topics: ["core.status"] }, result: { topics: [] } }
}

const NOT_OBJECTS = [
  ["nothing", undefined],
  ["null", null],
  ["a list", []],
  ["a string", "{}"],
  ["a number", 7]
] as const

describe("the method table", () => {
  it("lists every method the core serves", () => {
    expect(METHOD_NAMES).toEqual(["hello", "health", "shutdown", "events.subscribe", "events.unsubscribe"])
  })

  it("lets a window call health and nothing else", () => {
    expect(WINDOW_METHODS).toEqual(["health"])
    expect(METHOD_NAMES.filter((name) => METHODS[name].window)).toEqual(["health"])
  })

  describe.each(METHOD_NAMES)("%s", (method) => {
    const { params, result } = SAMPLES[method]

    it("accepts valid params and a valid result", () => {
      expect(METHODS[method].params.parse(params)).toStrictEqual(params)
      expect(METHODS[method].result.parse(result)).toStrictEqual(result)
    })

    it("rejects params with an unknown key", () => {
      expect(METHODS[method].params.safeParse({ ...params, extra: true }).success).toBe(false)
    })

    it("rejects a result with an unknown key", () => {
      expect(METHODS[method].result.safeParse({ ...result, extra: true }).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as params", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
    })

    it.each(NOT_OBJECTS)("rejects %s as a result", (_label, value) => {
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  it.each([
    ["an empty client name", { client: "", protocolVersion: 1 }],
    ["a client name that is not a string", { client: 7, protocolVersion: 1 }],
    ["no client name", { protocolVersion: 1 }],
    ["a fractional protocol version", { client: "cli", protocolVersion: 1.5 }],
    ["a protocol version written as a string", { client: "cli", protocolVersion: "1" }],
    ["no protocol version", { client: "cli" }]
  ])("hello rejects %s", (_label, params) => {
    expect(METHODS.hello.params.safeParse(params).success).toBe(false)
  })

  it.each([
    ["a fractional protocol version", { ...SAMPLES.hello.result, protocolVersion: 1.5 }],
    ["a core version that is not a string", { ...SAMPLES.hello.result, coreVersion: 1 }],
    ["capabilities that are not a list", { ...SAMPLES.hello.result, capabilities: "events" }],
    ["a capability that is not a string", { ...SAMPLES.hello.result, capabilities: ["events", 7] }]
  ])("hello's result rejects %s", (_label, result) => {
    expect(METHODS.hello.result.safeParse(result).success).toBe(false)
  })

  it.each([
    ["a status other than ok or degraded", { ...SAMPLES.health.result, status: "starting" }],
    ["an uptime that is not a number", { ...SAMPLES.health.result, uptimeMs: "1234" }],
    ["a fractional schema version", { ...SAMPLES.health.result, schemaVersion: 3.5 }],
    ["a vector search flag that is not a boolean", { ...SAMPLES.health.result, vectorSearch: "yes" }],
    ["no event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: undefined }],
    ["an event loop delay without its 99th percentile", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4 } }],
    ["an unknown key inside the event loop delay", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: 0.4, p99: 7.9, p999: 30 } }],
    ["a delay that is not a finite number", { ...SAMPLES.health.result, eventLoopDelayMs: { p50: Number.NaN, p99: 7.9 } }]
  ])("health's result rejects %s", (_label, result) => {
    expect(METHODS.health.result.safeParse(result).success).toBe(false)
  })

  describe.each(["events.subscribe", "events.unsubscribe"] as const)("%s", (method) => {
    it("accepts an empty list of topics", () => {
      expect(METHODS[method].params.parse({ topics: [] })).toStrictEqual({ topics: [] })
    })

    it.each([
      ["a topic that is not an event", { topics: ["core.status", "core.unheard"] }],
      ["topics that are not a list", { topics: "core.status" }],
      ["no topics", {}]
    ])("rejects %s", (_label, value) => {
      expect(METHODS[method].params.safeParse(value).success).toBe(false)
      expect(METHODS[method].result.safeParse(value).success).toBe(false)
    })
  })

  it.each(METHOD_NAMES)("isMethodName knows %s", (name) => {
    expect(isMethodName(name)).toBe(true)
  })

  it.each(["", "nope", "Health", "core.status", "toString", "constructor", "__proto__", "hasOwnProperty"])(
    "isMethodName does not know %j",
    (name) => {
      expect(isMethodName(name)).toBe(false)
    }
  )

  it("gives every method its own parameter and result types", () => {
    expectTypeOf<MethodName>().toEqualTypeOf<"hello" | "health" | "shutdown" | "events.subscribe" | "events.unsubscribe">()
    expectTypeOf<MethodParams<"hello">>().toEqualTypeOf<{ client: string; protocolVersion: number }>()
    expectTypeOf<MethodResult<"hello">>().toEqualTypeOf<{ protocolVersion: number; coreVersion: string; capabilities: string[] }>()
    expectTypeOf<MethodParams<"health">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"health">>().toEqualTypeOf<{
      status: "ok" | "degraded"
      coreVersion: string
      uptimeMs: number
      schemaVersion: number
      vectorSearch: boolean
      eventLoopDelayMs: { p50: number; p99: number }
    }>()
    expectTypeOf<MethodParams<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodResult<"shutdown">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<MethodParams<"events.subscribe">>().toEqualTypeOf<{ topics: "core.status"[] }>()
    expectTypeOf<MethodResult<"events.unsubscribe">>().toEqualTypeOf<{ topics: "core.status"[] }>()
  })
})
