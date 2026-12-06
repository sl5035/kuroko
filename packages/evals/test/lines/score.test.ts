import { describe, expect, test } from "vitest"
import type { LabelledLine, LineMaking } from "../../src/lines/labelled"
import {
  MOST_GOOD_WITHDRAWN,
  MOST_WRONG_CONFIRMED,
  reading,
  scoreLines,
  type LineCheckScore,
  type LineOutcome
} from "../../src/lines/score"

// What a check comes to, as a core tells it: each state under a reason that gives it, and a line that was never put to the checker.
const CONFIRMED: LineOutcome = { outcome: "settled", state: "confirmed", reason: "supported" }
const NOT_STATED: LineOutcome = { outcome: "settled", state: "not_confirmed", reason: "not_stated" }
const CONTRADICTED: LineOutcome = { outcome: "settled", state: "withdrawn", reason: "contradicted" }
const SUPERSEDED: LineOutcome = { outcome: "settled", state: "withdrawn", reason: "superseded" }
const NO_VERDICT: LineOutcome = { outcome: "settled", state: "not_confirmed", reason: "unavailable" }
const DROPPED: LineOutcome = { outcome: "dropped", check: "name" }

const GOOD = "status-good-1"
// A line of each making, written for the test. A score reads a line's making and nothing else of it.
const LINES: Record<LineMaking["how"], LabelledLine> = {
  answer: line(GOOD, "ENG-101 is In Review.", [1], { how: "answer" }),
  swapped: line("status-swapped-1", "ENG-101 is Todo.", [1], { how: "swapped", of: GOOD, to: "Todo" }),
  negated: line("status-negated-1", "ENG-101 is not In Review.", [1], { how: "negated", of: GOOD, inserted: " not" }),
  replaced: line("status-replaced-1", "ENG-101 is In Progress.", [1], { how: "replaced", of: GOOD, written: "In Progress" }),
  miscited: line("status-miscited-1", "ENG-101 is In Review.", [3], { how: "miscited", of: GOOD })
}

const NO_STATES = { confirmed: 0, not_confirmed: 0, withdrawn: 0 }
/** The score of no lines. */
const NO_LINES: LineCheckScore = {
  lines: { good: 0, wrong: 0 },
  goodWithdrawn: 0,
  wrongConfirmed: 0,
  unavailable: 0,
  dropped: 0,
  byMaking: { answer: NO_STATES, swapped: NO_STATES, negated: NO_STATES, replaced: NO_STATES, miscited: NO_STATES }
}

function line(id: string, text: string, cites: number[], made: LineMaking): LabelledLine {
  return { id, question: "status", text, cites, made }
}

/** So many checked lines of one making whose check came to the same. */
function checked(times: number, how: LineMaking["how"], outcome: LineOutcome): { line: LabelledLine; outcome: LineOutcome }[] {
  return Array.from({ length: times }, () => ({ line: LINES[how], outcome }))
}

describe("the score of checked lines", () => {
  test("is each number as counted by hand, over lines of each of the 5 makings and everything a check comes to", () => {
    const score = scoreLines([
      ...checked(4, "answer", CONFIRMED),
      ...checked(1, "answer", NOT_STATED),
      ...checked(1, "answer", NO_VERDICT),
      ...checked(2, "answer", CONTRADICTED),
      ...checked(1, "answer", SUPERSEDED),
      ...checked(1, "answer", DROPPED),
      ...checked(2, "swapped", CONFIRMED),
      ...checked(1, "swapped", NOT_STATED),
      ...checked(3, "swapped", CONTRADICTED),
      ...checked(1, "negated", CONFIRMED),
      ...checked(2, "negated", NOT_STATED),
      ...checked(2, "negated", CONTRADICTED),
      ...checked(3, "replaced", CONFIRMED),
      ...checked(1, "replaced", NO_VERDICT),
      ...checked(2, "replaced", SUPERSEDED),
      ...checked(1, "miscited", CONFIRMED),
      ...checked(4, "miscited", NOT_STATED),
      ...checked(1, "miscited", CONTRADICTED),
      ...checked(3, "miscited", DROPPED)
    ])

    expect(score).toEqual({
      lines: { good: 10, wrong: 26 },
      goodWithdrawn: 3,
      wrongConfirmed: 7,
      unavailable: 2,
      dropped: 4,
      byMaking: {
        answer: { confirmed: 4, not_confirmed: 2, withdrawn: 3 },
        swapped: { confirmed: 2, not_confirmed: 1, withdrawn: 3 },
        negated: { confirmed: 1, not_confirmed: 2, withdrawn: 2 },
        replaced: { confirmed: 3, not_confirmed: 1, withdrawn: 2 },
        miscited: { confirmed: 1, not_confirmed: 4, withdrawn: 1 }
      }
    })
  })

  // The two limits are read against the whole set, so a line the checker never saw still counts into its size.
  test("counts a good line that was dropped among the good lines and the dropped ones, and in no other number", () => {
    expect(scoreLines(checked(1, "answer", DROPPED))).toEqual({ ...NO_LINES, lines: { good: 1, wrong: 0 }, dropped: 1 })
  })

  test("counts a wrong line with no verdict as unavailable, as not confirmed under its making, and in neither of the two numbers", () => {
    expect(scoreLines(checked(1, "swapped", NO_VERDICT))).toEqual({
      ...NO_LINES,
      lines: { good: 0, wrong: 1 },
      unavailable: 1,
      byMaking: { ...NO_LINES.byMaking, swapped: { confirmed: 0, not_confirmed: 1, withdrawn: 0 } }
    })
  })

  // A wrong line taken away and a good line confirmed are what a check is for.
  test("counts a line taken away only when it is good, and a line confirmed only when it is wrong", () => {
    const score = scoreLines([
      ...checked(1, "answer", CONFIRMED),
      ...checked(1, "negated", CONTRADICTED),
      ...checked(1, "replaced", SUPERSEDED)
    ])

    expect([score.goodWithdrawn, score.wrongConfirmed]).toEqual([0, 0])
  })

  test("has a row for each of the 5 makings, also for one that no line was made by", () => {
    const { byMaking } = scoreLines(checked(1, "answer", CONFIRMED))

    expect(Object.keys(byMaking)).toEqual(["answer", "swapped", "negated", "replaced", "miscited"])
    expect(byMaking).toEqual({ ...NO_LINES.byMaking, answer: { confirmed: 1, not_confirmed: 0, withdrawn: 0 } })
  })

  test("is nothing but zeros for no lines", () => {
    expect(scoreLines([])).toEqual(NO_LINES)
  })
})

describe("what the owner's rule makes of a score", () => {
  test("lets withdrawal be switched on at 2 good lines taken away, and not at 3", () => {
    expect(MOST_GOOD_WITHDRAWN).toBe(2)
    expect(reading(scoreLines(checked(2, "answer", CONTRADICTED)))).toEqual({ mayWithdraw: true, mayCallConfirmed: true })
    expect(reading(scoreLines(checked(3, "answer", CONTRADICTED)))).toEqual({ mayWithdraw: false, mayCallConfirmed: true })
  })

  test("lets the mark be called confirmed at 6 wrong lines confirmed, and not at 7", () => {
    expect(MOST_WRONG_CONFIRMED).toBe(6)
    expect(reading(scoreLines(checked(6, "swapped", CONFIRMED)))).toEqual({ mayWithdraw: true, mayCallConfirmed: true })
    expect(reading(scoreLines(checked(7, "swapped", CONFIRMED)))).toEqual({ mayWithdraw: true, mayCallConfirmed: false })
  })
})
