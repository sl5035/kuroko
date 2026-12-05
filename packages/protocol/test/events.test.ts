import { describe, expect, expectTypeOf, it } from "vitest"
import { EVENT_NAME_SCHEMA, EVENT_NAMES, type EventName, type EventParams, EVENTS, isEventName, WINDOW_EVENTS } from "../src/events"
import type { MeetingChannel, SessionState } from "../src/session"
import { SETTING_KEYS, type SettingKey } from "../src/settings"

// One valid payload of every event; its type makes the compiler ask for a sample whenever an event is added.
const SAMPLES: { [E in EventName]: EventParams<E> } = {
  "core.status": { status: "stopping" },
  "settings.changed": { keys: ["answer.notes"] },
  "session.state": { state: "live", meetingId: "made-up-meeting", reason: "start" },
  "session.transcript": {
    meetingId: "made-up-meeting",
    seq: 4,
    channel: "system",
    text: "So are we still good for the 21st?",
    final: true,
    startMs: 15_300,
    endMs: 18_900,
    echo: false
  },
  "session.notice": { code: "stt_reconnecting", channel: "microphone" },
  "meetings.changed": { meetingId: "made-up-meeting" }
}

const STATE = SAMPLES["session.state"]
const LINE = SAMPLES["session.transcript"]
const ALL_EVENTS = ["core.status", "settings.changed", "session.state", "session.transcript", "session.notice", "meetings.changed"]

describe("the event table", () => {
  it("lists every event the core emits", () => {
    expect(EVENT_NAMES).toEqual(ALL_EVENTS)
  })

  it("lets a window hear every one of them: none says more than a window may ask for", () => {
    expect(WINDOW_EVENTS).toEqual(ALL_EVENTS)
    expect(EVENT_NAMES.filter((name) => EVENTS[name].window)).toEqual(ALL_EVENTS)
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

  it("settings.changed names any of the settings, one at least", () => {
    const params = { keys: [...SETTING_KEYS] }

    expect(EVENTS["settings.changed"].params.parse(params)).toStrictEqual(params)
  })

  it.each([
    ["no key: an event is sent only for a change that changed something", { keys: [] }],
    ["a key no setting has", { keys: ["answer.notes", "answer.mood"] }],
    ["a key that is not a string", { keys: [7] }],
    ["one key in place of the list", { keys: "answer.notes" }],
    ["the values beside the keys: a client asks for those", { keys: ["answer.notes"], settings: { "answer.notes": "made-up notes" } }],
    ["no keys", {}]
  ])("settings.changed rejects %s", (_label, params) => {
    expect(EVENTS["settings.changed"].params.safeParse(params).success).toBe(false)
  })

  it.each(["idle", "starting", "live", "paused", "finishing"] as const)("session.state tells of a session that is %s", (state) => {
    expect(EVENTS["session.state"].params.parse({ ...STATE, state })).toStrictEqual({ ...STATE, state })
  })

  it.each(["start", "pause", "resume", "finish", "discard", "stop", "stt_failed", "stt_auth", "failed"] as const)(
    "session.state gives %s as the reason for a change",
    (reason) => {
      expect(EVENTS["session.state"].params.parse({ ...STATE, reason })).toStrictEqual({ ...STATE, reason })
    }
  )

  it.each([
    ["a state the session never has", { ...STATE, state: "recording" }],
    ["a reason it never gives", { ...STATE, reason: "bored" }],
    ["no meeting", { ...STATE, meetingId: undefined }],
    ["null in place of the meeting: a state is always some meeting's", { ...STATE, meetingId: null }],
    ["no reason", { ...STATE, reason: undefined }]
  ])("session.state rejects %s", (_label, params) => {
    expect(EVENTS["session.state"].params.safeParse(params).success).toBe(false)
  })

  it("session.transcript takes words in progress, which have no number yet, and a line the microphone picked up from the speakers", () => {
    const partial = { ...LINE, seq: null, final: false, text: "So are we" }
    const echo = { ...LINE, channel: "microphone", echo: true }

    expect(EVENTS["session.transcript"].params.parse(partial)).toStrictEqual(partial)
    expect(EVENTS["session.transcript"].params.parse(echo)).toStrictEqual(echo)
    expect(EVENTS["session.transcript"].params.parse({ ...LINE, startMs: 0, endMs: 0 })).toMatchObject({ startMs: 0, endMs: 0 })
  })

  it.each([
    ["a line numbered 0: the lines of a meeting are numbered from 1", { ...LINE, seq: 0 }],
    ["a fractional number", { ...LINE, seq: 4.5 }],
    ["no number, which is null for words in progress", { ...LINE, seq: undefined }],
    ["a channel that is neither of the two", { ...LINE, channel: "them" }],
    ["a text that is not a string", { ...LINE, text: ["So", "are", "we"] }],
    ["a line that does not say whether it is final", { ...LINE, final: undefined }],
    ["a line that does not say whether it is an echo", { ...LINE, echo: undefined }],
    ["a time before the meeting began", { ...LINE, startMs: -1 }],
    ["a time between two milliseconds", { ...LINE, endMs: 18_900.5 }],
    ["a time written as a string", { ...LINE, startMs: "15300" }],
    ["the line's words beside its text", { ...LINE, words: [{ text: "So", startMs: 15_300, endMs: 15_500 }] }]
  ])("session.transcript rejects %s", (_label, params) => {
    expect(EVENTS["session.transcript"].params.safeParse(params).success).toBe(false)
  })

  it.each(["stt_reconnecting", "stt_recovered", "stt_failed", "stt_auth", "audio_gap"] as const)(
    "session.notice takes the code %s, on either channel",
    (code) => {
      for (const channel of ["microphone", "system"] as const) {
        expect(EVENTS["session.notice"].params.parse({ code, channel })).toStrictEqual({ code, channel })
      }
    }
  )

  it.each([
    ["a code no notice has", { code: "stt_slow", channel: "system" }],
    ["a message in place of the code", { code: "The provider refused the key.", channel: "system" }],
    ["no channel", { code: "audio_gap" }],
    ["a channel that is neither of the two", { code: "audio_gap", channel: "both" }],
    ["what the provider said beside the code", { code: "stt_failed", channel: "system", reason: "made-up reason" }]
  ])("session.notice rejects %s", (_label, params) => {
    expect(EVENTS["session.notice"].params.safeParse(params).success).toBe(false)
  })

  it.each([
    ["no meeting", {}],
    ["a meeting that is not named by a string", { meetingId: 7 }],
    ["the meeting itself beside its id: a client asks for that", { meetingId: "made-up-meeting", title: "Cutover check-in" }]
  ])("meetings.changed rejects %s", (_label, params) => {
    expect(EVENTS["meetings.changed"].params.safeParse(params).success).toBe(false)
  })

  it.each(EVENT_NAMES)("isEventName and the name schema know %s", (name) => {
    expect(isEventName(name)).toBe(true)
    expect(EVENT_NAME_SCHEMA.parse(name)).toBe(name)
  })

  it.each(["", "nope", "core", "health", "session", "session.start", "toString", "constructor", "__proto__"])(
    "isEventName and the name schema do not know %j",
    (name) => {
      expect(isEventName(name)).toBe(false)
      expect(EVENT_NAME_SCHEMA.safeParse(name).success).toBe(false)
    }
  )

  it("gives every event its own parameter type", () => {
    expectTypeOf<EventName>().toEqualTypeOf<
      "core.status" | "settings.changed" | "session.state" | "session.transcript" | "session.notice" | "meetings.changed"
    >()
    expectTypeOf<EventParams<"core.status">>().toEqualTypeOf<{ status: "stopping" }>()
    expectTypeOf<EventParams<"settings.changed">>().toEqualTypeOf<{ keys: SettingKey[] }>()
    expectTypeOf<EventParams<"session.state">>().toEqualTypeOf<{
      state: SessionState
      meetingId: string
      reason: "start" | "pause" | "resume" | "finish" | "discard" | "stop" | "stt_failed" | "stt_auth" | "failed"
    }>()
    expectTypeOf<EventParams<"session.transcript">>().toEqualTypeOf<{
      meetingId: string
      seq: number | null
      channel: MeetingChannel
      text: string
      final: boolean
      startMs: number
      endMs: number
      echo: boolean
    }>()
    expectTypeOf<EventParams<"session.notice">>().toEqualTypeOf<{
      code: "stt_reconnecting" | "stt_recovered" | "stt_failed" | "stt_auth" | "audio_gap"
      channel: MeetingChannel
    }>()
    expectTypeOf<EventParams<"meetings.changed">>().toEqualTypeOf<{ meetingId: string }>()
  })
})
