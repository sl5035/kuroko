import type { CandidateRecord, ChipRecord } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import type { MeetingLabel } from "../../src/meeting/labels"
import { classifierTimes, scoreChips, turnOutcomes, type ClassifierTimes } from "../../src/meeting/score"

// A turn with each label, the first two asks the records answer.
const LABELS: MeetingLabel[] = [
  { turnEndMs: 1_000, label: "answerable", question: "owner", kind: "owner" },
  { turnEndMs: 2_000, label: "answerable", question: "status", kind: "status" },
  { turnEndMs: 3_000, label: "unanswerable", question: "budget", kind: "quantity" },
  { turnEndMs: 4_000, label: "not_an_ask" },
  { turnEndMs: 5_000, label: "unfinished" }
]
const NONE_ASKED: ClassifierTimes = { asked: 0, judged: 0, late: 0, failed: 0, medianMs: null, slowestMs: null }

/** A candidate as its row keeps it, the classifier asked under a version of its instructions unless it was rationed. */
function candidate(
  id: string,
  turnEndMs: number,
  ending: Pick<CandidateRecord, "outcome" | "classifyMs"> & Partial<Pick<CandidateRecord, "verdict" | "kind">>
): CandidateRecord {
  return {
    id,
    meetingId: "meeting-1",
    firstSeq: 1,
    lastSeq: 1,
    turnEndMs,
    words: 5,
    shape: "wh",
    mark: true,
    names: 0,
    joined: false,
    promptVersion: ending.outcome === "rationed" ? null : "made-up-prompt-1",
    verdict: null,
    kind: null,
    createdAt: "2026-11-20T10:00:00.000Z",
    ...ending
  }
}

/** Candidates judged by the classifier in so many milliseconds each. */
function judgedIn(...times: number[]): CandidateRecord[] {
  return times.map((classifyMs, index) => candidate(`judged-${index}`, index, { outcome: "judged", classifyMs, verdict: "no" }))
}

describe("scoreChips", () => {
  test("scores a chip on an answerable turn right, one on any other turn wrong, and an answerable turn without one missed", () => {
    expect(scoreChips(LABELS, new Set([1_000, 3_000, 4_000, 5_000]))).toEqual({ chips: 4, right: 1, wrong: 3, missed: 1 })
    expect(scoreChips(LABELS, new Set([1_000, 2_000]))).toEqual({ chips: 2, right: 2, wrong: 0, missed: 0 })
  })

  test("gives no chip and every answerable turn missed for the empty set", () => {
    expect(scoreChips(LABELS, new Set())).toEqual({ chips: 0, right: 0, wrong: 0, missed: 2 })
  })

  // No turn the labels leave out asks what the records answer.
  test("scores a chip on a turn no label names wrong", () => {
    expect(scoreChips(LABELS, new Set([1_000, 4_500]))).toEqual({ chips: 2, right: 1, wrong: 1, missed: 1 })
  })
})

describe("classifierTimes", () => {
  test("gives the middle and the slowest time of the records judged or late among those the classifier was asked for", () => {
    const records = [
      ...judgedIn(900, 300),
      candidate("late", 10, { outcome: "late", classifyMs: 2_500 }),
      // Late at its candidate's deadline, before any reply: counted, with no time.
      candidate("late-at-deadline", 11, { outcome: "late", classifyMs: null }),
      candidate("failed", 12, { outcome: "failed", classifyMs: 40 }),
      candidate("superseded", 13, { outcome: "superseded", classifyMs: null }),
      candidate("stopped", 14, { outcome: "stopped", classifyMs: null }),
      candidate("pending", 15, { outcome: "pending", classifyMs: null }),
      candidate("rationed", 16, { outcome: "rationed", classifyMs: null })
    ]

    expect(classifierTimes(records)).toEqual({ asked: 8, judged: 2, late: 2, failed: 1, medianMs: 900, slowestMs: 2_500 })
  })

  test("gives the lower of the two middle times for an even count", () => {
    expect(classifierTimes(judgedIn(1_200, 300, 900, 400))).toEqual({ ...NONE_ASKED, asked: 4, judged: 4, medianMs: 400, slowestMs: 1_200 })
  })

  test("gives the one time as both for a single record", () => {
    expect(classifierTimes(judgedIn(650))).toEqual({ ...NONE_ASKED, asked: 1, judged: 1, medianMs: 650, slowestMs: 650 })
  })

  test("gives no time while none was asked, and counts no rationed record as asked", () => {
    const rationed = [
      candidate("rationed-1", 1, { outcome: "rationed", classifyMs: null }),
      candidate("rationed-2", 2, { outcome: "rationed", classifyMs: null })
    ]

    expect(classifierTimes([])).toEqual(NONE_ASKED)
    expect(classifierTimes(rationed)).toEqual(NONE_ASKED)
  })
})

describe("turnOutcomes", () => {
  test("gives each labelled turn its candidate and its chip, and a turn the rules made nothing of no candidate", () => {
    const records = [
      candidate("candidate-1", 1_000, { outcome: "judged", classifyMs: 450, verdict: "ask", kind: "owner" }),
      candidate("candidate-3", 3_000, { outcome: "judged", classifyMs: 600, verdict: "ask", kind: "quantity" }),
      candidate("candidate-4", 4_000, { outcome: "judged", classifyMs: 380, verdict: "no" }),
      candidate("candidate-5", 5_000, { outcome: "rationed", classifyMs: null })
    ]
    // In another order than the candidates': a chip is its candidate's by its id.
    const chips: ChipRecord[] = [
      { candidateId: "candidate-5", answerId: null, chip: null, chipMs: null },
      { candidateId: "candidate-4", answerId: null, chip: null, chipMs: null },
      { candidateId: "candidate-3", answerId: "answer-2", chip: "not_confirmed", chipMs: null },
      { candidateId: "candidate-1", answerId: "answer-1", chip: "opened", chipMs: 1_300 }
    ]

    expect(turnOutcomes(LABELS, records, chips)).toEqual([
      {
        turnEndMs: 1_000,
        label: "answerable",
        question: "owner",
        verdict: "ask",
        outcome: "judged",
        classifyMs: 450,
        chip: "opened",
        chipMs: 1_300
      },
      {
        turnEndMs: 2_000,
        label: "answerable",
        question: "status",
        verdict: null,
        outcome: null,
        classifyMs: null,
        chip: null,
        chipMs: null
      },
      {
        turnEndMs: 3_000,
        label: "unanswerable",
        question: "budget",
        verdict: "ask",
        outcome: "judged",
        classifyMs: 600,
        chip: "not_confirmed",
        chipMs: null
      },
      {
        turnEndMs: 4_000,
        label: "not_an_ask",
        question: null,
        verdict: "no",
        outcome: "judged",
        classifyMs: 380,
        chip: null,
        chipMs: null
      },
      {
        turnEndMs: 5_000,
        label: "unfinished",
        question: null,
        verdict: null,
        outcome: "rationed",
        classifyMs: null,
        chip: null,
        chipMs: null
      }
    ])
  })
})
