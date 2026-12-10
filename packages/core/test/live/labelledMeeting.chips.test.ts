import { describe, expect, onTestFinished, test } from "vitest"
import type { ChipState } from "../../src/live/questions/chips"
import { createSuggestions, type Suggestions } from "../../src/live/questions/suggestions"
import { CHIP_OUTCOMES, meetingChips, type ChipOutcome } from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import {
  answerAsLabelled,
  labels,
  OPEN_STANDING,
  recording,
  replayed,
  standInAnswers,
  turnHeard,
  turnsOf,
  type Recorded,
  type Replay,
  type StandInAnswers
} from "./questions/support"
import { openBench } from "./support"

/** A state the chips told, and when, on the monotonic clock. */
interface Told {
  at: number
  state: ChipState
}

/** The labelled meeting as it was replayed with chips, and what the chips told and were told. */
interface ChipsReplay {
  replay: Replay
  answers: StandInAnswers
  /** What the suggestions logged. */
  logger: MemoryLogger
  /** Each state the chips told, in order. */
  told: Told[]
  /** When each of the user's words that is no echo was told to the suggestions. */
  spoke: number[]
}

/**
 * Replays the labelled meeting with the real suggestions as what the watch hands its candidates to, over the stand-in's answers
 * worked out as the labels say. Each chip is opened, or dismissed, on the turn of the event loop after it shows.
 */
async function replayedWithChips(each: "open" | "dismiss", events: readonly Recorded[] = recording()): Promise<ChipsReplay> {
  const bench = openBench()
  const { clock } = bench
  // A log of their own: the bench's is checked for the word "budget", which is one of the store's codes too.
  const logger = new MemoryLogger()
  onTestFinished(() => assertNoWordSaid(logger, bench.spoken))
  const answers = standInAnswers(bench.db, clock)
  answerAsLabelled(answers, clock, turnsOf(events), labels())
  const told: Told[] = []
  const spoke: number[] = []
  let showing: string | null = null
  const suggestions: Suggestions = createSuggestions({
    db: bench.db,
    clock,
    logger,
    answers,
    budget: OPEN_STANDING,
    enabled: () => true,
    heardSeq: () => undefined,
    tell(state) {
      told.push({ at: clock.monotonic(), state })
      const shown = state.chip?.answerId ?? null
      if (shown !== null && shown !== showing)
        void clock.turn().then(() => (each === "open" ? suggestions.open(shown) : suggestions.dismiss(shown)))
      showing = shown
    }
  })
  // As the core's session hands them on: only the user's own words hold a chip back, never an echo, and every state is told.
  bench.onEmit = (event) => {
    if (event.type === "transcript" && event.channel === "microphone" && !event.echo) {
      spoke.push(clock.monotonic())
      suggestions.userSpoke(event.meetingId)
    } else if (event.type === "state") {
      suggestions.sessionChanged(event.meetingId, event.state)
    }
  }
  return { replay: await replayed({ bench, events, listener: suggestions }), answers, logger, told, spoke }
}

/** Throws when a line the suggestions logged holds a word of four letters or more that was said, or a code that is none of the store's. */
function assertNoWordSaid(logger: MemoryLogger, said: Iterable<string>): void {
  const words = [...new Set([...said].flatMap((text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((word) => word.length >= 4)
  const lines = logger.records.map(({ scope, event, fields: { chip, ...fields } }) => {
    if (chip !== undefined && !CHIP_OUTCOMES.some((code) => code === chip))
      throw new Error("a line of the log has a code the store has not")
    return JSON.stringify([scope, event, fields]).toLowerCase()
  })
  const held = words.filter((word) => lines.some((line) => line.includes(word)))
  if (held.length > 0) throw new Error(`the suggestions' log holds ${held.length} words that were said`)
}

/** What came of each candidate's chip, by its turn, in the order the candidates were stored: its code, and how long it took to show. */
function chipsOf({ replay }: ChipsReplay): [turn: string, chip: ChipOutcome | null, chipMs: number | null][] {
  return replay.records.map(({ id, meetingId, turn }) => {
    const record = meetingChips(replay.bench.db, meetingId).find(({ candidateId }) => candidateId === id)
    return [turn, record?.chip ?? null, record?.chipMs ?? null]
  })
}

/** Each chip that showed, as the turn whose line it showed and when. */
function chipsShown({ replay, told }: ChipsReplay): string[] {
  const shown: string[] = []
  let showing: string | null = null
  for (const { at, state } of told) {
    if (state.chip !== null && state.chip.answerId !== showing) shown.push(`${turnHeard(replay.turns, state.chip.heard).name} at ${at}`)
    showing = state.chip?.answerId ?? null
  }
  return shown
}

/** Each answer the stand-in was asked to prepare, as the turn whose question it was and when. */
function preparedFor({ replay, answers }: ChipsReplay): string[] {
  return answers.calls.flatMap((call) => {
    const [, answerId, at] = /^prepare (\S+) at (\d+)$/.exec(call) ?? []
    const question = answerId === undefined ? undefined : answers.prepared.get(answerId)?.question
    return question === undefined ? [] : [`${turnHeard(replay.turns, question).name} at ${at}`]
  })
}

/** Each ask the classifier's reply handed on, as its turn and when. */
function askedAt({ replay }: ChipsReplay): string[] {
  return replay.notes.flatMap((note) => {
    const [, turn, at] = /^(\S+) asked \S+ at (\d+)$/.exec(note) ?? []
    return turn === undefined ? [] : [`${turn} at ${at}`]
  })
}

/** The labels of the turns whose lines the chips showed. */
function labelsShown({ replay, told }: ChipsReplay): Set<string | undefined> {
  const labelled = labels()
  const turnsShown = told.flatMap(({ state }) => (state.chip === null ? [] : [turnHeard(replay.turns, state.chip.heard)]))
  return new Set(turnsShown.map(({ endMs }) => labelled.find(({ turnEndMs }) => turnEndMs === endMs)?.label))
}

describe("the labelled meeting, replayed with chips on a fake clock", () => {
  test("with each chip opened as it appears, shows chips only on asks the records answer, cools the topic that had one, and prepares no more than twelve answers", async () => {
    const chips = await replayedWithChips("open")
    const prepared = preparedFor(chips)

    // The first is the billing migration's owner, 1,000 ms after its ask, 1,300 ms after the session took its turn's end.
    expect(prepared[0]).toBe("migrationOwner at 9150")
    expect(chipsShown(chips)).toEqual(["migrationOwner at 10150", "thirtyMinutes at 45250", "sixtyWords at 129950", "ask3 at 180300"])
    expect(labelsShown(chips)).toEqual(new Set(["answerable"]))
    // The user's three lines, each told once the echo filter has held it a second: none within 1,500 ms before a chip.
    expect(chips.spoke).toEqual([6_400, 13_800, 74_600])
    expect(chipsOf(chips)).toEqual([
      ["migrationOwner", "opened", 1_300],
      ["whoOwnsEng102Now", "gap", null],
      ["raining", null, null],
      ["cutoverWindow", null, null],
      ["thirtyMinutes", "opened", 1_300],
      ["halfAnHour", "topic", null],
      ["webhookRetries", "gap", null],
      ["whoReviewed", null, null],
      ["whoWroteThe", null, null],
      ["migrationDesign", "topic", null],
      ["budgetFor", null, null],
      ["wholeMigration", "topic", null],
      ["sixtyWords", "opened", 1_300],
      ["sixtyOneWords", "gap", null],
      ["dualWriteRun", "gap", null],
      ["ask1", "topic", null],
      ["ask2", "topic", null],
      ["ask3", "opened", 1_300],
      ["ask4", "gap", null],
      ["ask5", "gap", null],
      ["ask6", "not_confirmed", null],
      ["ask7", "budget", null],
      ["ask8", "budget", null],
      ["ask9", "budget", null],
      ["ask10", "budget", null],
      ["ask11", "budget", null],
      ["ask12", "budget", null],
      ["ask13", null, null],
      ["ask14", "budget", null]
    ])
    // Each names the billing migration, whose topic the first chip cools for ten minutes: nothing is prepared for them.
    expect(prepared.filter((one) => /^(migrationDesign|wholeMigration|ask1|ask2) /.test(one))).toEqual([])
    // Twelve prepared, the last for the sixth of the burst; the first ask after it is the hour's budget's.
    expect(prepared).toHaveLength(12)
    expect(prepared.at(-1)).toBe("ask6 at 192800")
    const asks = askedAt(chips)
    expect(asks[asks.indexOf("ask6 at 192800") + 1]).toBe("ask7 at 197300")
  })

  test("with each chip dismissed as it appears, pauses chips once three in a row were dismissed, and prepares nothing for an ask after that", async () => {
    const chips = await replayedWithChips("dismiss")
    const { told, replay } = chips
    const fromPause = told.slice(told.findIndex(({ state }) => state.paused))
    const pausedAfter = ["sixtyOneWords", "dualWriteRun", ...Array.from({ length: 12 }, (_value, index) => `ask${index + 1}`)]

    expect(chipsShown(chips)).toEqual(["migrationOwner at 10150", "thirtyMinutes at 45250", "sixtyWords at 129950"])
    expect(chipsOf(chips)).toEqual([
      ["migrationOwner", "dismissed", 1_300],
      ["whoOwnsEng102Now", "gap", null],
      ["raining", null, null],
      ["cutoverWindow", null, null],
      ["thirtyMinutes", "dismissed", 1_300],
      ["halfAnHour", "topic", null],
      ["webhookRetries", "gap", null],
      ["whoReviewed", null, null],
      ["whoWroteThe", null, null],
      ["migrationDesign", "topic", null],
      ["budgetFor", null, null],
      ["wholeMigration", "topic", null],
      ["sixtyWords", "dismissed", 1_300],
      ...pausedAfter.map((turn): [string, ChipOutcome, null] => [turn, "paused", null]),
      ["ask13", null, null],
      ["ask14", "paused", null]
    ])
    // From the third dismissal to the meeting's end, the chips are told as paused, and none shows.
    expect(fromPause[0]).toEqual({ at: 129_950, state: { chip: null, paused: true } })
    expect(fromPause.filter(({ state }) => !state.paused || state.chip !== null)).toEqual([])
    expect(chips.logger.records.filter(({ event }) => event === "suggestions_paused").map(({ fields }) => fields)).toEqual([
      { pauseMs: 600_000 }
    ])
    expect(preparedFor(chips).map((one) => one.split(" ")[0])).toEqual([
      "migrationOwner",
      "whoOwnsEng102Now",
      "thirtyMinutes",
      "halfAnHour",
      "webhookRetries",
      "sixtyWords"
    ])
    // The thirteenth of the burst was never asked about: the classifier's minute had no call left for it.
    expect(replay.records.find(({ turn }) => turn === "ask13")).toMatchObject({ outcome: "rationed", verdict: null })
  })

  test("never holds an answer's work while the user speaks: only the chip waits, 1,500 ms after the user's last word", async () => {
    // The user says a line of their own while the classifier is asked about the other side's long question.
    const said: Recorded[] = [
      { atMs: 128_700, kind: "partial", channel: "microphone", text: "Let me find", startMs: 128_300, endMs: 128_650 },
      { atMs: 128_900, kind: "final", channel: "microphone", text: "Let me find the okapi census sheet.", startMs: 128_300, endMs: 128_850 }
    ]
    const chips = await replayedWithChips(
      "open",
      [...recording(), ...said].toSorted((a, b) => a.atMs - b.atMs)
    )

    // Its words in progress are told as they come, and its line once the echo filter has held it a second.
    expect(chips.spoke.filter((at) => at >= 128_700)).toEqual([128_700, 129_900])
    expect(preparedFor(chips)).toContain("sixtyWords at 128950")
    expect(chipsShown(chips)).toContain(`sixtyWords at ${129_900 + 1_500}`)
    expect(chipsShown(chips)).not.toContain("sixtyWords at 129950")
    expect(chipsOf(chips).find(([turn]) => turn === "sixtyWords")).toEqual(["sixtyWords", "opened", 2_750])
    // Every answer was prepared at the moment the classifier's reply handed its ask on.
    expect(askedAt(chips)).toEqual(expect.arrayContaining(preparedFor(chips)))
    expect(preparedFor(chips)).toHaveLength(12)
  })
})
