import { METHODS, WINDOW_EVENTS, type EventParams, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  answersReducer,
  askedFor,
  isAnswerEvent,
  MOST_QUESTION_CHARACTERS,
  namesSources,
  NO_ANSWERS,
  openedFacts,
  shownAnswers,
  openingCheck,
  sourceRows,
  standingSources,
  trailRows,
  unsettled,
  type AnswerAction,
  type AnswerEvent,
  type AnswerLine,
  type AnswerSource,
  type AnswerView
} from "../src/renderer/lib/answerState"
import { chipAnswer, openedChip } from "../src/renderer/lib/suggestions"
import type { CoreEvent } from "../src/shared/ipc"
import type { CoreState } from "../src/shared/types"

const QUESTION = "What is the status of ENG-101?"
const HEADLINE: AnswerLine = {
  n: 1,
  kind: "headline",
  text: "ENG-101 is In Review",
  citations: [1],
  screenOnly: false,
  general: false,
  meeting: false,
  state: "checking",
  reason: null,
  confirmed: false
}
const BULLET: AnswerLine = {
  n: 2,
  kind: "bullet",
  text: "It was In Progress before",
  citations: [1, 2],
  screenOnly: false,
  general: false,
  meeting: false,
  state: "checking",
  reason: null,
  confirmed: false
}
/** A line as an answer holds it once the answer has ended with no word of that line's check: no check of it counts. */
const unchecked = (told: AnswerLine): AnswerLine => ({ ...told, state: "not_confirmed", reason: "unavailable" })
const TIMINGS = { retrievalMs: 12, firstTextMs: 300, firstLineMs: 420, firstConfirmedMs: null, totalMs: 900 }
const LEGS = { exact: "ok", keyword: "ok", vector: "off" } as const
const TICKET = {
  n: 1,
  chunkId: "c1",
  source: "linear",
  title: "ENG-101",
  url: "https://linear.example/issue/ENG-101",
  ts: "2026-11-03T10:00:00.000Z",
  visibility: "public" as const
}
const MEETING = {
  n: 2,
  chunkId: "c2",
  source: "meeting",
  title: "Cutover check-in",
  url: null,
  ts: "2026-11-04T10:00:00.000Z",
  visibility: "private" as const
}
/** The two sources as a window keeps them once the core has told of them: with no address. */
const TICKET_KEPT = { n: 1, chunkId: "c1", source: "linear", title: "ENG-101", ts: TICKET.ts, linked: true, visibility: "public" }
const MEETING_KEPT = {
  n: 2,
  chunkId: "c2",
  source: "meeting",
  title: "Cutover check-in",
  ts: MEETING.ts,
  linked: false,
  visibility: "private"
}
/** The same two as the core's store names them: the piece and its kind alone. */
const TICKET_STORED = { n: 1, chunkId: "c1", source: "linear", title: null, ts: null, linked: null, visibility: null }
const MEETING_STORED = { n: 2, chunkId: "c2", source: "meeting", title: null, ts: null, linked: null, visibility: null }
/** Two steps of a deeper search: a search by the words it went by, and a read around an excerpt by the excerpt's title. */
const SEARCHED: AnswerView["trail"][number] = { round: 1, tool: "search", say: "billing migration owner", found: 2 }
const READ: AnswerView["trail"][number] = { round: 2, tool: "read", say: "ENG-101", found: 3 }

const asked = (answerId: string, question: string | null = QUESTION, aboutScreen = false, heard = false): AnswerAction => ({
  type: "asked",
  answerId,
  question,
  aboutScreen,
  heard
})
/** The core was left to take the question from a meeting: the window that asked has no words for it. */
const askedForWhatWasHeard = (answerId: string): AnswerAction => asked(answerId, null, false, true)
const said = (said: AnswerEvent): AnswerAction => ({ type: "said", said })
const state = (answerId: string, to: "retrieving" | "generating" | "following_up" | "checking"): AnswerAction =>
  said({ event: "answer.state", params: { answerId, state: to } })
const step = (answerId: string, taken: AnswerView["trail"][number]): AnswerAction =>
  said({ event: "answer.step", params: { answerId, step: taken } })
/** The first thing the core says of an answer: that its search runs, and the question it is for. */
const began = (answerId: string, question: string): AnswerAction =>
  said({ event: "answer.state", params: { answerId, state: "retrieving", question } })
const line = (answerId: string, sent: AnswerLine): AnswerAction => said({ event: "answer.line", params: { answerId, line: sent } })
const check = (answerId: string, n: number, came: Pick<EventParams<"answer.check">, "state" | "reason">): AnswerAction =>
  said({ event: "answer.check", params: { answerId, n, ...came } })
const cited = (answerId: string, citations: EventParams<"answer.citations">["citations"]): AnswerAction =>
  said({ event: "answer.citations", params: { answerId, citations } })
const done = (answerId: string, end: Partial<EventParams<"answer.done">> = {}): AnswerAction =>
  said({ event: "answer.done", params: { answerId, outcome: "cited", timings: TIMINGS, legs: LEGS, ...end } })
const coreIs = (to: CoreState): AnswerAction => ({ type: "coreIs", state: to })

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
    trail: [],
    ...over
  }
  return { type: "read", answer }
}

/** An answer as the core has it stored while it still works it out: its lines are stored when it ends. */
const storedRunning = (answerId: string): AnswerAction => stored(answerId, { state: "running", lines: [], citations: [], timings: null })
/** An answer as the next core has it stored: it found it unfinished, and ended it with nothing of what it had said. */
const storedInterrupted = (answerId: string): AnswerAction =>
  stored(answerId, { state: "failed", error: "interrupted", lines: [], citations: [], timings: null })

const after = (...actions: AnswerAction[]): AnswerView[] => actions.reduce(answersReducer, NO_ANSWERS)
const shown = (...actions: AnswerAction[]): AnswerView[] => shownAnswers(after(...actions))

describe("an answer a window asked for", () => {
  it("is shown from the moment the core took the question, as one whose search runs", () => {
    expect(shown(asked("a1"))).toEqual([
      {
        answerId: "a1",
        shown: true,
        question: QUESTION,
        aboutScreen: false,
        heard: false,
        state: "retrieving",
        reason: null,
        error: null,
        lines: [],
        sources: [],
        trail: [],
        legs: null,
        verdict: null,
        stored: false,
        gone: false
      }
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
    expect(unsettled(after(asked("a1"), state("a1", "generating")))).toEqual(["a1"])
  })

  // The address is the shell's to keep: a window is told that there is one, and names the source by its number.
  it("lists each source once by its number, with its title, its day and whether it has an address, and keeps no address", () => {
    const [answer] = shown(asked("a1"), cited("a1", [TICKET]), cited("a1", [TICKET, MEETING]))

    expect(answer.sources).toEqual([TICKET_KEPT, MEETING_KEPT])
    expect(JSON.stringify(answer)).not.toContain("linear.example")
  })

  // A private channel's excerpt and a direct message's are marked in the panel: the core says of each source which it is.
  it("keeps who can see each source where it was said, as the core told it", () => {
    const direct = { n: 3, chunkId: "c3", source: "slack", title: "Maya Okafor", url: null, ts: MEETING.ts, visibility: "dm" as const }
    const [answer] = shown(asked("a1"), cited("a1", [TICKET, MEETING, direct]))

    expect(answer.sources.map(({ n, visibility }) => ({ n, visibility }))).toEqual([
      { n: 1, visibility: "public" },
      { n: 2, visibility: "private" },
      { n: 3, visibility: "dm" }
    ])
  })

  // The core tells of a source before the line that cites it. A window that is made between the two hears the line alone.
  it("takes a line before the sources it cites are told, and has them once the core tells every source cited so far", () => {
    const early = shown(asked("a1"), line("a1", HEADLINE))[0]

    expect(early).toMatchObject({ lines: [HEADLINE], sources: [] })
    const [later] = shown(asked("a1"), line("a1", HEADLINE), cited("a1", [TICKET, MEETING]), line("a1", BULLET))
    expect(later.lines).toEqual([HEADLINE, BULLET])
    expect(later.sources).toEqual([TICKET_KEPT, MEETING_KEPT])
  })

  // A line is the model's own, so the search is over by then, whether or not the window heard the core say so.
  it("is writing once a line has come, also when the window missed being told that the search was over", () => {
    expect(shown(asked("a1"), state("a1", "retrieving"), line("a1", HEADLINE))[0].state).toBe("generating")
  })

  // The reply is over by then, and the core waits for what the checks of its lines come to: the answer still runs.
  it("is checking once the core says that it waits for its lines' checks, and ends when the core says how", () => {
    const checking = [asked("a1"), state("a1", "generating"), line("a1", HEADLINE), state("a1", "checking")]

    expect(shown(...checking)[0]).toMatchObject({ state: "checking", lines: [HEADLINE], stored: false })
    expect(unsettled(after(...checking))).toEqual(["a1"])
    expect(shown(...checking, done("a1"))[0]).toMatchObject({ state: "cited", lines: [unchecked(HEADLINE)] })
  })

  // A line can wait for a check of its own, and then comes while the answer waits for its checks.
  it("takes a line that comes while it is checking, and stays checking", () => {
    const [answer] = shown(asked("a1"), state("a1", "generating"), line("a1", HEADLINE), state("a1", "checking"), line("a1", BULLET))

    expect(answer).toMatchObject({ state: "checking", lines: [HEADLINE, BULLET] })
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
  })

  it("ends without a line when the search gave nothing to answer from, and keeps how each leg of that search ended", () => {
    const [answer] = shown(asked("a1"), state("a1", "retrieving"), done("a1", { outcome: "not_recorded", reason: "nothing_found" }))

    expect(answer).toMatchObject({ state: "not_recorded", reason: "nothing_found", lines: [], sources: [], legs: LEGS })
  })

  it("keeps the lines it had when the model's provider fails under it, until the core has been asked what it stored", () => {
    const [answer] = shown(
      asked("a1"),
      state("a1", "generating"),
      cited("a1", [TICKET]),
      line("a1", HEADLINE),
      done("a1", { outcome: "failed", error: "provider_error" })
    )

    expect(answer).toMatchObject({ state: "failed", error: "provider_error", reason: null, lines: [unchecked(HEADLINE)], stored: false })
    expect(unsettled(after(asked("a1"), done("a1", { outcome: "failed", error: "provider_error" })))).toEqual(["a1"])
  })

  it("ends as cancelled when it is stopped, before its search has ended or with the lines it had", () => {
    const early = shown(asked("a1"), state("a1", "retrieving"), done("a1", { outcome: "cancelled", legs: null }))[0]
    const late = shown(asked("a1"), state("a1", "generating"), line("a1", HEADLINE), done("a1", { outcome: "cancelled" }))[0]

    expect(early).toMatchObject({ state: "cancelled", reason: null, error: null, lines: [], legs: null })
    expect(late).toMatchObject({ state: "cancelled", lines: [unchecked(HEADLINE)], legs: LEGS })
  })

  it("takes nothing more once it has ended: a line or a state that comes after its end was overtaken", () => {
    const [answer] = shown(asked("a1"), line("a1", HEADLINE), done("a1"), line("a1", BULLET), state("a1", "generating"))

    expect(answer.lines).toEqual([unchecked(HEADLINE)])
    expect(answer.state).toBe("cited")
  })

  // The answer to the call that asked and the core's events come to a window on two ways, in no order.
  it("has everything the core said of it before the window was told its id, its end too", () => {
    const [answer] = shown(state("a1", "generating"), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"), asked("a1"))

    expect(answer).toMatchObject({ question: QUESTION, state: "cited", lines: [unchecked(HEADLINE)] })
    expect(answer.sources).toHaveLength(1)
  })

  it("is known as one about the screen when it was asked with a picture of it, whichever was heard of first", () => {
    expect(shown(asked("a1", QUESTION, true))[0].aboutScreen).toBe(true)
    expect(shown(state("a1", "generating"), asked("a1", QUESTION, true))[0].aboutScreen).toBe(true)
    expect(shown(asked("a1"))[0].aboutScreen).toBe(false)
  })
})

describe("what the core says of an answer as it works one out", () => {
  // A window follows an answer by these alone: one the protocol gains for an answer fails here until a window takes it up.
  it("is every event the protocol has for an answer that a window may hear, the word of a settled check among them, and no other", () => {
    const ofAnAnswer = WINDOW_EVENTS.filter((name) => name.startsWith("answer."))

    expect(ofAnAnswer).toEqual(["answer.state", "answer.step", "answer.line", "answer.check", "answer.citations", "answer.done"])
    for (const event of WINDOW_EVENTS) expect(isAnswerEvent({ event } as CoreEvent)).toBe(ofAnAnswer.includes(event))
  })
})

describe("a deeper search an answer follows up with", () => {
  // The core follows up only on an answer that has shown no line.
  const followingUp = [asked("a1"), state("a1", "retrieving"), state("a1", "generating"), state("a1", "following_up")]

  it("leaves the answer running, and takes each step as it is told, in the order told", () => {
    const [answer] = shown(...followingUp, step("a1", SEARCHED), step("a1", READ))

    expect(answer).toMatchObject({ state: "following_up", trail: [SEARCHED, READ], lines: [], stored: false })
    expect(unsettled(after(...followingUp))).toEqual(["a1"])
  })

  // A deeper search tells `generating` again as it asks its model for the answer, and the answer's first line comes after it.
  it("is writing once the core says so, with the steps it took, and stays writing as a line comes", () => {
    const writing = [...followingUp, step("a1", SEARCHED), state("a1", "generating")]

    expect(shown(...writing)[0]).toMatchObject({ state: "generating", trail: [SEARCHED] })
    expect(shown(...writing, line("a1", HEADLINE))[0]).toMatchObject({ state: "generating", trail: [SEARCHED], lines: [HEADLINE] })
  })

  it("is writing once a line has come, also when the window missed being told that the deeper search was over", () => {
    expect(shown(...followingUp, step("a1", SEARCHED), line("a1", HEADLINE))[0]).toMatchObject({ state: "generating", lines: [HEADLINE] })
  })

  it("ends with the steps it took, and takes no step after its end: one that comes then was overtaken", () => {
    const ended = after(...followingUp, step("a1", SEARCHED), done("a1", { outcome: "not_recorded", reason: "limit_reached" }))

    expect(shownAnswers(ended)[0]).toMatchObject({ state: "not_recorded", reason: "limit_reached", trail: [SEARCHED] })
    expect(answersReducer(ended, step("a1", READ))).toEqual(ended)
  })

  // A window made in the middle of a deeper search heard none of the steps before it: the core stores them all.
  it("is the steps the core stored once the answer has ended, in place of the ones heard, and none where it stored none", () => {
    const heard = [...followingUp, step("a1", READ), done("a1")]

    expect(shown(...heard, stored("a1", { trail: [SEARCHED, READ] }))[0]).toMatchObject({ trail: [SEARCHED, READ], stored: true })
    expect(shown(...heard, stored("a1", { lines: [], trail: [] }))[0]).toMatchObject({ trail: [], stored: true })
  })

  // The core stores an answer's steps as it ends, so one that still runs is read back with none.
  it("keeps the steps it heard while the answer still runs, when the answer is read back as running", () => {
    const [answer] = shown(...followingUp, step("a1", SEARCHED), storedRunning("a1"))

    expect(answer).toMatchObject({ state: "following_up", trail: [SEARCHED], stored: false })
  })

  it("holds no step for an answer that did not follow up, as it runs or once it is read back", () => {
    expect(shown(asked("a1"), line("a1", HEADLINE))[0].trail).toEqual([])
    expect(shown(asked("a1"), line("a1", HEADLINE), done("a1"), stored("a1"))[0].trail).toEqual([])
  })
})

describe("what the check of a line came to", () => {
  const SUPPORTED = { state: "confirmed", reason: "supported" } as const
  const NOT_STATED = { state: "not_confirmed", reason: "not_stated" } as const
  const CONTRADICTED = { state: "withdrawn", reason: "contradicted" } as const
  const WENT_ALONG = { state: "withdrawn", reason: "other_withdrawn" } as const
  /** What a withdrawn line leaves: its number and its kind, and nothing of what it said. */
  const withdrawn = (told: AnswerLine, reason: "contradicted" | "other_withdrawn"): AnswerLine => ({
    ...told,
    text: "",
    citations: [],
    screenOnly: false,
    general: false,
    meeting: false,
    state: "withdrawn",
    reason,
    confirmed: false
  })
  const both = [asked("a1"), state("a1", "generating"), cited("a1", [TICKET, MEETING]), line("a1", HEADLINE), line("a1", BULLET)]

  it("is taken by the line's number, as the line's state and reason, and leaves every other line as it was", () => {
    const [answer] = shown(...both, check("a1", 2, SUPPORTED))

    expect(answer.lines).toEqual([HEADLINE, { ...BULLET, state: "confirmed", reason: "supported", confirmed: true }])
    expect(shown(...both, check("a1", 1, NOT_STATED))[0].lines).toEqual([
      { ...HEADLINE, state: "not_confirmed", reason: "not_stated", confirmed: false },
      BULLET
    ])
  })

  // The core says what an answer is doing: a check that settles while the reply still comes leaves it writing.
  it("leaves where the answer stands to the core: writing while the reply comes, checking once the core says so", () => {
    expect(shown(...both, check("a1", 1, SUPPORTED))[0].state).toBe("generating")
    expect(shown(...both, state("a1", "checking"), check("a1", 1, SUPPORTED))[0].state).toBe("checking")
    expect(unsettled(after(...both, state("a1", "checking"), check("a1", 1, SUPPORTED), check("a1", 2, SUPPORTED)))).toEqual(["a1"])
  })

  it("takes a withdrawn line's text, what it cited and its screen mark away, and keeps its number and its kind in its place", () => {
    const ofTheScreen: AnswerLine = {
      ...BULLET,
      citations: [],
      screenOnly: true,
      general: false,
      meeting: false,
      state: "not_confirmed",
      reason: "unavailable"
    }

    expect(shown(...both, check("a1", 2, CONTRADICTED))[0].lines).toEqual([
      HEADLINE,
      {
        n: 2,
        kind: "bullet",
        text: "",
        citations: [],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "withdrawn",
        reason: "contradicted",
        confirmed: false
      }
    ])
    // A line that had been confirmed goes with its headline all the same, and is confirmed no more.
    const headlineGone = shown(...both, check("a1", 2, SUPPORTED), check("a1", 1, CONTRADICTED), check("a1", 2, WENT_ALONG))[0]
    expect(headlineGone.lines).toEqual([withdrawn(HEADLINE, "contradicted"), withdrawn(BULLET, "other_withdrawn")])
    expect(shown(asked("a1"), line("a1", HEADLINE), line("a1", ofTheScreen), check("a1", 2, WENT_ALONG))[0].lines[1]).toEqual(
      withdrawn(BULLET, "other_withdrawn")
    )
  })

  it("is dropped for a line this window was never told: one made since holds no such line", () => {
    const held = after(asked("a1"), state("a1", "generating"), line("a1", BULLET))

    const told = answersReducer(held, check("a1", 1, CONTRADICTED))

    expect(told[0].lines).toEqual([BULLET])
    expect(told).toEqual(held)
  })

  it("is taken no more once the answer has ended: what comes after was overtaken", () => {
    const ended = after(...both, check("a1", 1, SUPPORTED), check("a1", 2, NOT_STATED), done("a1"))

    expect(answersReducer(ended, check("a1", 1, CONTRADICTED))).toEqual(ended)
  })

  // The core tells what became of every check before it tells the end. A window that missed one shows no line as
  // still being checked under an answer that has ended: nothing would ever take the word back.
  it("is that no check counts, for a line still being checked when the answer ends or its core goes, and for no other line", () => {
    const settled = { ...HEADLINE, state: "confirmed", reason: "supported", confirmed: true }

    expect(shown(...both, check("a1", 1, SUPPORTED), done("a1"))[0].lines).toEqual([settled, unchecked(BULLET)])
    expect(shown(...both, check("a1", 1, SUPPORTED), done("a1", { outcome: "cancelled" }))[0].lines).toEqual([settled, unchecked(BULLET)])
    expect(shown(...both, state("a1", "checking"), check("a1", 1, SUPPORTED), coreIs("restarting"))[0]).toMatchObject({
      state: "failed",
      error: "interrupted",
      lines: [settled, unchecked(BULLET)]
    })
    expect(shown(...both, check("a1", 2, CONTRADICTED), done("a1"))[0].lines).toEqual([
      unchecked(HEADLINE),
      withdrawn(BULLET, "contradicted")
    ])
  })

  it("leaves the sources an answer shows as the window was told them, the very list, while no line is withdrawn", () => {
    const [answer] = shown(...both, check("a1", 1, SUPPORTED), check("a1", 2, NOT_STATED))
    const [underWay] = shown(asked("a1"), state("a1", "generating"), cited("a1", [TICKET, MEETING]), line("a1", HEADLINE))

    expect(standingSources(answer)).toBe(answer.sources)
    expect(standingSources(answer)).toEqual([TICKET_KEPT, MEETING_KEPT])
    // The core tells a source before the line that cites it: one that no line cites yet is shown all the same.
    expect(standingSources(underWay)).toBe(underWay.sources)
    expect(standingSources(underWay)).toEqual([TICKET_KEPT, MEETING_KEPT])
  })

  // The core tells an answer's sources once, and what only a withdrawn line rested on is no source of what is left.
  it("takes what only a withdrawn line cited out of the sources an answer shows, and a line that comes later brings it back", () => {
    expect(standingSources(shown(...both, check("a1", 2, CONTRADICTED))[0])).toEqual([TICKET_KEPT])
    const headlineGone = shown(...both, check("a1", 1, CONTRADICTED), check("a1", 2, WENT_ALONG))[0]
    expect(standingSources(headlineGone)).toEqual([])
    // What the window was told is kept, since the core does not tell a source twice.
    expect(headlineGone.sources).toEqual([TICKET_KEPT, MEETING_KEPT])
    const third: AnswerLine = { ...BULLET, n: 3, citations: [2] }
    expect(standingSources(shown(...both, check("a1", 2, CONTRADICTED), line("a1", third))[0])).toEqual([TICKET_KEPT, MEETING_KEPT])
  })

  it("shows of an answer read back with a withdrawn line the sources the core stored, which are the standing lines' already", () => {
    const lines = [{ ...HEADLINE, state: "confirmed", reason: "supported", confirmed: true } as const, withdrawn(BULLET, "contradicted")]
    const [answer] = shown(asked("a1"), stored("a1", { lines, citations: [{ n: 1, chunkId: "c1", source: "linear" }] }))

    expect(answer.lines).toEqual(lines)
    expect(standingSources(answer)).toEqual([TICKET_STORED])
  })
})

describe("the rows of a long list of sources", () => {
  const listOf = (count: number): AnswerSource[] =>
    Array.from({ length: count }, (_, index) => ({ ...TICKET_KEPT, n: index + 1, source: "linear", visibility: "public" }))
  const numbers = (sources: AnswerSource[]): number[] => sources.map(({ n }) => n)

  it("are all shown up to six", () => {
    expect(numbers(sourceRows(listOf(6), null, false))).toEqual([1, 2, 3, 4, 5, 6])
  })

  it("are the first five of more, and all of them once they were asked for", () => {
    expect(numbers(sourceRows(listOf(7), null, false))).toEqual([1, 2, 3, 4, 5])
    expect(numbers(sourceRows(listOf(7), null, true))).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it("hold the one a line's number opened, wherever it stands", () => {
    expect(numbers(sourceRows(listOf(9), 8, false))).toEqual([1, 2, 3, 4, 5, 8])
  })
})

describe("the steps of a search that have a row", () => {
  const steps = (count: number): AnswerView["trail"] =>
    Array.from({ length: count }, (_, i) => ({ round: 1, tool: "search", say: `words ${i + 1}`, found: 1 }))
  const said = (trail: AnswerView["trail"]) => trail.map(({ say }) => say)

  it("are all of up to three, whether the answer has begun or not", () => {
    expect(trailRows(steps(3), { begun: false, all: false })).toHaveLength(3)
    expect(trailRows(steps(3), { begun: true, all: false })).toHaveLength(3)
  })

  it("are the newest three of more until the answer begins, then none, and all of them once they are asked for", () => {
    expect(said(trailRows(steps(5), { begun: false, all: false }))).toEqual(["words 3", "words 4", "words 5"])
    expect(trailRows(steps(5), { begun: true, all: false })).toEqual([])
    expect(trailRows(steps(5), { begun: true, all: true })).toHaveLength(5)
  })
})

describe("the one check that is told of an opening of several sentences", () => {
  const sentence = (n: number, state: AnswerLine["state"], reason: AnswerLine["reason"]): AnswerLine => {
    return { ...HEADLINE, n, state, reason, confirmed: state === "confirmed" }
  }
  const CONFIRMED = sentence(1, "confirmed", "supported")
  const CHECKING = sentence(2, "checking", null)
  const OPEN = sentence(3, "not_confirmed", "not_stated")

  it("is confirmed only once every sentence is", () => {
    expect(openingCheck([CONFIRMED, CONFIRMED])).toBe(CONFIRMED)
    expect(openingCheck([CONFIRMED, CHECKING])).toBe(CHECKING)
  })

  it("is that of a sentence that is not confirmed as soon as there is one, whatever the others come to", () => {
    expect(openingCheck([CONFIRMED, CHECKING, OPEN])).toBe(OPEN)
  })

  it("is none of an opening with no sentence left", () => {
    expect(openingCheck([])).toBeUndefined()
  })
})

describe("an answer to what was heard in a meeting, whose question the core took", () => {
  const HEARD = "who owns the billing migration now"

  it("is not shown until the core has said which question it took, and then shows that question as heard", () => {
    expect(shown(askedForWhatWasHeard("a1"))).toEqual([])

    expect(shown(askedForWhatWasHeard("a1"), began("a1", HEARD))).toMatchObject([
      { answerId: "a1", question: HEARD, heard: true, state: "retrieving" }
    ])
  })

  // The core's first event can reach a window before the answer to the call that asked.
  it("shows the question the core took when the core said it before the window was told the answer's id", () => {
    expect(shown(began("a1", HEARD), askedForWhatWasHeard("a1"))).toMatchObject([{ question: HEARD, heard: true }])
    expect(shown(began("a1", HEARD), line("a1", HEADLINE), done("a1"), askedForWhatWasHeard("a1"))).toMatchObject([
      { question: HEARD, heard: true, state: "cited", lines: [unchecked(HEADLINE)] }
    ])
  })

  it("keeps its question and that it was heard through everything the core says of it afterwards, and once it is read back", () => {
    const run = [askedForWhatWasHeard("a1"), began("a1", HEARD), state("a1", "generating"), line("a1", HEADLINE), done("a1")]

    expect(shown(...run)).toMatchObject([{ question: HEARD, heard: true, state: "cited", lines: [unchecked(HEADLINE)] }])
    expect(shown(...run, stored("a1", { question: HEARD }))).toMatchObject([{ question: HEARD, heard: true, stored: true }])
  })

  // A window that missed the core's first event has the question from what the core stored, as for a question the shell put.
  it("takes its question from what the core has stored, where the window was not told it as the answer began", () => {
    expect(shown(askedForWhatWasHeard("a1"), stored("a1", { question: HEARD }))).toMatchObject([{ question: HEARD, heard: true }])
  })

  it("is not marked as heard when its question was typed, whatever the core says of it", () => {
    expect(shown(asked("a1"), began("a1", QUESTION))).toMatchObject([{ question: QUESTION, heard: false }])
    expect(shown(began("a1", QUESTION), asked("a1"))).toMatchObject([{ question: QUESTION, heard: false }])
  })

  it("is marked as heard again when its question is put once more in words, as asking again does", () => {
    expect(shown(asked("a2", HEARD, false, true))).toMatchObject([{ question: HEARD, heard: true }])
  })

  it("takes no question from a state that comes after its end, which was overtaken", () => {
    const ended = [askedForWhatWasHeard("a1"), began("a1", HEARD), done("a1"), stored("a1", { question: HEARD })]

    expect(shown(...ended, began("a1", "another question"))).toMatchObject([{ question: HEARD, state: "cited" }])
  })

  it("leaves nothing of what was heard once the meeting it was asked in is erased: not the question, nor that it was heard", () => {
    const erased: AnswerAction = { type: "gone", answerId: "a1" }

    expect(shown(askedForWhatWasHeard("a1"), began("a1", HEARD), line("a1", HEADLINE), erased)).toMatchObject([
      { answerId: "a1", question: null, heard: false, lines: [], gone: true }
    ])
  })

  it("is held with its question for an answer the app did not ask for, and never shown", () => {
    expect(shown(began("b1", HEARD))).toEqual([])
    expect(after(began("b1", HEARD))).toMatchObject([{ answerId: "b1", shown: false, question: HEARD, heard: false }])
  })
})

describe("the answer of a chip the user opened", () => {
  const HEARD = "Who owns the billing migration now?"
  const CHIP = { answerId: "a1", meetingId: "m1", heard: HEARD }
  /** What the core tells of a chip's answer inside the call that opens the chip, before its reply: all it told so far. */
  const TOLD = [
    began("a1", HEARD),
    cited("a1", [TICKET]),
    line("a1", HEADLINE),
    check("a1", 1, { state: "confirmed", reason: "supported" }),
    done("a1")
  ]

  it("is held as asked, heard, under the line heard, with the lines and the sources the core told of it first", () => {
    expect(shown(...TOLD)).toEqual([])

    expect(shown(...TOLD, chipAnswer(CHIP))).toEqual([
      {
        answerId: "a1",
        shown: true,
        question: HEARD,
        aboutScreen: false,
        heard: true,
        state: "cited",
        reason: null,
        error: null,
        lines: [{ ...HEADLINE, state: "confirmed", reason: "supported", confirmed: true }],
        sources: [TICKET_KEPT],
        trail: [],
        legs: LEGS,
        verdict: null,
        stored: false,
        gone: false
      }
    ])
  })

  it("is the user's own, as a press of Answer is: about no screen, heard, its question the line the chip showed", () => {
    expect(chipAnswer(CHIP)).toStrictEqual({ type: "asked", answerId: "a1", question: HEARD, aboutScreen: false, heard: true })
  })

  // The core tells nothing of a chip it did not open: an answer held for it would wait under the line for good.
  it("is held only once the core opened it: an open the core refused holds nothing", () => {
    expect(openedChip({ ok: true, result: {} }, CHIP)).toStrictEqual(chipAnswer(CHIP))
    expect(openedChip({ ok: false, error: { code: "not_found" } }, CHIP)).toBeNull()
    expect(openedChip({ ok: false, error: { code: "unavailable" } }, CHIP)).toBeNull()
  })

  it("takes what the core tells of it after the reply, as any answer's", () => {
    const [answer] = shown(began("a1", HEARD), chipAnswer(CHIP), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"))

    expect(answer).toMatchObject({ question: HEARD, heard: true, state: "cited", lines: [unchecked(HEADLINE)], sources: [TICKET_KEPT] })
  })
})

describe("an answer the app did not ask for", () => {
  it("is never shown, though the core tells every window of it", () => {
    expect(shown(state("elsewhere", "generating"), line("elsewhere", HEADLINE), done("elsewhere"))).toEqual([])
    expect(unsettled(after(state("elsewhere", "generating")))).toEqual([])
  })

  it("is held twenty at the most, and takes no place among the ones the app asked for", () => {
    const heard = (count: number): AnswerAction[] => Array.from({ length: count }, (_, index) => done(`elsewhere-${index + 1}`))

    expect(after(asked("a1"), ...heard(20))).toHaveLength(21)
    const held = after(asked("a1"), ...heard(21))

    expect(held).toHaveLength(21)
    expect(held.map(({ answerId }) => answerId)).not.toContain("elsewhere-1")
    expect(shownAnswers(held).map(({ answerId }) => answerId)).toEqual(["a1"])
  })

  it("does not come to be held for a verdict or for what a source is: those are said of answers a window shows", () => {
    const held = after(asked("a1"))

    expect(answersReducer(held, { type: "judged", answerId: "unknown", verdict: "right" })).toEqual(held)
    const facts = { title: "ENG-101", ts: TICKET.ts, linked: true, visibility: "public" } as const
    expect(answersReducer(held, { type: "described", answerId: "unknown", chunkId: "c1", facts })).toEqual(held)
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
    expect(unsettled(after(listed))).toEqual(["a1", "a2"])
    expect(shown(listed, stored("a2"), stored("a1")).map(({ answerId }) => answerId)).toEqual(["a1", "a2"])
    expect(unsettled(after(listed, stored("a2"), stored("a1")))).toEqual([])
  })

  it("come before a question asked since, also when the shell's list arrives after that question was asked", () => {
    const held = shown(asked("a3"), { type: "listed", ids: ["a1", "a2", "a3"] }, stored("a1"), stored("a2"))

    expect(held.map(({ answerId }) => answerId)).toEqual(["a1", "a2", "a3"])
  })

  // Only an answer's end says how its search went, and nothing stores that: of an answer read back it is not known.
  it("are what the core has stored: its lines, how it ended, its sources by number and kind, and what the user made of it", () => {
    const [answer] = shown({ type: "listed", ids: ["a1"] }, stored("a1", { verdict: "wrong" }))

    expect(answer).toEqual({
      answerId: "a1",
      shown: true,
      question: QUESTION,
      aboutScreen: false,
      heard: false,
      state: "cited",
      reason: null,
      error: null,
      lines: [HEADLINE, BULLET],
      sources: [TICKET_STORED, MEETING_STORED],
      trail: [],
      legs: null,
      verdict: "wrong",
      stored: true,
      gone: false
    })
  })

  // The core stores an answer's lines when it ends, and tells every source cited so far with each new one.
  it("take what the core says next of one that still runs, and what the core has stored of it once it has ended", () => {
    const rebuilt: AnswerAction[] = [{ type: "listed", ids: ["a1"] }, storedRunning("a1")]
    const running = shown(...rebuilt, cited("a1", [TICKET, MEETING]), line("a1", BULLET))[0]

    expect(shown(...rebuilt)[0]).toMatchObject({ question: QUESTION, state: "retrieving", lines: [], stored: false })
    expect(running).toMatchObject({ state: "generating", lines: [BULLET], sources: [TICKET_KEPT, MEETING_KEPT] })
    const ended = after(...rebuilt, cited("a1", [TICKET, MEETING]), line("a1", BULLET), done("a1"))
    expect(unsettled(ended)).toEqual(["a1"])
    const [read] = shownAnswers(answersReducer(ended, stored("a1")))
    expect(read).toMatchObject({
      state: "cited",
      lines: [HEADLINE, BULLET],
      sources: [TICKET_KEPT, MEETING_KEPT],
      legs: LEGS,
      stored: true
    })
  })
})

describe("an answer read back from the core", () => {
  // An answer's lines are stored when it ends, so one that still runs is read back with its question and no line.
  it("keeps the lines it heard while the answer still runs, and takes the question", () => {
    const [answer] = shown(asked("a1", null), state("a1", "generating"), line("a1", HEADLINE), storedRunning("a1"))

    expect(answer).toMatchObject({ question: QUESTION, state: "generating", lines: [HEADLINE], stored: false })
  })

  it("is what is stored once the answer has ended, in place of what was heard as it ran, with what the core had told of a source", () => {
    const missedTheStart = shown({ type: "listed", ids: ["a1"] }, cited("a1", [TICKET]), line("a1", BULLET), done("a1"), stored("a1"))

    expect(missedTheStart[0].lines).toEqual([HEADLINE, BULLET])
    expect(missedTheStart[0].sources).toEqual([TICKET_KEPT, MEETING_STORED])
  })

  it("does not take what was told of one piece of text for another that is stored under the same number", () => {
    const another = stored("a1", { citations: [{ n: 1, chunkId: "c9", source: "linear" }] })
    const [answer] = shown(asked("a1"), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"), another)

    expect(answer.sources).toEqual([{ n: 1, chunkId: "c9", source: "linear", title: null, ts: null, linked: null, visibility: null }])
  })

  // A source that was deleted takes the answer's lines with it at the core, and so on screen.
  it("loses the lines and the sources the core no longer has of it", () => {
    const [answer] = shown(asked("a1"), cited("a1", [TICKET]), line("a1", HEADLINE), done("a1"), stored("a1", { lines: [], citations: [] }))

    expect(answer).toMatchObject({ state: "cited", lines: [], sources: [], stored: true })
  })

  // The core goes on naming the pieces an erased answer cited, the deleted one among them, and a window cannot tell which it is.
  it("keeps nothing it was told of a source once its lines are gone, though the core still names the pieces it cited", () => {
    const whole = [asked("a1"), cited("a1", [TICKET, MEETING]), line("a1", BULLET), done("a1"), stored("a1")]
    expect(shown(...whole)[0].sources).toEqual([TICKET_KEPT, MEETING_KEPT])

    const [answer] = shown(...whole, stored("a1", { lines: [] }))

    expect(answer).toMatchObject({ state: "cited", lines: [], sources: [TICKET_STORED, MEETING_STORED], stored: true })
  })

  it("stays ended when it is read back as still running, and is asked for again: its end could not be stored, or was heard first", () => {
    const held = after(asked("a1"), line("a1", HEADLINE), done("a1"), storedRunning("a1"))

    expect(shownAnswers(held)[0]).toMatchObject({ state: "cited", lines: [unchecked(HEADLINE)], stored: false })
    expect(unsettled(held)).toEqual(["a1"])
  })

  it("ends as the core found it after a restart: failed, because it was interrupted", () => {
    const [answer] = shown(asked("a1"), line("a1", HEADLINE), storedInterrupted("a1"))

    expect(answer).toMatchObject({ state: "failed", error: "interrupted", lines: [] })
  })
})

// The core erases an answer's lines when a source its model was sent is deleted, and names no answer when it does.
describe("an answer the core says has changed, read again", () => {
  const facts = { title: "Cutover check-in", ts: MEETING.ts, linked: false, visibility: "private" } as const
  const held = [asked("a1"), cited("a1", [TICKET, MEETING]), line("a1", HEADLINE), done("a1"), stored("a1")]
  const gone: AnswerAction = { type: "gone", answerId: "a1" }

  it("has lost its lines when a source its model was sent was deleted: it stays as given, with its question and how it ended", () => {
    const [erased] = shown(...held, stored("a1", { lines: [] }))

    expect(erased).toMatchObject({ question: QUESTION, state: "cited", lines: [], stored: true, gone: false })
    // The deleted source is among them, and a window cannot tell which it is: nothing told of any of them is kept.
    expect(erased?.sources).toEqual([TICKET_STORED, MEETING_STORED])
  })

  it("leaves nothing but its place when the core has it no more: not its question, a line, a source or what was made of it", () => {
    const judged: AnswerAction = { type: "judged", answerId: "a1", verdict: "right" }

    expect(shown(...held, judged, gone)).toEqual([
      {
        answerId: "a1",
        shown: true,
        question: null,
        aboutScreen: false,
        heard: false,
        state: "cancelled",
        reason: null,
        error: null,
        lines: [],
        sources: [],
        trail: [],
        legs: null,
        verdict: null,
        stored: true,
        gone: true
      }
    ])
  })

  it("keeps its place among the others when it goes, and they are as they were", () => {
    const others = [asked("a0"), done("a0"), stored("a0"), ...held, asked("a2", "What is the budget?")]
    const before = shown(...others)

    const afterwards = shown(...others, gone)

    expect(afterwards.map(({ answerId, gone: went }) => [answerId, went])).toEqual([
      ["a0", false],
      ["a1", true],
      ["a2", false]
    ])
    expect([afterwards[0], afterwards[2]]).toEqual([before[0], before[2]])
  })

  it("takes nothing more once it has gone: what the core said or had stored of it was overtaken", () => {
    const went = after(...held, gone)

    for (const late of [line("a1", BULLET), cited("a1", [TICKET]), done("a1"), stored("a1"), state("a1", "generating"), step("a1", READ)]) {
      expect(answersReducer(went, late)).toEqual(went)
    }
    expect(answersReducer(went, { type: "described", answerId: "a1", chunkId: "c2", facts })).toEqual(went)
    expect(answersReducer(went, coreIs("restarting"))).toEqual(went)
  })

  it("goes while it still runs, as one whose meeting was erased under it: it is settled, and nothing of it is asked for again", () => {
    const went = after(asked("a1"), line("a1", HEADLINE), gone)

    expect(shownAnswers(went)).toMatchObject([{ answerId: "a1", gone: true, lines: [], question: null }])
    expect(unsettled(went)).toEqual([])
    expect(askedFor(went)).toEqual([])
  })

  it("is not shown in any place when the app did not ask for it, and is not held for the word that it has gone", () => {
    expect(shown(line("elsewhere", HEADLINE), { type: "gone", answerId: "elsewhere" })).toEqual([])
    expect(after({ type: "gone", answerId: "a9" })).toEqual([])
  })
})

describe("the answers a window asks the core for again", () => {
  const nothingFound: Partial<MethodResult<"answer.get">> = { state: "not_recorded", reason: "nothing_found", lines: [], citations: [] }

  it("are all the ones the app asked for, however each stands: any can have lost its lines, or gone with its meeting", () => {
    const held = after(
      ...[asked("stored"), line("stored", HEADLINE), done("stored"), stored("stored")],
      ...[asked("ended"), line("ended", HEADLINE), done("ended")],
      ...[asked("running"), line("running", HEADLINE)],
      ...[asked("empty"), done("empty", { outcome: "not_recorded", reason: "nothing_found" }), stored("empty", nothingFound)],
      ...[asked("erased"), line("erased", HEADLINE), done("erased"), stored("erased", { lines: [] })]
    )

    expect(askedFor(held)).toEqual(["stored", "ended", "running", "empty", "erased"])
  })

  it("are never another client's, which is not shown whatever it holds, nor one the core has no more", () => {
    const held = after(
      ...[line("elsewhere", HEADLINE), done("elsewhere"), stored("elsewhere")],
      ...[asked("went"), done("went"), stored("went"), { type: "gone", answerId: "went" } as const],
      asked("a1")
    )

    expect(askedFor(held)).toEqual(["a1"])
  })
})

describe("what the user makes of an answer", () => {
  it("is kept on the answer once the core has taken it, and a later verdict takes the place of the one before", () => {
    const judged = (verdict: "right" | "wrong"): AnswerAction => ({ type: "judged", answerId: "a1", verdict })

    expect(shown(asked("a1"), done("a1"), stored("a1"))[0].verdict).toBeNull()
    expect(shown(asked("a1"), done("a1"), stored("a1"), judged("right"))[0].verdict).toBe("right")
    expect(shown(asked("a1"), done("a1"), stored("a1"), judged("right"), judged("wrong"))[0].verdict).toBe("wrong")
  })

  it("is what the core has stored whenever the answer is read back, since another verdict can have been kept since", () => {
    const [answer] = shown(
      asked("a1"),
      done("a1"),
      { type: "judged", answerId: "a1", verdict: "right" },
      stored("a1", { verdict: "wrong" })
    )

    expect(answer.verdict).toBe("wrong")
  })
})

describe("what the core says a cited piece of text is", () => {
  const facts = { title: "ENG-101", ts: TICKET.ts, linked: true, visibility: "public" } as const

  it("is taken for the source of an answer read back, which the core's store names by its kind alone", () => {
    const [answer] = shown({ type: "listed", ids: ["a1"] }, stored("a1"), { type: "described", answerId: "a1", chunkId: "c1", facts })

    expect(answer.sources).toEqual([TICKET_KEPT, MEETING_STORED])
  })

  it("says who can see it where it was said, which the core's store does not keep with the answer", () => {
    const meeting = { title: "Cutover check-in", ts: MEETING.ts, linked: false, visibility: "private" } as const
    const described: AnswerAction = { type: "described", answerId: "a1", chunkId: "c2", facts: meeting }
    const [answer] = shown({ type: "listed", ids: ["a1"] }, stored("a1"), described)

    expect(answer.sources).toEqual([TICKET_STORED, MEETING_KEPT])
  })

  it("is taken from search.open's reply: where the piece was said, and whether it has an address", () => {
    const link = "https://tallybrook.slack.com/archives/C0123ABCD/p1733400000000100"
    const opened = (chunkId: string, title: string, url: string | null, visibility: MethodResult<"search.open">["visibility"]) => {
      const reply = { text: "Budget agreed at five.", title, url, source: "slack", ts: MEETING.ts, visibility, spans: [] }
      return { type: "described", answerId: "a1", chunkId, facts: openedFacts(reply) } as const
    }
    const slack = stored("a1", {
      citations: [
        { n: 1, chunkId: "c1", source: "slack" },
        { n: 2, chunkId: "c2", source: "slack" }
      ]
    })

    const [marked] = shown(
      { type: "listed", ids: ["a1"] },
      slack,
      opened("c1", "ledger", link, "private"),
      opened("c2", "Maya Okafor", null, "dm")
    )
    const [unmarked] = shown({ type: "listed", ids: ["a1"] }, slack, opened("c1", "pier-notes", link, "public"))

    expect(marked.sources).toEqual([
      { n: 1, chunkId: "c1", source: "slack", title: "ledger", ts: MEETING.ts, linked: true, visibility: "private" },
      { n: 2, chunkId: "c2", source: "slack", title: "Maya Okafor", ts: MEETING.ts, linked: false, visibility: "dm" }
    ])
    // The second source is not opened there, and stays as the core's store names it.
    expect(unmarked.sources.map(({ visibility }) => visibility)).toEqual(["public", null])
  })

  it("changes no source of that answer that is another piece of text", () => {
    const [answer] = shown({ type: "listed", ids: ["a1"] }, stored("a1"), { type: "described", answerId: "a1", chunkId: "c9", facts })

    expect(answer.sources).toEqual([TICKET_STORED, MEETING_STORED])
  })

  // The core names an answer only as it loses its lines: of one without a line, nothing would take a title back once
  // that source is deleted as well.
  it("is not taken for an answer whose lines are gone, whether it is said after they went or was asked for before", () => {
    const described: AnswerAction = { type: "described", answerId: "a1", chunkId: "c1", facts }
    const erased = stored("a1", { lines: [] })

    expect(shown({ type: "listed", ids: ["a1"] }, erased, described)[0].sources).toEqual([TICKET_STORED, MEETING_STORED])
    expect(shown({ type: "listed", ids: ["a1"] }, stored("a1"), erased, described)[0].sources).toEqual([TICKET_STORED, MEETING_STORED])
    expect(shown({ type: "listed", ids: ["a1"] }, stored("a1"), described, erased)[0].sources).toEqual([TICKET_STORED, MEETING_STORED])
  })

  it("is asked for only of an answer that has a line: one without is told nothing of its sources", () => {
    const [whole] = shown({ type: "listed", ids: ["a1"] }, stored("a1"))
    const [erased] = shown({ type: "listed", ids: ["a1"] }, stored("a1", { lines: [] }))
    const [running] = shown(asked("a1"))

    expect(namesSources(whole)).toBe(true)
    expect(namesSources(erased)).toBe(false)
    expect(namesSources(running)).toBe(false)
  })
})

describe("a core whose process has gone", () => {
  /** The line of the answer that had ended before its core went, as its check left it. */
  const CONFIRMED: AnswerLine = { ...HEADLINE, state: "confirmed", reason: "supported", confirmed: true }
  const midAnswer: AnswerAction[] = [
    asked("a1"),
    line("a1", CONFIRMED),
    done("a1"),
    asked("a2"),
    state("a2", "retrieving"),
    state("a2", "generating"),
    cited("a2", [TICKET]),
    line("a2", HEADLINE)
  ]

  // Whether another core is started after it or none any more: what it was working out is lost either way.
  it.each(["restarting", "failed", "stopped"] as const)(
    "ends what it was working out as interrupted, and leaves what had ended as it was (%s)",
    (gone) => {
      const held = shown(...midAnswer, coreIs(gone))

      // Only a line of what was being worked out loses its check: the one of the answer that had ended stays confirmed.
      expect(held[0]).toMatchObject({ state: "cited", error: null, lines: [CONFIRMED] })
      expect(held[1]).toMatchObject({ state: "failed", error: "interrupted", lines: [unchecked(HEADLINE)], stored: false })
    }
  )

  it.each(["restarting", "failed", "stopped"] as const)(
    "ends an answer that waited for its lines' checks as interrupted too, with the lines it had (%s)",
    (gone) => {
      const [, answer] = shown(...midAnswer, state("a2", "checking"), coreIs(gone))

      expect(answer).toMatchObject({ state: "failed", error: "interrupted", lines: [unchecked(HEADLINE)], stored: false })
    }
  )

  it.each(["restarting", "failed", "stopped"] as const)(
    "ends an answer that followed up with a deeper search as interrupted too, with the steps it had taken (%s)",
    (gone) => {
      const deeper = [asked("a2"), state("a2", "retrieving"), state("a2", "generating"), state("a2", "following_up"), step("a2", SEARCHED)]
      const [, answer] = shown(asked("a1"), line("a1", CONFIRMED), done("a1"), ...deeper, coreIs(gone))

      expect(answer).toMatchObject({ state: "failed", error: "interrupted", lines: [], trail: [SEARCHED], stored: false })
    }
  )

  // A shell that lost its connection says that its core is starting, and that core works its answers out all the while.
  it.each(["starting", "ready"] as const)("is not a core that is %s: an answer goes on running", (there) => {
    const held = after(...midAnswer)

    expect(answersReducer(held, coreIs(there))).toBe(held)
  })

  it("takes with it what a window hears of its answer afterwards, and the answer is then what the next core has stored of it", () => {
    const interrupted = after(...midAnswer, coreIs("restarting"), line("a2", BULLET), state("a2", "generating"))

    expect(shownAnswers(interrupted)[1]).toMatchObject({ state: "failed", error: "interrupted", lines: [unchecked(HEADLINE)] })
    // The core is asked for the answers a window does not hold as stored, which the interrupted one is among.
    expect(unsettled(interrupted)).toEqual(["a1", "a2"])
    const restarted = [coreIs("starting"), coreIs("ready"), stored("a1"), storedInterrupted("a2")].reduce(answersReducer, interrupted)
    expect(shownAnswers(restarted)[1]).toMatchObject({ state: "failed", error: "interrupted", lines: [], sources: [], stored: true })
    expect(unsettled(restarted)).toEqual([])
  })

  it("leaves an answer as the core stored it, where the answer had ended just before its core went", () => {
    const [, answer] = shown(...midAnswer, coreIs("restarting"), coreIs("starting"), coreIs("ready"), stored("a2"))

    expect(answer).toMatchObject({ state: "cited", error: null, lines: [HEADLINE, BULLET], stored: true })
  })

  it("leaves the question to be asked again of the next core, as an answer of its own under the interrupted one", () => {
    const held = shown(...midAnswer, coreIs("restarting"), coreIs("starting"), coreIs("ready"), storedInterrupted("a2"), asked("a3"))

    expect(held.map(({ answerId, state: stands }) => [answerId, stands])).toEqual([
      ["a1", "cited"],
      ["a2", "failed"],
      ["a3", "retrieving"]
    ])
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
