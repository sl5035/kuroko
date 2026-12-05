import { METHODS, type EventParams, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  answersReducer,
  MOST_QUESTION_CHARACTERS,
  NO_ANSWERS,
  shownAnswers,
  unfinished,
  type AnswerAction,
  type AnswerEvent,
  type AnswerLine,
  type AnswerView
} from "../src/renderer/lib/answerState"

const QUESTION = "What is the status of ENG-101?"
const HEADLINE: AnswerLine = { kind: "headline", text: "ENG-101 is In Review", citations: [1], screenOnly: false, confirmed: false }
const BULLET: AnswerLine = { kind: "bullet", text: "It was In Progress before", citations: [1, 2], screenOnly: false, confirmed: false }
const TIMINGS = { retrievalMs: 12, firstTextMs: 300, firstLineMs: 420, totalMs: 900 }
const LEGS = { exact: "ok", keyword: "ok", vector: "off" } as const
const TICKET = {
  n: 1,
  chunkId: "c1",
  source: "linear",
  title: "ENG-101",
  url: "https://linear.example/issue/ENG-101",
  ts: "2026-11-03T10:00:00.000Z"
}
const MEETING = { n: 2, chunkId: "c2", source: "meeting", title: "Cutover check-in", url: null, ts: "2026-11-04T10:00:00.000Z" }

const asked = (answerId: string, question: string | null = QUESTION): AnswerAction => ({ type: "asked", answerId, question })
const said = (said: AnswerEvent): AnswerAction => ({ type: "said", said })
const state = (answerId: string, to: "retrieving" | "generating"): AnswerAction =>
  said({ event: "answer.state", params: { answerId, state: to } })
const line = (answerId: string, sent: AnswerLine): AnswerAction => said({ event: "answer.line", params: { answerId, line: sent } })
const cited = (answerId: string, citations: EventParams<"answer.citations">["citations"]): AnswerAction =>
  said({ event: "answer.citations", params: { answerId, citations } })
const done = (answerId: string, end: Partial<EventParams<"answer.done">> = {}): AnswerAction =>
  said({ event: "answer.done", params: { answerId, outcome: "cited", timings: TIMINGS, legs: LEGS, ...end } })

/** An answer as the core has it stored. */
function stored(answerId: string, over: Partial<MethodResult<"answer.get">> = {}): AnswerAction {
  const answer: MethodResult<"answer.get"> = {
    answerId,
    askedAt: "2026-11-05T09:00:00.000Z",
    question: QUESTION,
    state: "cited",
    reason: null,
    error: null,
    lines: [HEADLINE, BULLET],
    citations: [
      { n: 1, chunkId: "c1", source: "linear" },
      { n: 2, chunkId: "c2", source: "meeting" }
    ],
    timings: TIMINGS,
    verdict: null,
    ...over
  }
  return { type: "read", answer }
}

const after = (...actions: AnswerAction[]): AnswerView[] => actions.reduce(answersReducer, NO_ANSWERS)
const shown = (...actions: AnswerAction[]): AnswerView[] => shownAnswers(after(...actions))

describe("an answer a window asked for", () => {
  it("is shown from the moment the core took the question, as one whose search runs", () => {
    expect(shown(asked("a1"))).toEqual([
      { answerId: "a1", shown: true, question: QUESTION, state: "retrieving", reason: null, error: null, lines: [], sources: [] }
    ])
  })

  it("takes each line in the order the core sent it, and is what the core says it is doing until it has ended", () => {
    const [answer] = shown(
      asked("a1"),
      state("a1", "retrieving"),
      state("a1", "generating"),
      cited("a1", [TICKET]),
      line("a1", HEADLINE),
      cited("a1", [TICKET, MEETING]),
      line("a1", BULLET)
    )

    expect(answer.state).toBe("generating")
    expect(answer.lines).toEqual([HEADLINE, BULLET])
    expect(unfinished(after(asked("a1"), state("a1", "generating")))).toEqual(["a1"])
  })

  // The address is the shell's to keep: a window is told that there is one, and names the source by its number.
  it("lists each source once by its number, with its title and whether it has an address, and keeps no address", () => {
    const [answer] = shown(asked("a1"), cited("a1", [TICKET]), cited("a1", [TICKET, MEETING]))

    expect(answer.sources).toEqual([
      { n: 1, source: "linear", title: "ENG-101", linked: true },
      { n: 2, source: "meeting", title: "Cutover check-in", linked: false }
    ])
    expect(JSON.stringify(answer)).not.toContain("linear.example")
  })

  it("ends as the core says: with the reason when nothing is recorded, and with what failed when it failed", () => {
    expect(shown(asked("a1"), line("a1", HEADLINE), done("a1"))[0]).toMatchObject({ state: "cited", reason: null, error: null })
    expect(shown(asked("a1"), done("a1", { outcome: "not_recorded", reason: "nothing_found" }))[0]).toMatchObject({
      state: "not_recorded",
      reason: "nothing_found",
      error: null
    })
    expect(shown(asked("a1"), done("a1", { outcome: "failed", error: "not_configured" }))[0]).toMatchObject({
      state: "failed",
      reason: null,
      error: "not_configured"
    })
    expect(unfinished(after(asked("a1"), done("a1")))).toEqual([])
  })

  it("takes nothing more once it has ended: a line or a state that comes after its end was overtaken", () => {
    const [answer] = shown(asked("a1"), line("a1", HEADLINE), done("a1"), line("a1", BULLET), state("a1", "generating"))

    expect(answer.lines).toEqual([HEADLINE])
    expect(answer.state).toBe("cited")
  })

  // The answer to the call that asked and the core's events come to a window on two ways, in no order.
  it("has everything the core said of it before the window was told its id, its end too", () => {
    const [answer] = shown(state("a1", "generating"), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"), asked("a1"))

    expect(answer).toMatchObject({ question: QUESTION, state: "cited", lines: [HEADLINE] })
    expect(answer.sources).toHaveLength(1)
  })
})

describe("an answer the app did not ask for", () => {
  it("is never shown, though the core tells every window of it", () => {
    expect(shown(state("elsewhere", "generating"), line("elsewhere", HEADLINE), done("elsewhere"))).toEqual([])
  })

  it("is held twenty at the most, and takes no place among the ones the app asked for", () => {
    const heard = (count: number): AnswerAction[] => Array.from({ length: count }, (_, index) => done(`elsewhere-${index + 1}`))

    expect(after(asked("a1"), ...heard(20))).toHaveLength(21)
    const held = after(asked("a1"), ...heard(21))

    expect(held).toHaveLength(21)
    expect(held.map(({ answerId }) => answerId)).not.toContain("elsewhere-1")
    expect(shownAnswers(held).map(({ answerId }) => answerId)).toEqual(["a1"])
  })
})

describe("the answers the app asked for", () => {
  it("are held a hundred at the most: the hundred-and-first takes the place of the first", () => {
    const questions = (count: number): AnswerAction[] => Array.from({ length: count }, (_, index) => asked(`a${index + 1}`))

    expect(shown(...questions(100))).toHaveLength(100)
    const held = shown(...questions(101))

    expect(held).toHaveLength(100)
    expect(held[0].answerId).toBe("a2")
    expect(held.at(-1)?.answerId).toBe("a101")
  })
})

describe("the answers of this run, for a window that is made again", () => {
  it("are shown in the order the shell lists them, each once the core has been asked what was asked", () => {
    const listed: AnswerAction = { type: "listed", ids: ["a1", "a2"] }

    expect(shown(listed)).toEqual([])
    expect(unfinished(after(listed))).toEqual(["a1", "a2"])
    expect(shown(listed, stored("a2"), stored("a1")).map(({ answerId }) => answerId)).toEqual(["a1", "a2"])
  })

  it("come before a question asked since, also when the shell's list arrives after that question was asked", () => {
    const held = shown(asked("a3"), { type: "listed", ids: ["a1", "a2", "a3"] }, stored("a1"), stored("a2"))

    expect(held.map(({ answerId }) => answerId)).toEqual(["a1", "a2", "a3"])
  })

  it("are what the core has stored: its lines, how it ended, and its sources by number and kind", () => {
    const [answer] = shown({ type: "listed", ids: ["a1"] }, stored("a1"))

    expect(answer).toEqual({
      answerId: "a1",
      shown: true,
      question: QUESTION,
      state: "cited",
      reason: null,
      error: null,
      lines: [HEADLINE, BULLET],
      sources: [
        { n: 1, source: "linear", title: null, linked: null },
        { n: 2, source: "meeting", title: null, linked: null }
      ]
    })
  })
})

describe("an answer read back from the core", () => {
  // An answer's lines are stored when it ends, so one that still runs is read back with its question and no line.
  it("keeps the lines it heard while the answer still runs, and takes the question", () => {
    const [answer] = shown(
      asked("a1", null),
      state("a1", "generating"),
      line("a1", HEADLINE),
      stored("a1", { state: "running", lines: [] })
    )

    expect(answer).toMatchObject({ question: QUESTION, state: "generating", lines: [HEADLINE] })
  })

  it("is what is stored once the answer has ended, in place of what was heard as it ran, with the titles the core had told", () => {
    const missedTheStart = shown({ type: "listed", ids: ["a1"] }, cited("a1", [TICKET]), line("a1", BULLET), done("a1"), stored("a1"))

    expect(missedTheStart[0].lines).toEqual([HEADLINE, BULLET])
    expect(missedTheStart[0].sources).toEqual([
      { n: 1, source: "linear", title: "ENG-101", linked: true },
      { n: 2, source: "meeting", title: null, linked: null }
    ])
  })

  // A source that was deleted takes the answer's lines with it at the core, and so on screen.
  it("loses the lines and the sources the core no longer has of it", () => {
    const [answer] = shown(asked("a1"), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"), stored("a1", { lines: [], citations: [] }))

    expect(answer).toMatchObject({ state: "cited", lines: [], sources: [] })
  })

  it("stays ended when it is read back as still running: its end could not be stored, or was heard first", () => {
    const [answer] = shown(asked("a1"), line("a1", HEADLINE), done("a1"), stored("a1", { state: "running", lines: [] }))

    expect(answer).toMatchObject({ state: "cited", lines: [HEADLINE] })
  })

  it("ends as the core found it after a restart: failed, because it was interrupted", () => {
    const [answer] = shown(
      asked("a1"),
      line("a1", HEADLINE),
      stored("a1", { state: "failed", error: "interrupted", lines: [], citations: [] })
    )

    expect(answer).toMatchObject({ state: "failed", error: "interrupted", lines: [] })
  })
})

describe("a core that has gone and is started no more", () => {
  it("ends what it was working out as interrupted, and leaves what had ended as it was", () => {
    const held = shown(asked("a1"), done("a1"), asked("a2"), state("a2", "generating"), line("a2", HEADLINE), { type: "coreGone" })

    expect(held[0]).toMatchObject({ state: "cited", error: null })
    expect(held[1]).toMatchObject({ state: "failed", error: "interrupted", lines: [HEADLINE] })
    expect(unfinished(held)).toEqual([])
  })
})

describe("the longest question the box takes", () => {
  it("is the longest the protocol takes", () => {
    const question = METHODS["answer.ask"].params.shape.question

    expect(MOST_QUESTION_CHARACTERS).toBe(2_000)
    expect(question.safeParse("x".repeat(MOST_QUESTION_CHARACTERS)).success).toBe(true)
    expect(question.safeParse("x".repeat(MOST_QUESTION_CHARACTERS + 1)).success).toBe(false)
  })
})
