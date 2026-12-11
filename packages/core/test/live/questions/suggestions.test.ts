import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import type { AnswerEvent } from "../../../src/answer/engine"
import type { ChipState } from "../../../src/live/questions/chips"
import { createSuggestions, namesTopic, type Suggestions } from "../../../src/live/questions/suggestions"
import type { Candidate, CandidateEnd } from "../../../src/live/questions/watch"
import type { BudgetStanding } from "../../../src/models/budget"
import type { ModelRole } from "../../../src/models/types"
import {
  insertCandidate,
  insertMeeting,
  meetingChips,
  migrate,
  MIGRATIONS,
  openDatabase,
  type ChipRecord,
  type Db,
  type NameMatch
} from "../../../src/store/index"
import { MemoryLogger } from "../../../src/testing/index"
import { CountingClock } from "../../platform/support"
import { closing, tempDir } from "../../store/support"
import {
  checkOf,
  citationsOf,
  endOf,
  heldCandidate,
  lineOf,
  OPEN_STANDING,
  standInAnswers,
  type HeldCandidate,
  type StandInAnswers
} from "./support"

const MEETING = "meeting-1"
const OTHER_MEETING = "meeting-2"

/** Known things a line can name: their ids hold no word a line of these tests says. */
const KESTREL: NameMatch = { kind: "entity", entityId: "entity-kestrel", type: "project" }
const OKAPI: NameMatch = { kind: "person", principalId: "principal-okapi" }

/** A state the suggestions told, and when. */
interface Told extends ChipState {
  at: number
}

/** Suggestions over a migrated store and a stand-in of the prepared answers, with a switch the test sets and what they tell. */
interface SuggestionsBench {
  suggestions: Suggestions
  db: Db
  /** Counts the timers that are set and have neither run nor been cancelled. */
  clock: CountingClock
  logger: MemoryLogger
  answers: StandInAnswers
  /** Whether the user has chips on: on until a test turns it off. */
  on: boolean
  /** Thrown by every read of the switch while it is set. */
  switchFails: Error | null
  /** The number of the line a press of Answer takes, as the test sets it: none until it does. */
  lastHeard: number | undefined
  /** The meetings that line was read for, in order. */
  heardReads: string[]
  /** Why the cap holds the work of each role, as the suggestions are told when they ask: no role's until a test says. */
  paused: Partial<Record<ModelRole, BudgetStanding["paused"]>>
  /** Every role the suggestions asked the cap about, in order. */
  standingAsked: ModelRole[]
  /** Thrown by every read of the cap while it is set. */
  standingFails: Error | null
  told: Told[]
  /** Every line a candidate heard. */
  said: string[]
}

/**
 * Opens a bench at 0 ms whose switch is on and whose first meeting is live; a second meeting is stored, not in session. When
 * the test finishes, the log is checked for every line a candidate heard.
 */
function openSuggestionsBench(): SuggestionsBench {
  const clock = new CountingClock()
  const logger = new MemoryLogger()
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  for (const id of [MEETING, OTHER_MEETING]) insertMeeting(db, { id, title: null, startedAt: "2026-12-04T09:00:00.000Z", keep: true })
  const answers = standInAnswers(db, clock)
  const seams: Omit<SuggestionsBench, "suggestions"> = {
    db,
    clock,
    logger,
    answers,
    on: true,
    switchFails: null,
    lastHeard: undefined,
    heardReads: [],
    paused: {},
    standingAsked: [],
    standingFails: null,
    told: [],
    said: []
  }
  const suggestions = createSuggestions({
    db,
    clock,
    logger,
    answers,
    budget: {
      standing(role) {
        seams.standingAsked.push(role)
        if (seams.standingFails !== null) throw seams.standingFails
        return { ...OPEN_STANDING.standing(role), paused: seams.paused[role] ?? null }
      }
    },
    enabled() {
      if (seams.switchFails !== null) throw seams.switchFails
      return seams.on
    },
    heardSeq(meetingId) {
      seams.heardReads.push(meetingId)
      return seams.lastHeard
    },
    tell(state) {
      seams.told.push({ at: clock.monotonic(), ...state })
    }
  })
  const bench: SuggestionsBench = Object.assign(seams, { suggestions })
  suggestions.sessionChanged(MEETING, "live")
  onTestFinished(() => logger.assertNoContent([...bench.said, ...wordsOf(bench.said)]))
  return bench
}

/** What the other side asked for candidate n, as the classifier was shown it: made-up words that no id, code or field name holds. */
function heardFor(n: number): string {
  return `Who signed off the heron rollout plan for crate ${n}?`
}

function wordsOf(lines: readonly string[]): string[] {
  return [...new Set(lines.flatMap((line) => line.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((word) => word.length >= 4)
}

/**
 * Stores the row of candidate n, as the watch does, and hands the suggestions the candidate: heard in the bench's first meeting
 * where the clock is, naming nothing, unless `fields` say otherwise.
 */
function nominate(bench: SuggestionsBench, n: number, fields: Partial<Omit<Candidate, "signal">> = {}): HeldCandidate {
  const held = heldCandidate({ id: `candidate-${n}`, meetingId: MEETING, text: heardFor(n), heardAt: bench.clock.monotonic(), ...fields })
  const { id, meetingId, firstSeq, lastSeq, turnEndMs, features, names, joined, text } = held.candidate
  const { words, shape, mark } = features
  insertCandidate(bench.db, {
    id,
    meetingId,
    firstSeq,
    lastSeq,
    turnEndMs,
    words,
    shape,
    mark,
    names: names.length,
    joined,
    promptVersion: "made-up-prompt-1",
    verdict: null,
    kind: null,
    outcome: "pending",
    classifyMs: null,
    createdAt: new Date(bench.clock.now()).toISOString()
  })
  bench.said.push(text)
  bench.suggestions.nominated(held.candidate)
  return held
}

/** Nominates candidate n and hands its ask on at once. */
function ask(bench: SuggestionsBench, n: number, fields: Partial<Omit<Candidate, "signal">> = {}): HeldCandidate {
  const held = nominate(bench, n, fields)
  bench.suggestions.asked(held.candidate, "owner")
  return held
}

/** Tells the first line of an answer confirmed as it comes, citing an excerpt of `objectId`, an object of its own unless said. */
function confirmFirstLine(bench: SuggestionsBench, answerId: string, objectId = `issue-of-${answerId}`): void {
  bench.answers.tell(citationsOf(answerId, objectId))
  bench.answers.tell(lineOf(answerId, 1, "confirmed"))
}

/** Moves the clock to `ms` on the monotonic clock, letting whatever was due go on first: a test steps to each moment it reads. */
async function reach(bench: SuggestionsBench, ms: number): Promise<void> {
  await bench.clock.turn()
  bench.clock.advance(ms - bench.clock.monotonic())
  await bench.clock.turn()
}

function records(bench: SuggestionsBench, meetingId = MEETING): ChipRecord[] {
  return meetingChips(bench.db, meetingId)
}

/** The code of each candidate of a meeting, in the order they were stored. */
function codes(bench: SuggestionsBench, meetingId = MEETING): (string | null)[] {
  return records(bench, meetingId).map(({ chip }) => chip)
}

/** The states told, each with the answer of the chip it shows, if any. */
function states(bench: SuggestionsBench): { at: number; chip: string | null; paused: boolean }[] {
  return bench.told.map(({ at, chip, paused }) => ({ at, chip: chip?.answerId ?? null, paused }))
}

function prepares(bench: SuggestionsBench): string[] {
  return bench.answers.calls.filter((call) => call.startsWith("prepare"))
}

/** The log's lines of what came of the asks, each as its fields. */
function suggestionLines(bench: SuggestionsBench): unknown[] {
  return bench.logger.records.filter(({ event }) => event === "suggestion").map(({ fields }) => fields)
}

/** Throws when a word of four letters or more that a candidate heard is a value of a candidate's row, or in the log. */
function assertNoContent(bench: SuggestionsBench): void {
  const words = wordsOf(bench.said)
  const values = JSON.stringify(bench.db.all<Record<string, unknown>>("SELECT * FROM question_candidate").map(Object.values)).toLowerCase()
  const held = words.filter((word) => values.includes(word))
  if (held.length > 0) throw new Error(`the records hold ${held.length} words that were said`)
  bench.logger.assertNoContent(words)
}

describe("suggestions, what is prepared", () => {
  test("prepares an answer to the candidate's text in its meeting when the classifier calls it an ask, and records it on the candidate's row; nothing at the nomination", async () => {
    const bench = openSuggestionsBench()
    const { candidate } = nominate(bench, 1)
    const atNomination = [...bench.answers.calls]
    await reach(bench, 300)

    bench.suggestions.asked(candidate, "owner")

    expect(atNomination).toEqual([])
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 300"])
    expect(bench.answers.prepared.get("answer-1")).toEqual({ question: heardFor(1), meetingId: MEETING })
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: null, chipMs: null }])
  })

  test("prepares at most 12 answers in any 3,600,000 ms across meetings: the 13th 3,599,999 ms after the first is budget, and one 3,600,000 ms after it is prepared", async () => {
    const bench = openSuggestionsBench()
    for (let n = 1; n <= 6; n += 1) {
      await reach(bench, (n - 1) * 1_000)
      ask(bench, n)
    }
    bench.suggestions.sessionChanged(MEETING, "idle")
    bench.suggestions.sessionChanged(OTHER_MEETING, "live")
    for (let n = 7; n <= 12; n += 1) {
      await reach(bench, (n - 1) * 1_000)
      ask(bench, n, { meetingId: OTHER_MEETING })
    }
    const twelve = prepares(bench).length

    await reach(bench, 3_599_999)
    ask(bench, 13, { meetingId: OTHER_MEETING })
    await reach(bench, 3_600_000)
    ask(bench, 14, { meetingId: OTHER_MEETING })
    // The first has left the hour, and only the first: the hour slides.
    ask(bench, 15, { meetingId: OTHER_MEETING })
    await reach(bench, 3_601_000)
    ask(bench, 16, { meetingId: OTHER_MEETING })

    expect(twelve).toBe(12)
    expect(prepares(bench).slice(12)).toEqual(["prepare answer-13 at 3600000", "prepare answer-14 at 3601000"])
    expect(codes(bench, OTHER_MEETING)).toEqual([null, null, null, null, null, null, "budget", null, "budget", null])
    expect(records(bench, OTHER_MEETING)[6]).toEqual({ candidateId: "candidate-13", answerId: null, chip: "budget", chipMs: null })
  })

  test("prepares nothing while chips are paused", async () => {
    const bench = openSuggestionsBench()
    for (const n of [1, 2, 3]) {
      await reach(bench, (n - 1) * 30_000)
      ask(bench, n)
      confirmFirstLine(bench, `answer-${n}`)
      bench.suggestions.dismiss(`answer-${n}`)
    }

    await reach(bench, 659_999)
    ask(bench, 4)
    await reach(bench, 660_000)
    ask(bench, 5)

    expect(codes(bench)).toEqual(["dismissed", "dismissed", "dismissed", "paused", null])
    expect(prepares(bench)).toEqual([
      "prepare answer-1 at 0",
      "prepare answer-2 at 30000",
      "prepare answer-3 at 60000",
      "prepare answer-4 at 660000"
    ])
  })

  test("prepares nothing for a topic the names give whose chip appeared in the last 600,000 ms, or was ever dismissed", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1, { names: [KESTREL] })
    confirmFirstLine(bench, "answer-1")
    bench.suggestions.open("answer-1")
    await reach(bench, 30_000)
    ask(bench, 2, { names: [OKAPI] })
    confirmFirstLine(bench, "answer-2")
    bench.suggestions.dismiss("answer-2")

    await reach(bench, 599_999)
    ask(bench, 3, { names: [KESTREL] })
    await reach(bench, 600_000)
    ask(bench, 4, { names: [KESTREL] })
    ask(bench, 5, { names: [OKAPI] })
    await reach(bench, 3_630_000)
    ask(bench, 6, { names: [OKAPI] })

    expect(codes(bench)).toEqual(["opened", "dismissed", "topic", null, "topic", "topic"])
    expect(prepares(bench)).toEqual(["prepare answer-1 at 0", "prepare answer-2 at 30000", "prepare answer-3 at 600000"])
  })

  test("looks at what holds chips back before the hour's budget: an ask of a dismissed topic, once twelve were prepared, is topic", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1, { names: [KESTREL] })
    confirmFirstLine(bench, "answer-1")
    bench.suggestions.dismiss("answer-1")
    for (let n = 2; n <= 12; n += 1) {
      await reach(bench, (n - 1) * 1_000)
      ask(bench, n)
    }

    await reach(bench, 20_000)
    ask(bench, 13, { names: [KESTREL] })

    expect(prepares(bench)).toHaveLength(12)
    expect(codes(bench).at(-1)).toBe("topic")
  })

  test("never holds the work for the user's speech: with a word every 500 ms, the answer is prepared as the ask comes and only its chip waits", async () => {
    const bench = openSuggestionsBench()
    for (let at = 0; at <= 10_000; at += 250) {
      await reach(bench, at)
      if (at % 500 === 0) bench.suggestions.userSpoke(MEETING)
      else if (at === 3_250) ask(bench, 1)
      else if (at === 5_250) confirmFirstLine(bench, "answer-1")
    }
    await reach(bench, 11_499)
    const beforeQuiet = states(bench)
    await reach(bench, 11_500)

    expect(bench.answers.calls).toEqual(["prepare answer-1 at 3250"])
    expect(beforeQuiet).toEqual([])
    expect(states(bench)).toEqual([{ at: 11_500, chip: "answer-1", paused: false }])
  })

  test("records an ask ended when its answer cannot be prepared, and logs as failed what is no refusal", () => {
    const bench = openSuggestionsBench()
    bench.answers.prepareFails = new RpcError("not_found", "no meeting has that id")
    ask(bench, 1)
    bench.answers.prepareFails = new Error("the disk is full")
    ask(bench, 2)

    expect(bench.answers.calls).toEqual([])
    expect(records(bench)).toEqual([
      { candidateId: "candidate-1", answerId: null, chip: "ended", chipMs: null },
      { candidateId: "candidate-2", answerId: null, chip: "ended", chipMs: null }
    ])
    expect(bench.logger.records.filter(({ level }) => level === "error")).toEqual([
      {
        level: "error",
        scope: "live",
        event: "suggestion_failed",
        fields: { meetingId: MEETING, candidateId: "candidate-2", error: "Error" }
      }
    ])
  })

  test("prepares nothing for an ask whose candidate's work has ended, which is ended with its meeting's session", () => {
    const bench = openSuggestionsBench()
    const held = nominate(bench, 1)
    held.end("superseded")

    bench.suggestions.asked(held.candidate, "owner")
    const asked = codes(bench)
    bench.suggestions.sessionChanged(MEETING, "idle")

    expect(asked).toEqual([null])
    expect(codes(bench)).toEqual(["ended"])
    expect(bench.answers.calls).toEqual([])
  })
})

describe("suggestions, the cap on what Kuroko spends by itself", () => {
  test.each([
    ["answer.fast", "over_cap", ["answer.fast"]],
    ["answer.fast", "unpriced_model", ["answer.fast"]],
    ["embed", "over_cap", ["answer.fast", "embed"]],
    ["embed", "unpriced_model", ["answer.fast", "embed"]],
    ["classify", "over_cap", ["answer.fast", "embed", "classify"]],
    ["classify", "unpriced_model", ["answer.fast", "embed", "classify"]]
  ] satisfies [ModelRole, NonNullable<BudgetStanding["paused"]>, ModelRole[]][])(
    "settles an ask capped, preparing nothing, while the cap holds the work of any model a prepared answer calls: %s, paused %s",
    (role, paused, asked) => {
      const bench = openSuggestionsBench()
      bench.paused[role] = paused

      ask(bench, 1)

      expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: null, chip: "capped", chipMs: null }])
      expect(bench.answers.calls).toEqual([])
      expect(bench.answers.prepared).toEqual(new Map())
      expect(bench.standingAsked).toEqual(asked)
      expect(suggestionLines(bench)).toEqual([
        { meetingId: MEETING, candidateId: "candidate-1", answerId: null, chip: "capped", chipMs: null }
      ])
      expect(bench.told).toEqual([])
    }
  )

  test("asks the cap for each of the three roles, in order, before it prepares", () => {
    const bench = openSuggestionsBench()
    const askedAtPrepare: ModelRole[][] = []
    bench.answers.onCall = () => void askedAtPrepare.push([...bench.standingAsked])

    ask(bench, 1)

    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0"])
    expect(askedAtPrepare).toEqual([["answer.fast", "embed", "classify"]])
    expect(bench.standingAsked).toEqual(["answer.fast", "embed", "classify"])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: null, chipMs: null }])
  })

  test("asks the cap nothing for an ask held back by its topic, a pause or the hour's twelve", async () => {
    const byTopic = openSuggestionsBench()
    ask(byTopic, 1, { names: [KESTREL] })
    confirmFirstLine(byTopic, "answer-1")
    byTopic.suggestions.dismiss("answer-1")
    const byPause = openSuggestionsBench()
    for (const n of [1, 2, 3]) {
      await reach(byPause, (n - 1) * 30_000)
      ask(byPause, n)
      confirmFirstLine(byPause, `answer-${n}`)
      byPause.suggestions.dismiss(`answer-${n}`)
    }
    const byTheHour = openSuggestionsBench()
    for (let n = 1; n <= 12; n += 1) {
      await reach(byTheHour, (n - 1) * 1_000)
      ask(byTheHour, n)
    }
    const benches = [byTopic, byPause, byTheHour]
    const before = benches.map(({ standingAsked }) => standingAsked.length)

    ask(byTopic, 2, { names: [KESTREL] })
    ask(byPause, 4)
    ask(byTheHour, 13)

    expect(benches.map((bench) => codes(bench).at(-1))).toEqual(["topic", "paused", "budget"])
    expect(benches.map(({ standingAsked }, index) => standingAsked.slice(before[index]))).toEqual([[], [], []])
    expect(before).toEqual([3, 9, 36])
  })

  test("counts a capped ask among none of the hour's twelve", async () => {
    const bench = openSuggestionsBench()
    bench.paused.embed = "over_cap"
    ask(bench, 1)
    bench.paused = {}
    for (let n = 2; n <= 13; n += 1) {
      await reach(bench, (n - 1) * 1_000)
      ask(bench, n)
    }
    const twelve = prepares(bench).length

    // 3,599,999 ms after the first one prepared: the twelve are all still within the hour.
    await reach(bench, 3_600_999)
    ask(bench, 14)

    expect(twelve).toBe(12)
    expect(codes(bench)).toEqual(["capped", ...Array.from({ length: 12 }, () => null), "budget"])
  })

  test("records an ask ended when the cap cannot be read, logs it as failed and prepares nothing", () => {
    const bench = openSuggestionsBench()
    bench.standingFails = new Error("the disk is full")

    ask(bench, 1)

    expect(bench.standingAsked).toEqual(["answer.fast"])
    expect(bench.answers.calls).toEqual([])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: null, chip: "ended", chipMs: null }])
    expect(bench.logger.records.filter(({ level }) => level === "error")).toEqual([
      {
        level: "error",
        scope: "live",
        event: "suggestion_failed",
        fields: { meetingId: MEETING, candidateId: "candidate-1", error: "Error" }
      }
    ])
  })

  test("lets a press of Answer for a capped ask's line take no prepared answer", () => {
    const bench = openSuggestionsBench()
    bench.paused.classify = "unpriced_model"
    ask(bench, 1)
    bench.lastHeard = 1

    const adopted = bench.suggestions.adoptHeard(MEETING)

    expect(adopted).toBeUndefined()
    expect(bench.heardReads).toEqual([MEETING])
    expect(bench.answers.calls).toEqual([])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: null, chip: "capped", chipMs: null }])
  })
})

describe("suggestions, the chip", () => {
  test.each([
    ["told confirmed as it comes, as a line the record composed", [lineOf("answer-1", 1, "confirmed", [1], "record")]],
    ["told confirmed as it comes, once its held check confirmed it", [lineOf("answer-1", 1, "confirmed")]],
    ["told checking, and then confirmed by its check", [lineOf("answer-1", 1, "checking"), checkOf("answer-1", 1, "confirmed")]]
  ])("offers a chip of the line heard when the first line is %s", async (_way, told: AnswerEvent[]) => {
    const bench = openSuggestionsBench()
    await reach(bench, 1_000)
    ask(bench, 1, { heardAt: 700 })
    await reach(bench, 4_000)
    bench.answers.tell(citationsOf("answer-1", "issue-1"))
    const beforeLast: unknown[] = []
    for (const [index, event] of told.entries()) {
      if (index === told.length - 1) beforeLast.push(...bench.told)
      bench.answers.tell(event)
    }

    const shown = bench.suggestions.state()
    bench.suggestions.open("answer-1")

    expect(beforeLast).toEqual([])
    expect(shown).toEqual({ chip: { answerId: "answer-1", meetingId: MEETING, heard: heardFor(1) }, paused: false })
    expect(bench.told).toEqual([
      { at: 4_000, chip: { answerId: "answer-1", meetingId: MEETING, heard: heardFor(1) }, paused: false },
      { at: 4_000, chip: null, paused: false }
    ])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: "opened", chipMs: 3_300 }])
  })

  test.each([
    ["its first line's check does not confirm it", [lineOf("answer-1", 1, "checking"), checkOf("answer-1", 1, "not_confirmed")]],
    ["its first line's check withdraws it", [lineOf("answer-1", 1, "checking"), checkOf("answer-1", 1, "withdrawn")]],
    ["its first line is told not confirmed as it comes", [lineOf("answer-1", 1, "not_confirmed")]],
    ["the answer ends before its first line is confirmed", [lineOf("answer-1", 1, "checking"), endOf("answer-1", "partial")]]
  ])("offers no chip, records not_confirmed and lets the answer run on when %s", (_way, told) => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    bench.answers.tell(citationsOf("answer-1", "issue-1"))

    for (const event of told) bench.answers.tell(event)

    expect(codes(bench)).toEqual(["not_confirmed"])
    expect(bench.told).toEqual([])
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0"])
  })

  test.each(["general", "meeting"] as const)(
    "offers the chip of an answer whose first line rests on %s alone as it comes: no check is asked of such a line, and it is shown as what it rests on",
    (rests) => {
      const bench = openSuggestionsBench()
      ask(bench, 1)
      const told = lineOf("answer-1", 1, "not_confirmed", [])
      if (told.type !== "line") throw new Error("lineOf tells a line")

      bench.answers.tell(citationsOf("answer-1"))
      bench.answers.tell({ ...told, line: { ...told.line, [rests]: true } })

      expect(bench.suggestions.state().chip?.answerId).toBe("answer-1")
      expect(codes(bench)).toEqual([null])
    }
  )

  test("waits for the check of a first line that cites an excerpt beside general knowledge, as of any that cites one", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    const told = lineOf("answer-1", 1, "checking", [1])
    if (told.type !== "line") throw new Error("lineOf tells a line")
    bench.answers.tell(citationsOf("answer-1", "issue-1"))

    bench.answers.tell({ ...told, line: { ...told.line, general: true } })
    const waiting = bench.suggestions.state().chip
    bench.answers.tell(checkOf("answer-1", 1, "not_confirmed"))

    expect(waiting).toBeNull()
    expect(codes(bench)).toEqual(["not_confirmed"])
  })

  test("keeps the chip of an answer that ends once its first line is confirmed, to be opened as it stands", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1")
    bench.answers.tell(endOf("answer-1", "cited"))
    const ended = { chip: bench.suggestions.state().chip?.answerId, codes: codes(bench) }

    const opened = bench.suggestions.open("answer-1")

    expect(ended).toEqual({ chip: "answer-1", codes: [null] })
    expect(opened).toBe(true)
    expect(codes(bench)).toEqual(["opened"])
  })

  test("offers no chip for a line other than the first confirmed alone", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    bench.answers.tell(citationsOf("answer-1", "issue-1", "issue-2"))
    bench.answers.tell(lineOf("answer-1", 1, "checking"))
    bench.answers.tell(lineOf("answer-1", 2, "confirmed", [2]))
    bench.answers.tell(lineOf("answer-1", 3, "checking", [1]))
    bench.answers.tell(checkOf("answer-1", 3, "confirmed"))
    const confirmedAlone = { told: [...bench.told], codes: codes(bench) }

    bench.answers.tell(checkOf("answer-1", 1, "not_confirmed"))

    expect(confirmedAlone).toEqual({ told: [], codes: [null] })
    expect(codes(bench)).toEqual(["not_confirmed"])
    expect(bench.told).toEqual([])
  })

  test("takes the topic from the names a line holds, their ids sorted, and gives none for a line that names nothing", () => {
    expect(namesTopic([OKAPI, KESTREL])).toBe("entity:entity-kestrel person:principal-okapi")
    expect(namesTopic([KESTREL, OKAPI])).toBe("entity:entity-kestrel person:principal-okapi")
    expect(namesTopic([KESTREL])).toBe("entity:entity-kestrel")
    expect(namesTopic([])).toBeNull()
  })

  test("takes the topic of a line that names nothing from the object its answer's first line cites first: two answers citing one issue are one topic", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1", "issue-shared")
    bench.suggestions.open("answer-1")
    await reach(bench, 30_000)
    ask(bench, 2)
    bench.answers.tell(citationsOf("answer-2", "issue-other", "issue-shared"))
    bench.answers.tell(lineOf("answer-2", 1, "confirmed", [2, 1]))
    ask(bench, 3)
    bench.answers.tell(citationsOf("answer-3", "issue-shared", "issue-third"))
    bench.answers.tell(lineOf("answer-3", 1, "confirmed", [2, 1]))
    bench.suggestions.open("answer-3")
    // The names make the topic even where the first line cites an object that is cooling.
    await reach(bench, 60_000)
    ask(bench, 4, { names: [KESTREL] })
    confirmFirstLine(bench, "answer-4", "issue-shared")
    bench.suggestions.open("answer-4")
    // An excerpt of no known object, or none, makes the topic the answer's own.
    await reach(bench, 90_000)
    ask(bench, 5)
    bench.answers.tell(citationsOf("answer-5", null))
    bench.answers.tell(lineOf("answer-5", 1, "confirmed", [1]))
    bench.suggestions.open("answer-5")
    await reach(bench, 120_000)
    ask(bench, 6)
    bench.answers.tell(citationsOf("answer-6", null))
    bench.answers.tell(lineOf("answer-6", 1, "confirmed", [1]))
    await reach(bench, 150_000)
    ask(bench, 7)
    bench.answers.tell(lineOf("answer-7", 1, "confirmed", []))

    expect(codes(bench)).toEqual(["opened", "topic", "opened", "opened", "opened", "replaced", null])
    expect(states(bench).filter(({ chip }) => chip !== null)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 30_000, chip: "answer-3", paused: false },
      { at: 60_000, chip: "answer-4", paused: false },
      { at: 90_000, chip: "answer-5", paused: false },
      { at: 120_000, chip: "answer-6", paused: false },
      { at: 150_000, chip: "answer-7", paused: false }
    ])
  })

  test("asks the switch as the chips do: with it off, a confirmed first line's chip is off, and the state shows no chip", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1")
    bench.on = false
    const switchedOff = bench.suggestions.state()
    await reach(bench, 30_000)
    ask(bench, 2)
    confirmFirstLine(bench, "answer-2")

    expect(switchedOff).toEqual({ chip: null, paused: false })
    expect(codes(bench)).toEqual([null, "off"])
    expect(states(bench)).toEqual([{ at: 0, chip: "answer-1", paused: false }])
  })

  test("takes away a chip whose first line, once confirmed, is withdrawn with another line: not_confirmed with the time its chip appeared, counting toward no pause", async () => {
    const bench = openSuggestionsBench()
    for (const n of [1, 2]) {
      await reach(bench, (n - 1) * 30_000)
      ask(bench, n)
      confirmFirstLine(bench, `answer-${n}`)
      bench.suggestions.dismiss(`answer-${n}`)
    }
    await reach(bench, 60_000)
    ask(bench, 3)
    bench.answers.tell(citationsOf("answer-3", "issue-3", "issue-4"))
    bench.answers.tell(lineOf("answer-3", 1, "checking", [1]))
    bench.answers.tell(lineOf("answer-3", 2, "checking", [2]))
    bench.answers.tell(checkOf("answer-3", 1, "confirmed"))
    const offered = bench.suggestions.state()
    bench.answers.tell(checkOf("answer-3", 2, "withdrawn"))
    bench.answers.tell(checkOf("answer-3", 1, "withdrawn", "other_withdrawn"))
    const opened = bench.suggestions.open("answer-3")
    await reach(bench, 90_000)
    ask(bench, 4)
    confirmFirstLine(bench, "answer-4")
    const beforeFourth = bench.suggestions.state()
    bench.suggestions.dismiss("answer-4")

    expect(offered.chip?.answerId).toBe("answer-3")
    expect(opened).toBe(false)
    expect(records(bench)).toEqual(
      [1, 2, 3, 4].map((n) => ({
        candidateId: `candidate-${n}`,
        answerId: `answer-${n}`,
        chip: n === 3 ? "not_confirmed" : "dismissed",
        chipMs: 0
      }))
    )
    expect(states(bench).slice(4)).toEqual([
      { at: 60_000, chip: "answer-3", paused: false },
      { at: 60_000, chip: null, paused: false },
      { at: 90_000, chip: "answer-4", paused: false },
      { at: 90_000, chip: null, paused: true }
    ])
    expect(beforeFourth.paused).toBe(false)
    expect(bench.answers.calls.filter((call) => call.startsWith("reveal"))).toEqual([])
  })

  test("records the time its chip appeared, 2,000 ms, for a first line withdrawn with another after the chip showed, and none for an offer waiting for quiet", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    bench.answers.tell(citationsOf("answer-1", "issue-1", "issue-2"))
    bench.answers.tell(lineOf("answer-1", 1, "checking", [1]))
    bench.answers.tell(lineOf("answer-1", 2, "checking", [2]))
    await reach(bench, 2_000)
    bench.answers.tell(checkOf("answer-1", 1, "confirmed"))
    bench.answers.tell(checkOf("answer-1", 2, "withdrawn"))
    bench.answers.tell(checkOf("answer-1", 1, "withdrawn", "other_withdrawn"))
    await reach(bench, 40_000)
    ask(bench, 2)
    bench.suggestions.userSpoke(MEETING)
    bench.answers.tell(citationsOf("answer-2", "issue-3", "issue-4"))
    bench.answers.tell(lineOf("answer-2", 1, "checking", [1]))
    bench.answers.tell(lineOf("answer-2", 2, "checking", [2]))
    bench.answers.tell(checkOf("answer-2", 1, "confirmed"))
    bench.answers.tell(checkOf("answer-2", 2, "withdrawn"))
    bench.answers.tell(checkOf("answer-2", 1, "withdrawn", "other_withdrawn"))

    expect(records(bench)).toEqual([
      { candidateId: "candidate-1", answerId: "answer-1", chip: "not_confirmed", chipMs: 2_000 },
      { candidateId: "candidate-2", answerId: "answer-2", chip: "not_confirmed", chipMs: null }
    ])
    expect(states(bench)).toEqual([
      { at: 2_000, chip: "answer-1", paused: false },
      { at: 2_000, chip: null, paused: false }
    ])
    expect(bench.clock.pendingTimers).toBe(0)
  })
})

describe("suggestions, letting the work go", () => {
  test.each([
    ["at the deadline", "deadline", true, "not_ready"],
    ["when its turn went on", "superseded", true, "not_ready"],
    ["when the session stops", "stopped", true, "ended"],
    ["when the switch is turned off", "stopped", false, "off"]
  ] satisfies [string, CandidateEnd, boolean, string][])(
    "lets the work go when the candidate's signal aborts %s before the first line is confirmed: the code first, then the answer is cancelled",
    async (_when, why, on, code) => {
      const bench = openSuggestionsBench()
      const held = ask(bench, 1)
      bench.answers.tell(citationsOf("answer-1", "issue-1"))
      bench.answers.tell(lineOf("answer-1", 1, "checking"))
      const atCancel: (string | null)[] = []
      bench.answers.onCall = (call) => {
        if (call.startsWith("cancel")) atCancel.push(...codes(bench))
      }
      await reach(bench, 8_000)
      bench.on = on

      held.end(why)

      expect(atCancel).toEqual([code])
      expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "cancel answer-1 at 8000"])
      expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: code, chipMs: null }])
      expect(suggestionLines(bench)).toHaveLength(1)
      expect(bench.told).toEqual([])
    }
  )

  test("keeps the work once the first line is confirmed: the candidate's end then changes nothing", async () => {
    const bench = openSuggestionsBench()
    const held = ask(bench, 1)
    await reach(bench, 4_000)
    confirmFirstLine(bench, "answer-1")
    await reach(bench, 8_000)

    held.end("deadline")

    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0"])
    expect(bench.suggestions.state().chip?.answerId).toBe("answer-1")
    expect(codes(bench)).toEqual([null])
  })

  test("gives an answer that something else cancelled no code until its meeting's session is idle, and then ended", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)

    bench.answers.cancel("answer-1")
    const cancelled = codes(bench)
    bench.suggestions.sessionChanged(MEETING, "finishing")
    const finishing = codes(bench)
    bench.suggestions.sessionChanged(MEETING, "idle")

    expect([cancelled, finishing]).toEqual([[null], [null]])
    expect(codes(bench)).toEqual(["ended"])
  })

  test.each(["failed", "not_recorded"] as const)(
    "records an answer that ended %s before its first line was confirmed not_confirmed",
    (outcome) => {
      const bench = openSuggestionsBench()
      ask(bench, 1)

      bench.answers.tell(endOf("answer-1", outcome))

      expect(codes(bench)).toEqual(["not_confirmed"])
      expect(bench.answers.calls).toEqual(["prepare answer-1 at 0"])
    }
  )

  test("logs what fails as the work is let go at the candidate's end, rather than throw it out of the signal's listener", () => {
    const bench = openSuggestionsBench()
    const held = ask(bench, 1)
    bench.switchFails = new Error("the settings cannot be read")

    held.end("stopped")

    expect(bench.logger.records.filter(({ level }) => level === "error")).toEqual([
      {
        level: "error",
        scope: "live",
        event: "suggestion_failed",
        fields: { meetingId: MEETING, candidateId: "candidate-1", error: "Error" }
      }
    ])
  })
})

describe("suggestions, opening a chip", () => {
  test("shows the waiting answer when its chip is opened, and nothing for another id, for an answer never confirmed or for one shown already", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    bench.answers.tell(lineOf("answer-1", 1, "checking"))
    bench.answers.tell(checkOf("answer-1", 1, "not_confirmed"))
    await reach(bench, 2_000)
    ask(bench, 2, { heardAt: 1_400 })
    confirmFirstLine(bench, "answer-2")

    const opened = ["answer-9", "answer-1", "answer-2", "answer-2"].map((answerId) => bench.suggestions.open(answerId))

    expect(opened).toEqual([false, false, true, false])
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "prepare answer-2 at 2000", "reveal answer-2 at 2000"])
    expect(records(bench)).toEqual([
      { candidateId: "candidate-1", answerId: "answer-1", chip: "not_confirmed", chipMs: null },
      { candidateId: "candidate-2", answerId: "answer-2", chip: "opened", chipMs: 600 }
    ])
    expect(states(bench)).toEqual([
      { at: 2_000, chip: "answer-2", paused: false },
      { at: 2_000, chip: null, paused: false }
    ])
  })

  test("shows the answer of an offer that waits for the user to stop speaking as taken", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    await reach(bench, 1_000)
    bench.suggestions.userSpoke(MEETING)
    confirmFirstLine(bench, "answer-1")
    const timers = bench.clock.pendingTimers

    const opened = bench.suggestions.open("answer-1")

    expect(timers).toBe(1)
    expect(opened).toBe(true)
    expect(bench.clock.pendingTimers).toBe(0)
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "reveal answer-1 at 1000"])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: "taken", chipMs: null }])
    expect(bench.told).toEqual([])
  })

  test("takes the chip away when an erasure emptied its answer: erased, counting toward no pause", async () => {
    const bench = openSuggestionsBench()
    for (const n of [1, 2]) {
      await reach(bench, (n - 1) * 30_000)
      ask(bench, n)
      confirmFirstLine(bench, `answer-${n}`)
      bench.suggestions.dismiss(`answer-${n}`)
    }
    await reach(bench, 60_000)
    ask(bench, 3)
    confirmFirstLine(bench, "answer-3")
    bench.answers.empty("answer-3")

    const opened = bench.suggestions.open("answer-3")
    const afterErasure = bench.suggestions.state()
    await reach(bench, 90_000)
    ask(bench, 4)
    confirmFirstLine(bench, "answer-4")
    bench.suggestions.dismiss("answer-4")

    expect(opened).toBe(false)
    expect(afterErasure).toEqual({ chip: null, paused: false })
    expect(codes(bench)).toEqual(["dismissed", "dismissed", "erased", "dismissed"])
    expect(records(bench)[2]).toEqual({ candidateId: "candidate-3", answerId: "answer-3", chip: "erased", chipMs: 0 })
    expect(states(bench).slice(4)).toEqual([
      { at: 60_000, chip: "answer-3", paused: false },
      { at: 60_000, chip: null, paused: false },
      { at: 90_000, chip: "answer-4", paused: false },
      { at: 90_000, chip: null, paused: true }
    ])
  })
})

describe("suggestions, a press of Answer", () => {
  test("shows the prepared answer of the line a press of Answer takes while it is worked out, gives its id and records it taken: the candidate's end no longer lets it go", async () => {
    const bench = openSuggestionsBench()
    const held = ask(bench, 1, { firstSeq: 3, lastSeq: 5 })
    bench.answers.tell(citationsOf("answer-1", "issue-1"))
    bench.answers.tell(lineOf("answer-1", 1, "checking"))
    await reach(bench, 2_000)
    bench.lastHeard = 5

    const adopted = bench.suggestions.adoptHeard(MEETING)
    await reach(bench, 8_000)
    held.end("deadline")

    expect(adopted).toBe("answer-1")
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "reveal answer-1 at 2000"])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", chip: "taken", chipMs: null }])
    expect(bench.heardReads).toEqual([MEETING])
    expect(bench.told).toEqual([])
  })

  test.each([
    ["shows is opened", false, { chip: "opened", chipMs: 1_000 }, [1_000, 2_000]],
    ["waits for the user to stop speaking is taken", true, { chip: "taken", chipMs: null }, []]
  ] satisfies [string, boolean, Pick<ChipRecord, "chip" | "chipMs">, number[]][])(
    "shows the prepared answer of that line once it has ended cited, and settles its chip: one that %s",
    async (_chip, spoke, recorded, toldAt) => {
      const bench = openSuggestionsBench()
      ask(bench, 1)
      await reach(bench, 1_000)
      if (spoke) bench.suggestions.userSpoke(MEETING)
      confirmFirstLine(bench, "answer-1")
      bench.answers.tell(endOf("answer-1", "cited"))
      await reach(bench, 2_000)
      bench.lastHeard = 1

      const adopted = bench.suggestions.adoptHeard(MEETING)
      await reach(bench, 60_000)

      expect(adopted).toBe("answer-1")
      expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "reveal answer-1 at 2000"])
      expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: "answer-1", ...recorded }])
      expect(states(bench).map(({ at }) => at)).toEqual(toldAt)
      expect(bench.suggestions.state()).toEqual({ chip: null, paused: false })
      expect(bench.clock.pendingTimers).toBe(0)
    }
  )

  test("prepares nothing for a candidate of that line that is still being judged: it is taken when its ask comes", () => {
    const bench = openSuggestionsBench()
    const { candidate } = nominate(bench, 1)
    bench.lastHeard = 1

    const adopted = bench.suggestions.adoptHeard(MEETING)
    bench.suggestions.asked(candidate, "owner")

    expect(adopted).toBeUndefined()
    expect(bench.answers.calls).toEqual([])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: null, chip: "taken", chipMs: null }])
  })

  test("adopts nothing once the other side has said a later line than the candidate's, nor when it said none, and leaves the answer waiting", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1, { firstSeq: 1, lastSeq: 2 })

    bench.lastHeard = 3
    const later = bench.suggestions.adoptHeard(MEETING)
    bench.lastHeard = undefined
    const none = bench.suggestions.adoptHeard(MEETING)

    expect([later, none]).toEqual([undefined, undefined])
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0"])
    expect(codes(bench)).toEqual([null])
  })

  test.each([
    ["failed", (bench) => bench.answers.tell(endOf("answer-1", "failed"))],
    ["was cancelled at its candidate's deadline", (_bench, held) => held.end("deadline")],
    ["was cancelled by something else", (bench) => void bench.answers.cancel("answer-1")]
  ] satisfies [string, (bench: SuggestionsBench, held: HeldCandidate) => void][])(
    "adopts nothing whose answer %s, and shows none of it",
    (_how, end) => {
      const bench = openSuggestionsBench()
      const held = ask(bench, 1)
      bench.answers.tell(lineOf("answer-1", 1, "checking"))
      end(bench, held)
      const calls = [...bench.answers.calls]
      bench.lastHeard = 1

      const adopted = bench.suggestions.adoptHeard(MEETING)

      expect(adopted).toBeUndefined()
      expect(bench.answers.calls).toEqual(calls)
    }
  )

  test("adopts nothing that was shown already, by its chip or by an earlier press, and reveals it no more", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1")
    const opened = bench.suggestions.open("answer-1")
    ask(bench, 2, { firstSeq: 2, lastSeq: 2 })

    bench.lastHeard = 2
    const first = bench.suggestions.adoptHeard(MEETING)
    const again = bench.suggestions.adoptHeard(MEETING)
    bench.lastHeard = 1
    const ofTheChip = bench.suggestions.adoptHeard(MEETING)

    expect([opened, first, again, ofTheChip]).toEqual([true, "answer-2", undefined, undefined])
    expect(bench.answers.calls.filter((call) => call.startsWith("reveal"))).toEqual(["reveal answer-1 at 0", "reveal answer-2 at 0"])
    expect(codes(bench)).toEqual(["opened", "taken"])
  })

  test("shows nothing an erasure emptied, takes its chip away and records it erased, counting toward no pause", async () => {
    const bench = openSuggestionsBench()
    for (const n of [1, 2]) {
      await reach(bench, (n - 1) * 30_000)
      ask(bench, n)
      confirmFirstLine(bench, `answer-${n}`)
      bench.suggestions.dismiss(`answer-${n}`)
    }
    await reach(bench, 61_000)
    ask(bench, 3, { firstSeq: 3, lastSeq: 3, heardAt: 60_000 })
    confirmFirstLine(bench, "answer-3")
    ask(bench, 4, { firstSeq: 4, lastSeq: 4 })
    bench.answers.empty("answer-3")
    bench.answers.empty("answer-4")
    await reach(bench, 63_000)

    bench.lastHeard = 3
    const ofTheChip = bench.suggestions.adoptHeard(MEETING)
    bench.lastHeard = 4
    const neverOffered = bench.suggestions.adoptHeard(MEETING)
    await reach(bench, 91_000)
    ask(bench, 5, { firstSeq: 5, lastSeq: 5 })
    confirmFirstLine(bench, "answer-5")
    const beforeFifth = bench.suggestions.state()
    bench.suggestions.dismiss("answer-5")

    expect([ofTheChip, neverOffered]).toEqual([undefined, undefined])
    expect(records(bench).slice(2, 4)).toEqual([
      { candidateId: "candidate-3", answerId: "answer-3", chip: "erased", chipMs: 1_000 },
      { candidateId: "candidate-4", answerId: "answer-4", chip: "erased", chipMs: null }
    ])
    expect(states(bench).slice(4)).toEqual([
      { at: 61_000, chip: "answer-3", paused: false },
      { at: 63_000, chip: null, paused: false },
      { at: 91_000, chip: "answer-5", paused: false },
      { at: 91_000, chip: null, paused: true }
    ])
    expect(beforeFifth.paused).toBe(false)
  })

  test("takes the newest candidate whose lines hold that line: a turn joined to the one before holds the earlier turn's lines too", () => {
    const bench = openSuggestionsBench()
    const unfinished = ask(bench, 1, { firstSeq: 1, lastSeq: 1 })
    unfinished.end("superseded")
    ask(bench, 2, { firstSeq: 1, lastSeq: 3, joined: true })
    bench.lastHeard = 1

    const adopted = bench.suggestions.adoptHeard(MEETING)

    expect(adopted).toBe("answer-2")
    expect(codes(bench)).toEqual(["not_ready", "taken"])
  })

  test("reads nothing of the store while no candidate of the meeting is held: none was judged in it, or its session is over", () => {
    const bench = openSuggestionsBench()
    bench.lastHeard = 1

    const adopted = [bench.suggestions.adoptHeard(MEETING)]
    nominate(bench, 1, { meetingId: OTHER_MEETING })
    adopted.push(bench.suggestions.adoptHeard(MEETING))
    const readsBefore = [...bench.heardReads]
    nominate(bench, 2)
    adopted.push(bench.suggestions.adoptHeard(MEETING))
    bench.suggestions.sessionChanged(MEETING, "idle")
    adopted.push(bench.suggestions.adoptHeard(MEETING))

    expect(adopted).toEqual([undefined, undefined, undefined, undefined])
    expect(readsBefore).toEqual([])
    expect(bench.heardReads).toEqual([MEETING])
  })
})

describe("suggestions, the meeting's session", () => {
  test("lets the chip go when the session pauses, and settles ended an answer whose first line is confirmed while the meeting is not live", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    ask(bench, 2)
    confirmFirstLine(bench, "answer-1")
    await reach(bench, 5_000)

    bench.suggestions.sessionChanged(MEETING, "paused")
    confirmFirstLine(bench, "answer-2")
    const paused = codes(bench)
    bench.suggestions.sessionChanged(MEETING, "live")
    await reach(bench, 30_000)
    ask(bench, 3)
    confirmFirstLine(bench, "answer-3")

    expect(paused).toEqual(["ended", "ended"])
    expect(records(bench)[0]).toEqual({ candidateId: "candidate-1", answerId: "answer-1", chip: "ended", chipMs: 0 })
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 5_000, chip: null, paused: false },
      { at: 30_000, chip: "answer-3", paused: false }
    ])
  })

  test("settles every open ask ended and erases what was prepared and never shown once the meeting's session is idle, once, and not for a meeting where nothing was prepared", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1")
    bench.suggestions.open("answer-1")
    ask(bench, 2)
    nominate(bench, 3)
    await reach(bench, 9_000)

    bench.suggestions.sessionChanged(MEETING, "finishing")
    const finishing = codes(bench)
    bench.suggestions.sessionChanged(MEETING, "idle")
    bench.suggestions.sessionChanged(MEETING, "idle")
    bench.suggestions.sessionChanged(OTHER_MEETING, "live")
    nominate(bench, 4, { meetingId: OTHER_MEETING })
    bench.suggestions.sessionChanged(OTHER_MEETING, "idle")

    expect(finishing).toEqual(["opened", null, null])
    expect(records(bench)).toEqual([
      { candidateId: "candidate-1", answerId: "answer-1", chip: "opened", chipMs: 0 },
      { candidateId: "candidate-2", answerId: null, chip: "ended", chipMs: null },
      { candidateId: "candidate-3", answerId: null, chip: null, chipMs: null }
    ])
    expect(codes(bench, OTHER_MEETING)).toEqual([null])
    expect(bench.answers.calls).toEqual([
      "prepare answer-1 at 0",
      "reveal answer-1 at 0",
      "prepare answer-2 at 0",
      "eraseUnshown meeting-1 at 9000"
    ])
  })

  test("forgets a meeting's asks when a candidate of another meeting comes, settling those still open ended", () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    ask(bench, 2)
    confirmFirstLine(bench, "answer-2")
    nominate(bench, 3)

    bench.suggestions.sessionChanged(OTHER_MEETING, "live")
    nominate(bench, 4, { meetingId: OTHER_MEETING })
    const opened = bench.suggestions.open("answer-2")
    bench.answers.tell(citationsOf("answer-1", "issue-1"))
    bench.answers.tell(lineOf("answer-1", 1, "confirmed"))

    expect(opened).toBe(false)
    expect(records(bench)).toEqual([
      { candidateId: "candidate-1", answerId: "answer-1", chip: "ended", chipMs: null },
      { candidateId: "candidate-2", answerId: "answer-2", chip: "ended", chipMs: 0 },
      { candidateId: "candidate-3", answerId: null, chip: null, chipMs: null }
    ])
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-2", paused: false },
      { at: 0, chip: null, paused: false }
    ])
    expect(bench.answers.calls).toEqual(["prepare answer-1 at 0", "prepare answer-2 at 0"])
  })
})

describe("suggestions, the record and the log", () => {
  test("logs each code once with ids, codes and numbers, and writes and logs no word of what was said", async () => {
    const bench = openSuggestionsBench()
    ask(bench, 1)
    await reach(bench, 1_200)
    confirmFirstLine(bench, "answer-1")
    bench.suggestions.open("answer-1")
    await reach(bench, 2_000)
    ask(bench, 2)
    bench.answers.tell(lineOf("answer-2", 1, "checking"))
    bench.answers.tell(checkOf("answer-2", 1, "not_confirmed"))
    bench.answers.tell(endOf("answer-2", "partial"))
    await reach(bench, 3_000)
    const third = ask(bench, 3)
    ask(bench, 4)
    await reach(bench, 11_000)
    third.end("deadline")
    bench.suggestions.sessionChanged(MEETING, "idle")

    expect(suggestionLines(bench)).toEqual([
      { meetingId: MEETING, candidateId: "candidate-1", answerId: "answer-1", chip: "opened", chipMs: 1_200 },
      { meetingId: MEETING, candidateId: "candidate-2", answerId: "answer-2", chip: "not_confirmed", chipMs: null },
      { meetingId: MEETING, candidateId: "candidate-3", answerId: "answer-3", chip: "not_ready", chipMs: null },
      { meetingId: MEETING, candidateId: "candidate-4", answerId: "answer-4", chip: "ended", chipMs: null }
    ])
    expect(bench.logger.records.filter(({ event }) => event !== "suggestion")).toEqual([])
    assertNoContent(bench)
  })

  test("logs a record it cannot write as not recorded, and goes on as it was", () => {
    const bench = openSuggestionsBench()
    bench.db.exec("CREATE TRIGGER refuse_records BEFORE UPDATE ON question_candidate BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    ask(bench, 1)
    confirmFirstLine(bench, "answer-1")

    const opened = bench.suggestions.open("answer-1")

    expect(opened).toBe(true)
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 0, chip: null, paused: false }
    ])
    expect(records(bench)).toEqual([{ candidateId: "candidate-1", answerId: null, chip: null, chipMs: null }])
    const notRecorded = { meetingId: MEETING, candidateId: "candidate-1", error: "Error", code: "ERR_SQLITE_ERROR" }
    expect(bench.logger.records).toEqual([
      { level: "error", scope: "live", event: "suggestion_not_recorded", fields: notRecorded },
      { level: "error", scope: "live", event: "suggestion_not_recorded", fields: notRecorded },
      {
        level: "info",
        scope: "live",
        event: "suggestion",
        fields: { meetingId: MEETING, candidateId: "candidate-1", answerId: "answer-1", chip: "opened", chipMs: 0 }
      }
    ])
  })
})
