import { describe, expect, expectTypeOf, it } from "vitest"
import { EVENT_NAME_SCHEMA, EVENT_NAMES, type EventName, type EventParams, EVENTS, isEventName, WINDOW_EVENTS } from "../src/events"
import type { MeetingChannel, SessionState } from "../src/session"
import { SETTING_KEYS, type SettingKey } from "../src/settings"
import { ANSWER_LINE_REASONS, ANSWER_LINE_STATES, TRAIL_TOOLS } from "../src/shapes"

type LegStatus = "ok" | "partial" | "off" | "timed_out" | "failed"
type LineReason =
  | "supported"
  | "not_stated"
  | "contradicted"
  | "superseded"
  | "unordered"
  | "bad_pointer"
  | "pointer_mismatch"
  | "unavailable"
  | "other_withdrawn"
  | "record"

const TIMINGS = { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, firstConfirmedMs: null, totalMs: 1_460 }
const LEGS = { exact: "ok", keyword: "ok", vector: "ok" } as const
const CITATION = {
  n: 1,
  chunkId: "c0ffee",
  source: "slack",
  title: "#launch: The rollout starts on Monday.",
  url: "https://chat.example.test/launch/m1",
  ts: "2026-03-02T09:00:00.000Z",
  visibility: "public" as const
}
// A chip as a window is shown it: what the other side was heard to say, and the answer that waits for it, never its text.
const CHIP = { answerId: "01JE0ANSWER", meetingId: "made-up-meeting", heard: "So are we still good for the 21st?" }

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
  "meetings.changed": { meetingId: "made-up-meeting" },
  "sources.changed": { accountIds: ["01JE0ACCT00000000000000001"] },
  "answer.state": { answerId: "01JE0ANSWER", state: "retrieving", question: "When does the rollout start?" },
  "answer.step": { answerId: "01JE0ANSWER", step: { round: 1, tool: "search", say: "rollout start date", found: 2 } },
  "answer.line": {
    answerId: "01JE0ANSWER",
    line: {
      n: 1,
      kind: "headline",
      text: "The rollout starts on Monday.",
      citations: [1],
      screenOnly: false,
      general: false,
      meeting: false,
      state: "checking",
      reason: null,
      confirmed: false
    }
  },
  "answer.check": { answerId: "01JE0ANSWER", n: 1, state: "confirmed", reason: "supported" },
  "answer.citations": { answerId: "01JE0ANSWER", citations: [CITATION] },
  "answer.done": { answerId: "01JE0ANSWER", outcome: "cited", timings: TIMINGS, legs: LEGS },
  "answers.changed": { answerIds: ["01JE0ANSWER"] },
  "suggestion.state": { chip: CHIP, paused: false },
  "calendar.changed": {},
  "facts.changed": { subjectIds: ["made-up-subject"] }
}
const ANSWER_EVENTS = ["answer.state", "answer.step", "answer.line", "answer.check", "answer.citations", "answer.done"] as const
const STEP = SAMPLES["answer.step"].step
const ANSWER_LINE = SAMPLES["answer.line"].line
const CHECK = SAMPLES["answer.check"]
const DONE = SAMPLES["answer.done"]

const STATE = SAMPLES["session.state"]
const LINE = SAMPLES["session.transcript"]
const ALL_EVENTS = [
  "core.status",
  "settings.changed",
  "session.state",
  "session.transcript",
  "session.notice",
  "meetings.changed",
  "sources.changed",
  ...ANSWER_EVENTS,
  "answers.changed",
  "suggestion.state",
  "calendar.changed",
  "facts.changed"
]
// No window can ask for a fact, so no window is told that one changed.
const KEPT_FROM_WINDOWS = ["facts.changed"]

describe("the event table", () => {
  it("lists every event the core emits", () => {
    expect(EVENT_NAMES).toEqual(ALL_EVENTS)
  })

  it("lets a window hear every one of them but the one about facts: none says more than a window may ask for", () => {
    const heard = ALL_EVENTS.filter((name) => !KEPT_FROM_WINDOWS.includes(name))

    expect(WINDOW_EVENTS).toEqual(heard)
    expect(EVENT_NAMES.filter((name) => EVENTS[name].window)).toEqual(heard)
    expect(EVENT_NAMES.filter((name) => !EVENTS[name].window)).toEqual(KEPT_FROM_WINDOWS)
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

  it.each(["start", "pause", "resume", "finish", "discard", "stop", "stt_failed", "stt_auth", "stt_key_changed", "failed"] as const)(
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

  it.each(["stt_reconnecting", "stt_recovered", "stt_failed", "stt_auth", "stt_key_changed", "audio_gap"] as const)(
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

  it("sources.changed names the accounts whose listing is another than it was, one at least", () => {
    const params = { accountIds: ["01JE0ACCT00000000000000001", "01JE0ACCT00000000000000002"] }

    expect(EVENTS["sources.changed"].params.parse(params)).toStrictEqual(params)
  })

  it.each([
    ["no account at all: an event is sent only for an account that changed", { accountIds: [] }],
    ["an account that is not named by a string", { accountIds: [7] }],
    ["one id in place of the list", { accountId: "01JE0ACCT00000000000000001" }],
    ["one id where the list belongs", { accountIds: "01JE0ACCT00000000000000001" }],
    ["no ids", {}],
    ["what changed beside the ids: a client asks for the list", { accountIds: ["01JE0ACCT00000000000000001"], status: "paused" }],
    ["the accounts themselves in place of their ids", { accountIds: [{ accountId: "01JE0ACCT00000000000000001", label: "Work" }] }]
  ])("sources.changed rejects %s", (_label, params) => {
    expect(EVENTS["sources.changed"].params.safeParse(params).success).toBe(false)
  })

  it.each(ANSWER_EVENTS)("%s rejects an answer that is not named, and one named by nothing", (event) => {
    expect(EVENTS[event].params.safeParse({ ...SAMPLES[event], answerId: undefined }).success).toBe(false)
    expect(EVENTS[event].params.safeParse({ ...SAMPLES[event], answerId: "" }).success).toBe(false)
  })

  it("answer.state tells of the two stages before an answer's first line, of a deeper search and of the wait for its lines' checks, and of no other", () => {
    const { params } = EVENTS["answer.state"]

    for (const state of ["generating", "following_up", "checking"]) {
      expect(params.parse({ answerId: "01JE0ANSWER", state })).toStrictEqual({ answerId: "01JE0ANSWER", state })
    }
    for (const state of ["running", "done", "cited", "searching", ""]) {
      expect(params.safeParse({ answerId: "01JE0ANSWER", state }).success).toBe(false)
    }
  })

  it("answer.state names the question the answer is for with its first stage, as the words it came to", () => {
    const { params } = EVENTS["answer.state"]
    const searching = { answerId: "01JE0ANSWER", state: "retrieving", question: "So are we still good for the 21st?" }

    expect(params.parse(searching)).toStrictEqual(searching)
  })

  it.each([
    ["the first stage without its question", { answerId: "01JE0ANSWER", state: "retrieving" }],
    ["the question over again with the second stage", { answerId: "01JE0ANSWER", state: "generating", question: "When does it start?" }],
    [
      "the question over again with the wait for the checks",
      { answerId: "01JE0ANSWER", state: "checking", question: "When does it start?" }
    ],
    ["the question over again with the deeper search", { answerId: "01JE0ANSWER", state: "following_up", question: "When does it start?" }],
    ["a question that is not a string", { answerId: "01JE0ANSWER", state: "retrieving", question: ["When does it start?"] }],
    ["the meeting beside the question: the answer is asked for by its id", { ...SAMPLES["answer.state"], meetingId: "made-up-meeting" }]
  ])("answer.state rejects %s", (_label, value) => {
    expect(EVENTS["answer.state"].params.safeParse(value).success).toBe(false)
  })

  it("answer.step tells of a search a deeper search ran, by its words, an item it read around, by its title, or an item whose record it looked up, by the key the call gave, and of what each showed", () => {
    const { params } = EVENTS["answer.step"]
    const steps = [
      STEP,
      { round: 2, tool: "read", say: "#launch: The rollout starts on Monday.", found: 3 },
      { round: 2, tool: "timeline", say: "ENG-142", found: 1 },
      { round: 3, tool: "timeline", say: "ENG-142", found: 0 },
      { ...STEP, found: 0 },
      { round: 1, tool: "find_files", say: "embedder", found: 2 },
      { round: 1, tool: "search_code", say: "MAX_BATCH", found: 4 },
      { round: 2, tool: "read_file", say: "src/embedder.ts:1-160", found: 160 }
    ]

    expect(TRAIL_TOOLS).toEqual(["search", "read", "timeline", "find_files", "search_code", "read_file"])
    for (const step of steps) expect(params.parse({ answerId: "01JE0ANSWER", step })).toStrictEqual({ answerId: "01JE0ANSWER", step })
  })

  it.each([
    ["a step of round 0: the rounds of a deeper search are numbered from 1", { ...STEP, round: 0 }],
    ["a step of a round between two rounds", { ...STEP, round: 1.5 }],
    ["a step of a tool no deeper search has", { ...STEP, tool: "count" }],
    ["a step that showed fewer than no excerpts", { ...STEP, found: -1 }],
    ["a step without its words", { ...STEP, say: undefined }],
    ["a step that carries what it showed beside how many it showed", { ...STEP, excerpts: ["The rollout starts on Monday."] }],
    ["the words alone in place of the step", STEP.say]
  ])("answer.step rejects %s", (_label, step) => {
    expect(EVENTS["answer.step"].params.safeParse({ answerId: "01JE0ANSWER", step }).success).toBe(false)
  })

  it("answer.line carries a headline or a bullet, with the excerpts it cites or the word that it rests on the screen alone", () => {
    const { params } = EVENTS["answer.line"]
    const lines = [
      { ...ANSWER_LINE, kind: "bullet", citations: [2, 5] },
      { ...ANSWER_LINE, citations: [], screenOnly: true, general: false, meeting: false, state: "not_confirmed", reason: "unavailable" }
    ]

    for (const line of lines) expect(params.parse({ answerId: "01JE0ANSWER", line })).toStrictEqual({ answerId: "01JE0ANSWER", line })
  })

  it("answer.line says where the check of a line stands: under way with no reason yet, or what it came to and why", () => {
    const { params } = EVENTS["answer.line"]
    const lines = [
      ANSWER_LINE,
      { ...ANSWER_LINE, citations: [], screenOnly: true, general: false, meeting: false, state: "not_confirmed", reason: "unavailable" },
      { ...ANSWER_LINE, state: "confirmed", reason: "supported", confirmed: true },
      { ...ANSWER_LINE, state: "confirmed", reason: "record", confirmed: true }
    ]

    for (const line of lines) expect(params.parse({ answerId: "01JE0ANSWER", line })).toStrictEqual({ answerId: "01JE0ANSWER", line })
  })

  it("answer.line knows four states of a line's check and ten reasons for them, the eight a check comes to first", () => {
    expect(ANSWER_LINE_STATES).toEqual(["checking", "confirmed", "not_confirmed", "withdrawn"])
    expect(ANSWER_LINE_REASONS).toEqual([
      "supported",
      "not_stated",
      "contradicted",
      "superseded",
      "unordered",
      "bad_pointer",
      "pointer_mismatch",
      "unavailable",
      "other_withdrawn",
      "record"
    ])
  })

  it.each([
    ["a line of a kind no answer is shown with", { ...ANSWER_LINE, kind: "side" }],
    ["a line without its text", { ...ANSWER_LINE, text: undefined }],
    ["a line that cites excerpt 0", { ...ANSWER_LINE, citations: [0] }],
    ["a line that cites an excerpt by its mark", { ...ANSWER_LINE, citations: ["E1"] }],
    ["a line that does not say whether it rests on the screen", { ...ANSWER_LINE, screenOnly: undefined }],
    ["a line that does not say whether what it claims was confirmed", { ...ANSWER_LINE, confirmed: undefined }],
    ["a line with a link beside its text", { ...ANSWER_LINE, url: "https://made-up.example.test" }],
    ["the text alone in place of the line", ANSWER_LINE.text],
    ["a line without its number", { ...ANSWER_LINE, n: undefined }],
    ["a line numbered 0: the lines of an answer are numbered from 1", { ...ANSWER_LINE, n: 0 }],
    ["a line numbered between two lines", { ...ANSWER_LINE, n: 1.5 }],
    ["a line that does not say where its check stands", { ...ANSWER_LINE, state: undefined, reason: "not_stated" }],
    ["a line in a state no check has", { ...ANSWER_LINE, state: "pending", reason: "not_stated" }],
    ["a line that leaves its reason out", { ...ANSWER_LINE, state: "not_confirmed", reason: undefined }],
    ["a line that is still checked and has a reason", { ...ANSWER_LINE, reason: "supported" }],
    ["a line whose check is over and has no reason", { ...ANSWER_LINE, state: "confirmed", confirmed: true }],
    ["a line with a reason no check gives", { ...ANSWER_LINE, state: "not_confirmed", reason: "late" }],
    [
      "a line told as confirmed that is in another state",
      { ...ANSWER_LINE, state: "not_confirmed", reason: "not_stated", confirmed: true }
    ],
    ["a confirmed line that is not told as confirmed", { ...ANSWER_LINE, state: "confirmed", reason: "supported" }]
  ])("answer.line rejects %s", (_label, line) => {
    expect(EVENTS["answer.line"].params.safeParse({ answerId: "01JE0ANSWER", line }).success).toBe(false)
  })

  it("answer.check tells what the check of a line came to, by the line's number: any of the three ends a check has, each with its reason", () => {
    const { params } = EVENTS["answer.check"]
    const settled = [
      CHECK,
      { ...CHECK, n: 3, state: "not_confirmed", reason: "unavailable" },
      { ...CHECK, state: "withdrawn", reason: "contradicted" },
      { ...CHECK, n: 2, state: "withdrawn", reason: "other_withdrawn" }
    ]

    for (const check of settled) expect(params.parse(check)).toStrictEqual(check)
  })

  it.each([
    ["a check that is still under way: the event is sent once it is over", { ...CHECK, state: "checking" }],
    ["a check with no state", { ...CHECK, state: undefined }],
    ["a check with no reason", { ...CHECK, reason: undefined }],
    ["null in place of the reason, which only a line that is still checked has", { ...CHECK, reason: null }],
    ["a reason no check gives", { ...CHECK, reason: "late" }],
    ["a line numbered 0: the lines of an answer are numbered from 1", { ...CHECK, n: 0 }],
    ["a line numbered between two lines", { ...CHECK, n: 1.5 }],
    ["a check of no line", { ...CHECK, n: undefined }],
    ["the line's text beside its number", { ...CHECK, text: "The rollout starts on Monday." }]
  ])("answer.check rejects %s", (_label, params) => {
    expect(EVENTS["answer.check"].params.safeParse(params).success).toBe(false)
  })

  it("answer.citations carries an excerpt with no link, which is null then", () => {
    const params = { answerId: "01JE0ANSWER", citations: [CITATION, { ...CITATION, n: 2, url: null }] }

    expect(EVENTS["answer.citations"].params.parse(params)).toStrictEqual(params)
  })

  // A private channel's excerpt and a direct message's are marked where an answer shows its sources.
  it("answer.citations carries who can see each excerpt where it was said: public, private, or a direct message", () => {
    const params = {
      answerId: "01JE0ANSWER",
      citations: [CITATION, { ...CITATION, n: 2, visibility: "private" }, { ...CITATION, n: 3, visibility: "dm" }]
    }

    expect(EVENTS["answer.citations"].params.parse(params)).toStrictEqual(params)
  })

  it.each([
    ["no excerpt: the event is sent when there is one to tell of", []],
    ["an excerpt numbered 0", [{ ...CITATION, n: 0 }]],
    ["an excerpt without its chunk", [{ ...CITATION, chunkId: undefined }]],
    ["an excerpt without its title", [{ ...CITATION, title: undefined }]],
    ["an excerpt whose link is left out", [{ ...CITATION, url: undefined }]],
    ["an excerpt whose time is not in the fixed form", [{ ...CITATION, ts: "2026-03-02" }]],
    ["an excerpt that carries its text", [{ ...CITATION, text: "The rollout starts on Monday." }]],
    ["an excerpt that does not say who can see it at its source", [{ ...CITATION, visibility: undefined }]],
    ["an excerpt whose visibility the protocol has no word for", [{ ...CITATION, visibility: "team" }]]
  ])("answer.citations rejects %s", (_label, citations) => {
    expect(EVENTS["answer.citations"].params.safeParse({ answerId: "01JE0ANSWER", citations }).success).toBe(false)
  })

  it("answer.done carries every way an answer can end: a reason with an abstention, an error with a failure, and neither otherwise", () => {
    const { params } = EVENTS["answer.done"]
    const unreached = { retrievalMs: null, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 3 }
    const ends = [
      { ...DONE, outcome: "partial" },
      { ...DONE, outcome: "conflicting", legs: { ...LEGS, vector: "timed_out" } },
      { ...DONE, outcome: "cited", legs: { ...LEGS, vector: "partial" } },
      { ...DONE, outcome: "cancelled", timings: unreached, legs: null },
      { ...DONE, outcome: "not_recorded", reason: "nothing_found", legs: { ...LEGS, vector: "off" } },
      { ...DONE, outcome: "not_recorded", reason: "unsupported" },
      { ...DONE, outcome: "not_recorded", reason: "deep_unavailable" },
      { ...DONE, outcome: "not_recorded", reason: "limit_reached" },
      { ...DONE, outcome: "not_recorded", reason: "not_in_code" },
      { ...DONE, outcome: "failed", error: "not_configured" },
      { ...DONE, outcome: "failed", error: "internal", timings: unreached, legs: null }
    ]

    for (const end of ends) expect(params.parse(end)).toStrictEqual(end)
  })

  it("answer.done says how long it took until a line was first confirmed, which is null for an answer in which no line ended confirmed", () => {
    const { params } = EVENTS["answer.done"]
    const confirmed = { ...DONE, timings: { ...TIMINGS, firstConfirmedMs: 1_300 } }

    expect(params.parse(confirmed)).toStrictEqual(confirmed)
    expect(params.parse(DONE)).toStrictEqual(DONE)
  })

  it.each([
    ["an outcome no answer has", { ...DONE, outcome: "running" }],
    ["an abstention without its reason", { ...DONE, outcome: "not_recorded" }],
    ["a failure without its error", { ...DONE, outcome: "failed" }],
    ["a reason beside an outcome that is no abstention", { ...DONE, reason: "nothing_found" }],
    ["the reason of a deeper search that could not run, beside an outcome that is no abstention", { ...DONE, reason: "deep_unavailable" }],
    ["the reason of a deeper search that reached its limit, beside an outcome that is no abstention", { ...DONE, reason: "limit_reached" }],
    ["an error beside an outcome that is no failure", { ...DONE, outcome: "cancelled", error: "internal" }],
    ["an abstention that carries an error in place of its reason", { ...DONE, outcome: "not_recorded", error: "internal" }],
    ["a reason no abstention gives", { ...DONE, outcome: "not_recorded", reason: "outranked" }],
    ["an error no answer fails with", { ...DONE, outcome: "failed", error: "timeout" }],
    ["an answer that says nothing of its search, which is null when it had none", { ...DONE, legs: undefined }],
    ["a search with a leg left out", { ...DONE, legs: { exact: "ok", keyword: "ok" } }],
    ["a leg that ended in a way no leg can", { ...DONE, legs: { ...LEGS, vector: "skipped" } }],
    ["no timings", { ...DONE, timings: undefined }],
    ["timings without the total", { ...DONE, timings: { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, firstConfirmedMs: null } }],
    [
      "timings without the time to the first confirmed line, which is null when there is none",
      { ...DONE, timings: { retrievalMs: 41, firstTextMs: 870, firstLineMs: 1_020, totalMs: 1_460 } }
    ],
    ["a timing that is text", { ...DONE, timings: { ...TIMINGS, totalMs: "1460" } }],
    ["a time to the first confirmed line that is text", { ...DONE, timings: { ...TIMINGS, firstConfirmedMs: "1300" } }],
    ["the answer's lines: they came as they passed", { ...DONE, lines: [ANSWER_LINE] }]
  ])("answer.done rejects %s", (_label, params) => {
    expect(EVENTS["answer.done"].params.safeParse(params).success).toBe(false)
  })

  it("answers.changed names the answers that are no longer what a client read, one at least", () => {
    const params = { answerIds: ["01JE0ANSWER", "01JE1ANSWER"] }

    expect(EVENTS["answers.changed"].params.parse(params)).toStrictEqual(params)
  })

  it.each([
    ["no answer: an event is sent only for an answer that changed", { answerIds: [] }],
    ["an answer named by nothing", { answerIds: ["01JE0ANSWER", ""] }],
    ["an answer that is not named by a string", { answerIds: [7] }],
    ["one id in place of the list", { answerIds: "01JE0ANSWER" }],
    ["no ids", {}],
    ["what became of each answer beside its id: a client asks for that", { answerIds: ["01JE0ANSWER"], deleted: ["01JE0ANSWER"] }],
    ["why they changed, which would name a source or a meeting", { answerIds: ["01JE0ANSWER"], meetingId: "made-up-meeting" }],
    ["the answers themselves in place of their ids", { answerIds: [{ answerId: "01JE0ANSWER", lines: [] }] }]
  ])("answers.changed rejects %s", (_label, params) => {
    expect(EVENTS["answers.changed"].params.safeParse(params).success).toBe(false)
  })

  it("suggestion.state tells a window of no chip, and that chips are paused", () => {
    const paused = { chip: null, paused: true }

    expect(EVENTS["suggestion.state"].params.parse(paused)).toStrictEqual(paused)
    expect(EVENTS["suggestion.state"].window).toBe(true)
  })

  it.each([
    ["a chip with no line heard", { chip: { answerId: CHIP.answerId, meetingId: CHIP.meetingId }, paused: false }],
    ["a chip whose line heard is empty", { chip: { ...CHIP, heard: "" }, paused: false }],
    ["a chip with a member too many: the answer it offers", { chip: { ...CHIP, text: "The rollout starts on Monday." }, paused: false }],
    ["a chip whose answer is named by nothing", { chip: { ...CHIP, answerId: "" }, paused: false }],
    ["a chip with no meeting", { chip: { answerId: CHIP.answerId, heard: CHIP.heard }, paused: false }],
    ["no word on whether chips are paused", { chip: null }],
    ["a word in place of the flag", { chip: null, paused: "yes" }]
  ])("suggestion.state rejects %s", (_label, params) => {
    expect(EVENTS["suggestion.state"].params.safeParse(params).success).toBe(false)
  })

  it("calendar.changed tells a window only that calendar.events answers otherwise now, which the window asks", () => {
    expect(EVENTS["calendar.changed"].params.parse({})).toStrictEqual({})
    expect(EVENTS["calendar.changed"].window).toBe(true)
  })

  it.each([
    ["the meeting cued: a window asks for it", { cue: { accountId: "made-up-account", eventId: "made-up-event" } }],
    ["the meeting's title, which is the invitation's own text", { title: "Made-up ledger review" }],
    ["the account whose calendar changed", { accountId: "made-up-account" }],
    ["what changed", { changed: ["cue"] }]
  ])("calendar.changed rejects %s", (_label, params) => {
    expect(EVENTS["calendar.changed"].params.safeParse(params).success).toBe(false)
  })

  it("facts.changed names the subjects whose facts are no longer what a client read, one at least", () => {
    const params = { subjectIds: ["made-up-subject", "another-subject"] }

    expect(EVENTS["facts.changed"].params.parse(params)).toStrictEqual(params)
  })

  it.each([
    ["no subject: an event is sent only for a subject whose facts changed", { subjectIds: [] }],
    ["a subject named by nothing", { subjectIds: ["made-up-subject", ""] }],
    ["a subject that is not named by a string", { subjectIds: [7] }],
    ["one id in place of the list", { subjectIds: "made-up-subject" }],
    ["no ids", {}],
    ["which property changed: a client asks for the facts", { subjectIds: ["made-up-subject"], predicates: ["owner"] }],
    ["the value a fact has now, which is what a source said", { subjectIds: ["made-up-subject"], value: "Theo Brandt" }],
    ["why they changed, which would name a source", { subjectIds: ["made-up-subject"], accountId: "acct-work" }],
    ["the facts themselves in place of their subjects' ids", { subjectIds: [{ subjectId: "made-up-subject", facts: [] }] }]
  ])("facts.changed rejects %s", (_label, params) => {
    expect(EVENTS["facts.changed"].params.safeParse(params).success).toBe(false)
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
      | "core.status"
      | "settings.changed"
      | "session.state"
      | "session.transcript"
      | "session.notice"
      | "meetings.changed"
      | "sources.changed"
      | "answer.state"
      | "answer.step"
      | "answer.line"
      | "answer.check"
      | "answer.citations"
      | "answer.done"
      | "answers.changed"
      | "suggestion.state"
      | "calendar.changed"
      | "facts.changed"
    >()
    expectTypeOf<EventParams<"core.status">>().toEqualTypeOf<{ status: "stopping" }>()
    expectTypeOf<EventParams<"settings.changed">>().toEqualTypeOf<{ keys: SettingKey[] }>()
    expectTypeOf<EventParams<"session.state">>().toEqualTypeOf<{
      state: SessionState
      meetingId: string
      reason: "start" | "pause" | "resume" | "finish" | "discard" | "stop" | "stt_failed" | "stt_auth" | "stt_key_changed" | "failed"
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
      code: "stt_reconnecting" | "stt_recovered" | "stt_failed" | "stt_auth" | "stt_key_changed" | "audio_gap"
      channel: MeetingChannel
    }>()
    expectTypeOf<EventParams<"meetings.changed">>().toEqualTypeOf<{ meetingId: string }>()
    expectTypeOf<EventParams<"sources.changed">>().toEqualTypeOf<{ accountIds: string[] }>()
    expectTypeOf<EventParams<"answer.state">>().toEqualTypeOf<{
      answerId: string
      state: "retrieving" | "generating" | "following_up" | "checking"
      question?: string | undefined
    }>()
    expectTypeOf<EventParams<"answer.step">>().toEqualTypeOf<{
      answerId: string
      step: {
        round: number
        tool: "search" | "read" | "timeline" | "find_files" | "search_code" | "read_file"
        say: string
        found: number
      }
    }>()
    expectTypeOf<EventParams<"answer.line">>().toEqualTypeOf<{
      answerId: string
      line: {
        n: number
        kind: "headline" | "bullet"
        text: string
        citations: number[]
        screenOnly: boolean
        general: boolean
        meeting: boolean
        state: "checking" | "confirmed" | "not_confirmed" | "withdrawn"
        reason: LineReason | null
        confirmed: boolean
      }
    }>()
    expectTypeOf<EventParams<"answer.check">>().toEqualTypeOf<{
      answerId: string
      n: number
      state: "confirmed" | "not_confirmed" | "withdrawn"
      reason: LineReason
    }>()
    expectTypeOf<EventParams<"answer.citations">["citations"][number]>().toEqualTypeOf<{
      n: number
      chunkId: string
      source: string
      title: string
      url: string | null
      ts: string
      visibility: "public" | "private" | "dm"
    }>()
    expectTypeOf<EventParams<"answer.done">>().toEqualTypeOf<{
      answerId: string
      outcome: "cited" | "partial" | "conflicting" | "not_recorded" | "failed" | "cancelled"
      reason?:
        | "nothing_found"
        | "source_stale"
        | "model_said_so"
        | "needs_deep_search"
        | "unsupported"
        | "deep_unavailable"
        | "limit_reached"
        | "not_in_code"
        | undefined
      error?: "not_configured" | "rate_limited" | "provider_error" | "internal" | "interrupted" | undefined
      timings: {
        retrievalMs: number | null
        firstTextMs: number | null
        firstLineMs: number | null
        firstConfirmedMs: number | null
        totalMs: number
      }
      legs: { exact: LegStatus; keyword: LegStatus; vector: LegStatus } | null
    }>()
    expectTypeOf<EventParams<"answers.changed">>().toEqualTypeOf<{ answerIds: string[] }>()
    expectTypeOf<EventParams<"suggestion.state">>().toEqualTypeOf<{
      chip: { answerId: string; meetingId: string; heard: string } | null
      paused: boolean
    }>()
    expectTypeOf<EventParams<"calendar.changed">>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<EventParams<"facts.changed">>().toEqualTypeOf<{ subjectIds: string[] }>()
  })
})
