import { describe, expect, expectTypeOf, it } from "vitest"
import { EVENT_NAME_SCHEMA, EVENT_NAMES, type EventName, type EventParams, EVENTS, isEventName, WINDOW_EVENTS } from "../src/events"

// One valid payload of every event; its type makes the compiler ask for a sample whenever an event is added.
const SAMPLES: { [E in EventName]: EventParams<E> } = {
  "core.status": { status: "stopping" }
}

describe("the event table", () => {
  it("lists every event the core emits", () => {
    expect(EVENT_NAMES).toEqual(["core.status"])
  })

  it("lets a window hear core.status and nothing else", () => {
    expect(WINDOW_EVENTS).toEqual(["core.status"])
    expect(EVENT_NAMES.filter((name) => EVENTS[name].window)).toEqual(["core.status"])
  })

  describe.each(EVENT_NAMES)("%s", (event) => {
    const params = SAMPLES[event]

    it("accepts valid params", () => {
      expect(EVENTS[event].params.parse(params)).toStrictEqual(params)
    })

    it("rejects params with an unknown key", () => {
      expect(EVENTS[event].params.safeParse({ ...params, extra: true }).success).toBe(false)
    })

    it.each([
      ["nothing", undefined],
      ["null", null],
      ["a list", []],
      ["a string", "stopping"]
    ])("rejects %s as params", (_label, value) => {
      expect(EVENTS[event].params.safeParse(value).success).toBe(false)
    })
  })

  it("core.status accepts stopping, the one status a client that can be reached is ever told", () => {
    expect(EVENTS["core.status"].params.parse({ status: "stopping" })).toStrictEqual({ status: "stopping" })
  })

  it.each([
    ["a status the core never has", { status: "asleep" }],
    ["a status no subscriber could be told", { status: "ready" }],
    ["a status that is not a string", { status: 1 }],
    ["no status", {}]
  ])("core.status rejects %s", (_label, params) => {
    expect(EVENTS["core.status"].params.safeParse(params).success).toBe(false)
  })

  it.each(EVENT_NAMES)("isEventName and the name schema know %s", (name) => {
    expect(isEventName(name)).toBe(true)
    expect(EVENT_NAME_SCHEMA.parse(name)).toBe(name)
  })

  it.each(["", "nope", "core", "health", "toString", "constructor", "__proto__"])(
    "isEventName and the name schema do not know %j",
    (name) => {
      expect(isEventName(name)).toBe(false)
      expect(EVENT_NAME_SCHEMA.safeParse(name).success).toBe(false)
    }
  )

  it("gives every event its own parameter type", () => {
    expectTypeOf<EventName>().toEqualTypeOf<"core.status">()
    expectTypeOf<EventParams<"core.status">>().toEqualTypeOf<{ status: "stopping" }>()
  })
})
