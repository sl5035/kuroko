import { describe, expect, test } from "vitest"
import type { FastPathEnding } from "../../src/answer/fastPath"
import {
  codeMayFollow,
  FOLLOW_UP_ROLES,
  FOLLOW_UP_WINDOW_MS,
  followUpDue,
  followUpStart,
  MAX_FOLLOW_UPS_A_DAY
} from "../../src/answer/route"

const NEEDS_DEEP: FastPathEnding = { state: "not_recorded", reason: "needs_deep_search" }
const UNSUPPORTED: FastPathEnding = { state: "not_recorded", reason: "unsupported" }
/** A question the user typed, whose fast path showed no line, with no picture of the screen. */
const TYPED = { trigger: "typed", linesShown: 0, image: false } as const
/** Room for a deeper search to start: its model takes tools, none runs, the cap holds nothing, and few started in the last 24 hours. */
const ROOM = { takesTools: true, oneRunning: false, capHolds: false, startedInLast24Hours: 0 }

describe("whether a deeper search is due once the fast path has ended", () => {
  test.each([
    ["the model said it needs one, for a typed question", NEEDS_DEEP, "typed"],
    ["the model said it needs one, for a question asked by hand", NEEDS_DEEP, "manual"],
    ["no line of the reply held up, for a typed question", UNSUPPORTED, "typed"],
    ["no line of the reply held up, for a question asked by hand", UNSUPPORTED, "manual"]
  ] as const)("is due when %s", (_when, ending, trigger) => {
    expect(followUpDue({ ...TYPED, ending, trigger })).toBe(true)
  })

  test.each([
    ["auto", NEEDS_DEEP],
    ["auto", UNSUPPORTED],
    ["suggested", NEEDS_DEEP],
    ["suggested", UNSUPPORTED]
  ] as const)("is never due for a question the core took by itself, its trigger %s: %j", (trigger, ending) => {
    expect(followUpDue({ ...TYPED, ending, trigger })).toBe(false)
  })

  test.each<FastPathEnding>([
    { state: "cited", reason: null },
    { state: "partial", reason: null },
    { state: "conflicting", reason: null },
    { state: "not_recorded", reason: "nothing_found" },
    { state: "not_recorded", reason: "source_stale" },
    { state: "not_recorded", reason: "model_said_so" },
    { state: "not_recorded", reason: "deep_unavailable" },
    { state: "not_recorded", reason: "not_in_code" },
    { state: "not_recorded", reason: "limit_reached" },
    { state: "failed", reason: "provider_error" }
  ])("is not due for any other ending: %j", (ending) => {
    expect(followUpDue({ ...TYPED, ending })).toBe(false)
    expect(followUpDue({ ...TYPED, ending, trigger: "manual" })).toBe(false)
  })

  test.each([NEEDS_DEEP, UNSUPPORTED])(
    "is not due once the fast path has shown a line, which a deeper search would not take back: %j",
    (ending) => {
      expect(followUpDue({ ...TYPED, ending, linesShown: 1 })).toBe(false)
      expect(followUpDue({ ...TYPED, ending, trigger: "manual", linesShown: 1 })).toBe(false)
    }
  )

  test.each([NEEDS_DEEP, UNSUPPORTED])("is not due for a question that came with a picture of the screen: %j", (ending) => {
    expect(followUpDue({ ...TYPED, ending, image: true })).toBe(false)
    expect(followUpDue({ ...TYPED, ending, trigger: "manual", image: true })).toBe(false)
  })
})

describe("whether a search of the code may follow a question", () => {
  test.each([
    ["typed", true],
    ["manual", true],
    ["auto", false],
    ["suggested", false]
  ] as const)("for one whose trigger is %s: %s, and never for one with a picture of the screen", (trigger, may) => {
    expect(codeMayFollow({ trigger, image: false })).toBe(may)
    expect(codeMayFollow({ trigger, image: true })).toBe(false)
  })
})

describe("whether a due deeper search starts", () => {
  test("starts when its model takes tools, no other runs, and fewer than twenty started in the last 24 hours", () => {
    expect(MAX_FOLLOW_UPS_A_DAY).toBe(20)
    expect(FOLLOW_UP_WINDOW_MS).toBe(86_400_000)
    expect(followUpStart(ROOM)).toBe("start")
    expect(followUpStart({ ...ROOM, startedInLast24Hours: 19 })).toBe("start")
  })

  test("is unavailable when its model cannot be offered tools, also while another runs and the day's searches are used", () => {
    expect(followUpStart({ ...ROOM, takesTools: false })).toBe("unavailable")
    expect(followUpStart({ takesTools: false, oneRunning: true, capHolds: false, startedInLast24Hours: 20 })).toBe("unavailable")
  })

  test("is unavailable when its model cannot be offered tools, also while the cap holds", () => {
    expect(followUpStart({ ...ROOM, takesTools: false, capHolds: true })).toBe("unavailable")
  })

  test("does not start now while another answer follows up", () => {
    expect(followUpStart({ ...ROOM, oneRunning: true })).toBe("not_now")
  })

  test("does not start now while the cap holds a model it would call, with room otherwise", () => {
    expect(followUpStart({ ...ROOM, capHolds: true })).toBe("not_now")
    expect(followUpStart({ ...ROOM, capHolds: true, startedInLast24Hours: 19 })).toBe("not_now")
  })

  test("asks the cap for the roles a deeper search calls: its turns, the embedding of each round's searches, and its lines' checks", () => {
    expect(FOLLOW_UP_ROLES).toEqual(["answer.deep", "embed", "classify"])
  })

  test("does not start now once twenty started in the last 24 hours, and starts at nineteen", () => {
    expect(followUpStart({ ...ROOM, startedInLast24Hours: 20 })).toBe("not_now")
    expect(followUpStart({ ...ROOM, startedInLast24Hours: 21 })).toBe("not_now")
    expect(followUpStart({ ...ROOM, startedInLast24Hours: 19 })).toBe("start")
  })
})
