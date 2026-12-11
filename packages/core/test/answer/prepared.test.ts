import { describe, expect, test } from "vitest"
import type { AnswerEvent, AnswerLine } from "../../src/answer/engine"
import { holdAnswers } from "../../src/answer/prepared"
import { MemoryLogger } from "../../src/testing/index"

const MEETING = "meeting-1"
const OTHER_MEETING = "meeting-2"
const LINE: AnswerLine = {
  n: 1,
  kind: "headline",
  text: "Theo Brandt owns the billing migration",
  cites: [1],
  screenOnly: false,
  general: false,
  meeting: false,
  state: "checking",
  reason: null,
  confirmed: false
}
const NO_TIME = { retrievalMs: 0, firstTextMs: 0, firstLineMs: 0, firstConfirmedMs: null, totalMs: 0 }

/** What the engine tells of a made-up answer, in order: its two stages, its one line, what that line's check came to, and its end. */
function eventsOf(answerId: string): AnswerEvent[] {
  return [
    { type: "state", answerId, state: "retrieving", question: "Who owns the billing migration now?" },
    { type: "state", answerId, state: "generating" },
    { type: "line", answerId, line: LINE },
    { type: "check", answerId, n: 1, state: "not_confirmed", reason: "not_stated" },
    { type: "end", answerId, outcome: "cited", reason: null, timings: NO_TIME, legs: null }
  ]
}

/** Held answers in front of a sink that keeps what it is passed, with a logger of their own. */
function holding() {
  const passed: AnswerEvent[] = []
  const logger = new MemoryLogger()
  return { held: holdAnswers((event) => void passed.push(event), logger), passed, logger }
}

/** An observer of a held answer that keeps what it is told. */
function observer() {
  const observed: AnswerEvent[] = []
  return { observed, observe: (event: AnswerEvent) => void observed.push(event) }
}

describe("holdAnswers", () => {
  test("passes on every event of an answer it does not hold", () => {
    const { held, passed } = holding()
    const { observed, observe } = observer()
    held.hold("answer-held", MEETING, observe)

    for (const event of eventsOf("answer-typed")) held.sink(event)

    expect(passed).toEqual(eventsOf("answer-typed"))
    expect(observed).toEqual([])
    expect(held.kept("answer-typed")).toBeUndefined()
    expect(held.kept("answer-held")).toEqual([])
  })

  test("keeps every event of a held answer in order, tells the observer each as it comes, and passes none on", () => {
    const { held, passed } = holding()
    const { observed, observe } = observer()
    held.hold("answer-1", MEETING, observe)

    const observedAsTold = eventsOf("answer-1").map((event) => {
      held.sink(event)
      return observed.at(-1)
    })

    expect(observedAsTold).toEqual(eventsOf("answer-1"))
    expect(held.kept("answer-1")).toEqual(eventsOf("answer-1"))
    expect(passed).toEqual([])
  })

  test("passes on what it kept when released, in order, then lets every later event through and tells the observer nothing more", () => {
    const { held, passed } = holding()
    const { observed, observe } = observer()
    const events = eventsOf("answer-1")
    held.hold("answer-1", MEETING, observe)
    for (const event of events.slice(0, 3)) held.sink(event)

    const released = held.release("answer-1")
    const passedOnRelease = [...passed]
    for (const event of events.slice(3)) held.sink(event)

    expect(released).toBe(true)
    expect(passedOnRelease).toEqual(events.slice(0, 3))
    expect(passed).toEqual(events)
    expect(observed).toEqual(events.slice(0, 3))
    expect(held.kept("answer-1")).toBeUndefined()
    expect(held.release("answer-1")).toBe(false)
    expect(passed).toEqual(events)
  })

  test("lets go of a meeting's held answers and passes nothing on, and keeps another meeting's held", () => {
    const { held, passed } = holding()
    for (const [answerId, meetingId] of [
      ["answer-1", MEETING],
      ["answer-2", MEETING],
      ["answer-3", OTHER_MEETING]
    ] as const) {
      held.hold(answerId, meetingId, () => {})
      for (const event of eventsOf(answerId)) held.sink(event)
    }

    const before = held.heldIn(MEETING)
    held.drop(MEETING)

    expect(before).toEqual(["answer-1", "answer-2"])
    expect(passed).toEqual([])
    expect(held.heldIn(MEETING)).toEqual([])
    expect([held.kept("answer-1"), held.kept("answer-2")]).toEqual([undefined, undefined])
    expect(held.heldIn(OTHER_MEETING)).toEqual(["answer-3"])
    expect(held.kept("answer-3")).toEqual(eventsOf("answer-3"))
  })

  test("keeps the event when the observer throws, and logs the failure with the answer's id", () => {
    const { held, passed, logger } = holding()
    held.hold("answer-1", MEETING, () => {
      throw new TypeError("made-up fault")
    })

    for (const event of eventsOf("answer-1").slice(0, 2)) held.sink(event)

    const failed = {
      level: "error",
      scope: "answer",
      event: "prepared_observer_failed",
      fields: { answerId: "answer-1", error: "TypeError", code: undefined }
    }
    expect(held.kept("answer-1")).toEqual(eventsOf("answer-1").slice(0, 2))
    expect(passed).toEqual([])
    expect(logger.records).toEqual([failed, failed])
  })

  test("gives what it kept of a held answer, in order, and lets one go on its own", () => {
    const { held, passed } = holding()
    held.hold("answer-1", MEETING, () => {})
    held.hold("answer-2", MEETING, () => {})
    for (const event of [...eventsOf("answer-1"), ...eventsOf("answer-2")]) held.sink(event)

    const kept = held.kept("answer-1")
    held.forget("answer-1")

    expect(held.kept("answer-nobody-held")).toBeUndefined()
    expect(kept).toEqual(eventsOf("answer-1"))
    expect(held.kept("answer-1")).toBeUndefined()
    expect(passed).toEqual([])
    expect(held.heldIn(MEETING)).toEqual(["answer-2"])
    expect(held.kept("answer-2")).toEqual(eventsOf("answer-2"))
  })
})
