import { describe, expect, test } from "vitest"
import type { LogFields } from "../../../src/platform/logger"
import { calls } from "../../models/support"
import {
  endTurn,
  heard,
  MEETING,
  messages,
  openMeeting,
  openWatchBench,
  records,
  say,
  turnOf,
  verdict,
  wait,
  type WatchBench
} from "./support"

/** A question of the other side that breaks off with no end mark, the rest of it, and the two as one. */
const BROKEN_OFF = "Is the okapi census"
const REST = "still due on Friday?"
const WHOLE = `${BROKEN_OFF} ${REST}`
/** A question of the other side that is a candidate of its own. */
const SIGN_OFF = "Who signed off the heron rollout plan?"

/** Moves the clock to `atMs`, letting what is due on the way go on: a test moves it to each moment a reply is scripted for. */
async function until(bench: WatchBench, atMs: number): Promise<void> {
  await wait(bench, atMs - bench.clock.monotonic())
}

/** Words numbered from `from` to `to`, one space between each. */
function counted(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_word, index) => `w${from + index}`).join(" ")
}

/** The fields of each `candidate` line the watch logged for one candidate, in order. */
function loggedFor(bench: WatchBench, candidateId: string | undefined): LogFields[] {
  return bench.logger.records
    .filter(({ event, fields }) => event === "candidate" && fields.candidateId === candidateId)
    .map(({ fields }) => fields)
}

/**
 * The other side breaks off a question and goes on `gapMs` after its turn's end, which is taken 2,000 ms late so that the next
 * line, stored 3,000 ms after it begins, still finds the classifier's call on the question under way.
 */
async function goesOnAfter(gapMs: number): Promise<WatchBench> {
  const bench = openWatchBench()
  bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).replyAlways([verdict("ask", "date")])
  await until(bench, 1_000)
  say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
  await until(bench, 3_000)
  endTurn(bench, "system", 1_000)
  const startMs = 1_000 + gapMs
  await until(bench, startMs + 3_000)
  say(bench, "system", REST, { startMs, endMs: startMs + 2_400 })
  endTurn(bench, "system", startMs + 2_400)
  await until(bench, 5_400)
  return bench
}

/**
 * The other side breaks off a question, the classifier says `said` of it `verdictMs` after its end, and the next line begins `gapMs`
 * after that end, yet is stored at 1,000 ms and its turn ends at 2,000 on the clock, as in a replay sent faster than it was said.
 */
async function breaksOff(gapMs: number, verdictMs: number, said = "unfinished"): Promise<WatchBench> {
  const bench = openWatchBench()
  bench.models.openai.reply([{ pauseMs: verdictMs }, verdict(said, "other")]).replyAlways([verdict("ask", "date")])
  say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
  endTurn(bench, "system", 1_000)
  // The clock stops at each moment the verdict may come.
  await until(bench, 300)
  await until(bench, 1_000)
  say(bench, "system", REST, { startMs: 1_000 + gapMs, endMs: 2_000 + gapMs })
  await until(bench, 1_500)
  await until(bench, 2_000)
  endTurn(bench, "system", 2_000 + gapMs)
  await bench.clock.turn()
  return bench
}

describe("the watch for questions, when the other side goes on at once", () => {
  test("joins a turn with no end mark to the next when that begins 1,199 ms after its end, and not at 1,200", async () => {
    // Either way the next line is stored 3,000 ms after it begins: the gap is where it begins, not when it is stored.
    const joined = await goesOnAfter(1_199)
    const apart = await goesOnAfter(1_200)

    const [first, second] = joined.candidates.map(({ id }) => id)
    expect(heard(joined)).toEqual([BROKEN_OFF, WHOLE])
    expect(joined.told).toEqual(["nominated 1 at 3000", "ended 1 superseded at 5199", "nominated 2 at 5199", "asked 2 date at 5199"])
    expect(records(joined)).toMatchObject([
      {
        id: first,
        firstSeq: 1,
        lastSeq: 1,
        turnEndMs: 1_000,
        joined: false,
        outcome: "superseded",
        verdict: null,
        kind: null,
        classifyMs: null
      },
      { id: second, firstSeq: 1, lastSeq: 2, turnEndMs: 4_599, words: 8, mark: true, joined: true, outcome: "judged", verdict: "ask" }
    ])
    expect(joined.candidates[1]).toMatchObject({ text: WHOLE, firstSeq: 1, lastSeq: 2, joined: true })
    expect(calls(joined.models.db).map(({ outcome, purposeRef }) => [outcome, purposeRef])).toEqual([
      ["cancelled", first],
      ["ok", second]
    ])
    expect(heard(apart)).toEqual([BROKEN_OFF, REST])
    expect(apart.told).toEqual(["nominated 1 at 3000", "nominated 2 at 5200", "asked 2 date at 5200", "asked 1 owner at 5400"])
    expect(records(apart)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 2_400 },
      { firstSeq: 2, lastSeq: 2, turnEndMs: 4_600, joined: false, outcome: "judged", verdict: "ask", kind: "date" }
    ])
  })

  test("joins a turn with no end mark to a line that begins before the turn's end, as a client's own times may place it", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).replyAlways([verdict("ask", "date")])

    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 2_000)
    await until(bench, 500)
    say(bench, "system", REST, { startMs: 1_900, endMs: 2_600 })
    endTurn(bench, "system", 2_600)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([BROKEN_OFF, WHOLE])
    expect(bench.told).toEqual(["nominated 1 at 0", "ended 1 superseded at 500", "nominated 2 at 500", "asked 2 date at 500"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, outcome: "superseded" },
      { firstSeq: 1, lastSeq: 2, turnEndMs: 2_600, joined: true, outcome: "judged" }
    ])
  })

  test.each([
    ["a full stop", "."],
    ["a question mark", "?"],
    ["an exclamation mark", "!"]
  ])("never joins a turn that ends in %s to the next, even one that begins as the turn ends", async (_mark, mark) => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "date")]).replyAlways([verdict("ask", "owner")])
    const ended = `${BROKEN_OFF} still due on Friday${mark}`

    await until(bench, 1_000)
    say(bench, "system", ended, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 3_000)
    say(bench, "system", SIGN_OFF, { startMs: 1_000, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await until(bench, 3_400)

    expect(heard(bench)).toEqual([ended, SIGN_OFF])
    expect(bench.told).toEqual(["nominated 1 at 1000", "nominated 2 at 3000", "asked 2 owner at 3000", "asked 1 date at 3400"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, outcome: "judged", verdict: "ask" },
      { firstSeq: 2, lastSeq: 2, joined: false, outcome: "judged", verdict: "ask" }
    ])
  })

  test('joins a turn that was no candidate: "So who owns" and, 800 ms after its end, "the billing migration now?" make one', async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("ask", "owner")])

    await until(bench, 1_000)
    say(bench, "system", "So who owns", { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 3_000)
    say(bench, "system", "the billing migration now?", { startMs: 1_800, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual(["So who owns the billing migration now?"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 2, turnEndMs: 3_000, words: 6, shape: "wh", mark: true, joined: true, outcome: "judged" }
    ])
    expect(bench.told).toEqual(["nominated 1 at 3000", "asked 1 owner at 3000"])
  })

  test("never joins on the microphone's lines: the user going on at once ends no work, and the user's turn is joined to none", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).replyAlways([verdict("no", "other")])

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 2_000)
    say(bench, "microphone", "So who owns", { startMs: 1_000, endMs: 2_000 })
    endTurn(bench, "microphone", 2_000)
    await until(bench, 3_400)
    // It begins 500 ms after the user's turn ended, and 1,500 ms after the other side's.
    say(bench, "system", "the billing migration now?", { startMs: 2_500, endMs: 3_400 })
    endTurn(bench, "system", 3_400)
    await bench.clock.turn()

    expect(bench.told).toEqual(["nominated 1 at 1000", "asked 1 owner at 3400", "nominated 2 at 3400", "ended 2 declined at 3400"])
    expect(messages(bench).at(-1)).toBe(
      ["<before>", `Them: ${BROKEN_OFF}`, "You: So who owns", "</before>", "<heard>the billing migration now?</heard>"].join("\n")
    )
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, outcome: "judged", verdict: "ask" },
      { firstSeq: 3, lastSeq: 3, joined: false, outcome: "judged", verdict: "no" }
    ])
  })

  test("supersedes an ask handed on before the next line: its work ends, and its record keeps the ask and is logged again", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")]).replyAlways([verdict("ask", "date")])

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 1_300)
    await until(bench, 3_000)
    say(bench, "system", REST, { startMs: 2_199, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await bench.clock.turn()

    const [first, second] = records(bench)
    const read = { words: 4, shape: "yes_no", mark: false, names: 0, joined: false }
    expect(bench.told).toEqual([
      "nominated 1 at 1000",
      "asked 1 owner at 1300",
      "ended 1 superseded at 3000",
      "nominated 2 at 3000",
      "asked 2 date at 3000"
    ])
    expect(first).toMatchObject({ outcome: "superseded", verdict: "ask", kind: "owner", classifyMs: 300, joined: false })
    expect(second).toMatchObject({ firstSeq: 1, lastSeq: 2, joined: true, outcome: "judged", verdict: "ask", kind: "date" })
    expect(loggedFor(bench, first?.id)).toEqual([
      { meetingId: MEETING, candidateId: first?.id, outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300, ...read },
      { meetingId: MEETING, candidateId: first?.id, outcome: "superseded", verdict: "ask", kind: "owner", classifyMs: 300, ...read }
    ])
    expect(loggedFor(bench, second?.id)).toMatchObject([{ outcome: "judged", words: 8, joined: true }])
  })

  test("carries on the text of a turn whose classifier said no, and leaves its record as it was", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("no", "other")]).replyAlways([verdict("ask", "date")])

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 1_300)
    await until(bench, 3_000)
    say(bench, "system", REST, { startMs: 2_199, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await bench.clock.turn()

    const [declined, joined] = records(bench)
    expect(bench.told).toEqual(["nominated 1 at 1000", "ended 1 declined at 1300", "nominated 2 at 3000", "asked 2 date at 3000"])
    expect(declined).toMatchObject({ outcome: "judged", verdict: "no", classifyMs: 300, joined: false })
    expect(joined).toMatchObject({ firstSeq: 1, lastSeq: 2, joined: true, outcome: "judged", verdict: "ask" })
    expect(heard(bench)).toEqual([BROKEN_OFF, WHOLE])
    expect(loggedFor(bench, declined?.id)).toMatchObject([{ outcome: "judged", verdict: "no" }])
  })

  test("carries on the text of a turn rationed for the calls of the last minute, and leaves its record as it was", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])

    for (let ticket = 1; ticket <= 12; ticket += 1) turnOf(bench, `Who owns heron ticket ${ticket} now?`)
    await until(bench, 58_000)
    say(bench, "system", BROKEN_OFF, { startMs: 57_000, endMs: 58_000 })
    endTurn(bench, "system", 58_000)
    // The calls at 0 count no more at 60,000 ms.
    await until(bench, 60_000)
    say(bench, "system", REST, { startMs: 59_199, endMs: 60_000 })
    endTurn(bench, "system", 60_000)
    await bench.clock.turn()

    const [rationed, joined] = records(bench).slice(-2)
    expect(rationed).toMatchObject({ firstSeq: 13, lastSeq: 13, joined: false, outcome: "rationed" })
    expect(joined).toMatchObject({ firstSeq: 13, lastSeq: 14, joined: true, outcome: "judged", verdict: "no" })
    expect(heard(bench).at(-1)).toBe(WHOLE)
    expect(loggedFor(bench, rationed?.id)).toMatchObject([{ outcome: "rationed" }])
  })

  test.each([
    ["went on at once", 1_199, verdict("no", "other")],
    ["was called unfinished", 5_000, verdict("unfinished", "other")]
  ])("shows a turn joined to one that %s the lines before that one, and none of the text it judges", async (_how, gapMs, reply) => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, reply]).replyAlways([verdict("ask", "date")])

    await until(bench, 500)
    say(bench, "system", "Morning, all.", { startMs: 0, endMs: 500 })
    endTurn(bench, "system", 500)
    await until(bench, 1_000)
    say(bench, "microphone", "Morning to you.", { startMs: 600, endMs: 1_000 })
    endTurn(bench, "microphone", 1_000)
    await until(bench, 2_000)
    say(bench, "system", BROKEN_OFF, { startMs: 1_000, endMs: 2_000 })
    endTurn(bench, "system", 2_000)
    await until(bench, 2_300)
    say(bench, "microphone", "Sorry, go on.", { startMs: 2_000, endMs: 2_300 })
    endTurn(bench, "microphone", 2_300)
    const startMs = 2_000 + gapMs
    await until(bench, startMs + 500)
    say(bench, "system", REST, { startMs, endMs: startMs + 500 })
    endTurn(bench, "system", startMs + 500)
    await bench.clock.turn()

    const before = ["<before>", "Them: Morning, all.", "You: Morning to you.", "</before>"]
    expect(messages(bench)).toEqual([
      [...before, `<heard>${BROKEN_OFF}</heard>`].join("\n"),
      [...before, `<heard>${WHOLE}</heard>`].join("\n")
    ])
    // The user's line said between the two is numbered between them.
    expect(records(bench)).toMatchObject([
      { firstSeq: 3, lastSeq: 3, joined: false },
      { firstSeq: 3, lastSeq: 5, joined: true }
    ])
  })

  test("cuts a joined text to its last 60 words, and still begins its record at the first line of the turn carried on", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("ask", "owner")])
    const asked = "so then who is doing the heron export right now?"

    await until(bench, 1_000)
    say(bench, "system", counted(1, 10), { startMs: 0, endMs: 300 })
    say(bench, "system", counted(11, 60), { startMs: 300, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 2_000)
    say(bench, "system", asked, { startMs: 1_500, endMs: 2_000 })
    endTurn(bench, "system", 2_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([`${counted(11, 60)} ${asked}`])
    expect(records(bench)).toMatchObject([{ firstSeq: 1, lastSeq: 3, words: 60, mark: true, joined: true }])
  })
})

describe("the watch for questions, when a turn breaks off", () => {
  test.each([
    ["before the next line is stored", 300],
    ["once the next line is stored, before its turn ends", 1_500]
  ])(
    "joins a turn called unfinished to the next when that begins 9,999 ms after its end, and not at 10,000, with the verdict %s",
    async (_when, verdictMs) => {
      const joined = await breaksOff(9_999, verdictMs)
      const apart = await breaksOff(10_000, verdictMs)

      expect(heard(joined)).toEqual([BROKEN_OFF, WHOLE])
      expect(joined.told).toEqual(["nominated 1 at 0", `ended 1 declined at ${verdictMs}`, "nominated 2 at 2000", "asked 2 date at 2000"])
      expect(records(joined)).toMatchObject([
        { firstSeq: 1, lastSeq: 1, joined: false, outcome: "judged", verdict: "unfinished", classifyMs: verdictMs },
        { firstSeq: 1, lastSeq: 2, turnEndMs: 11_999, joined: true, outcome: "judged", verdict: "ask" }
      ])
      expect(heard(apart)).toEqual([BROKEN_OFF, REST])
      expect(records(apart)).toMatchObject([
        { firstSeq: 1, lastSeq: 1, joined: false, verdict: "unfinished" },
        { firstSeq: 2, lastSeq: 2, turnEndMs: 12_000, joined: false, outcome: "judged", verdict: "ask" }
      ])
    }
  )

  test("joins a turn called unfinished, though it ends in a full stop, to a line that begins before the turn's end", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("unfinished", "other")]).replyAlways([verdict("ask", "date")])
    const withFullStop = `${BROKEN_OFF}.`

    say(bench, "system", withFullStop, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 2_000)
    await until(bench, 500)
    say(bench, "system", REST, { startMs: 1_900, endMs: 2_600 })
    endTurn(bench, "system", 2_600)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([withFullStop, `${withFullStop} ${REST}`])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, verdict: "unfinished" },
      { firstSeq: 1, lastSeq: 2, turnEndMs: 2_600, joined: true, outcome: "judged", verdict: "ask" }
    ])
  })

  test("carries no turn the classifier called unfinished into a turn that ended before the verdict came", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_000 }, verdict("unfinished", "other")]).replyAlways([verdict("ask", "date")])

    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 1_000)
    say(bench, "system", REST, { startMs: 6_000, endMs: 7_000 })
    endTurn(bench, "system", 7_000)
    await until(bench, 2_000)

    expect(heard(bench)).toEqual([BROKEN_OFF, REST])
    expect(bench.told).toEqual(["nominated 1 at 0", "nominated 2 at 1000", "asked 2 date at 1000", "ended 1 declined at 2000"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, verdict: "unfinished" },
      { firstSeq: 2, lastSeq: 2, joined: false }
    ])
  })

  test("carries a turn called unfinished into the turn that waits on that verdict alone, never into one that waits on another", async () => {
    const bench = openWatchBench()
    bench.models.openai
      .reply([{ pauseMs: 2_000 }, verdict("unfinished", "other")])
      .reply([{ pauseMs: 2_400 }, verdict("no", "other")])
      .replyAlways([verdict("ask", "date")])

    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 500)
    // Each line begins 1,500 ms after the turn before it ends: its turn waits on the verdict on that turn.
    say(bench, "system", SIGN_OFF, { startMs: 2_500, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await until(bench, 1_000)
    say(bench, "system", REST, { startMs: 4_500, endMs: 5_000 })
    // The first turn is called unfinished while the third waits on the second's verdict.
    await until(bench, 2_000)
    endTurn(bench, "system", 5_000)
    await until(bench, 2_900)

    expect(heard(bench)).toEqual([BROKEN_OFF, SIGN_OFF, REST])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, verdict: "unfinished", classifyMs: 2_000 },
      { firstSeq: 2, lastSeq: 2, joined: false, verdict: "no", classifyMs: 2_400 },
      { firstSeq: 3, lastSeq: 3, joined: false, verdict: "ask" }
    ])
  })

  test.each(["no", "ask"])(
    "carries on no turn the classifier calls %s once the next line is stored, before its turn ends",
    async (said) => {
      const bench = await breaksOff(5_000, 1_500, said)

      expect(heard(bench)).toEqual([BROKEN_OFF, REST])
      expect(records(bench)).toMatchObject([
        { firstSeq: 1, lastSeq: 1, verdict: said },
        { firstSeq: 2, lastSeq: 2, joined: false }
      ])
    }
  )

  test("joins an unfinished turn once: a joined text the classifier calls unfinished again is not carried on", async () => {
    const bench = openWatchBench()
    bench.models.openai
      .reply([{ pauseMs: 300 }, verdict("unfinished", "other")])
      .reply([{ pauseMs: 300 }, verdict("unfinished", "other")])
      .replyAlways([verdict("ask", "date")])

    await until(bench, 1_000)
    say(bench, "system", "Who signed off the", { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 1_300)
    await until(bench, 6_000)
    say(bench, "system", "heron rollout plan for", { startMs: 5_000, endMs: 6_000 })
    endTurn(bench, "system", 6_000)
    await until(bench, 6_300)
    await until(bench, 11_000)
    say(bench, "system", "the okapi census on Friday?", { startMs: 10_000, endMs: 11_000 })
    endTurn(bench, "system", 11_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual(["Who signed off the", "Who signed off the heron rollout plan for", "the okapi census on Friday?"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, verdict: "unfinished" },
      { firstSeq: 1, lastSeq: 2, joined: true, verdict: "unfinished" },
      { firstSeq: 3, lastSeq: 3, joined: false, verdict: "ask" }
    ])
  })

  test("joins an unfinished turn once, also when its joined text went on at once and was then called unfinished again", async () => {
    const bench = openWatchBench()
    bench.models.openai
      .reply([{ pauseMs: 300 }, verdict("unfinished", "other")])
      .reply([{ pauseMs: 2_400 }, verdict("ask", "owner")])
      .reply([{ pauseMs: 300 }, verdict("unfinished", "other")])
      .replyAlways([verdict("ask", "date")])

    await until(bench, 1_000)
    say(bench, "system", "Who signed off the", { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 1_300)
    await until(bench, 6_000)
    say(bench, "system", "heron rollout plan", { startMs: 5_000, endMs: 6_000 })
    endTurn(bench, "system", 6_000)
    await until(bench, 7_000)
    say(bench, "system", "for the okapi", { startMs: 6_500, endMs: 7_000 })
    endTurn(bench, "system", 7_000)
    await until(bench, 7_300)
    await until(bench, 12_000)
    say(bench, "system", "census due on Friday?", { startMs: 11_000, endMs: 12_000 })
    endTurn(bench, "system", 12_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([
      "Who signed off the",
      "Who signed off the heron rollout plan",
      "Who signed off the heron rollout plan for the okapi",
      "census due on Friday?"
    ])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, joined: false, verdict: "unfinished" },
      { firstSeq: 1, lastSeq: 2, joined: true, outcome: "superseded" },
      { firstSeq: 1, lastSeq: 3, joined: true, verdict: "unfinished" },
      { firstSeq: 4, lastSeq: 4, joined: false, verdict: "ask" }
    ])
  })
})

describe("the watch for questions, forgetting what it would carry on", () => {
  test.each<[string, (bench: WatchBench) => void]>([
    ["a stop", (bench) => bench.watch.stop()],
    ["the start of another meeting", (bench) => openMeeting(bench, "meeting-2")],
    [
      "a line of the user's stored with the switch off",
      (bench) => {
        bench.on = false
        say(bench, "microphone", "Sorry, go on.")
        bench.on = true
      }
    ]
  ])("forgets the turn it would carry on after %s: the other side going on at once is judged alone", async (_after, letGo) => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 2_000)
    letGo(bench)
    say(bench, "system", REST, { startMs: 1_000, endMs: 2_000 })
    endTurn(bench, "system", 2_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([BROKEN_OFF, REST])
    expect(bench.candidates.at(-1)).toMatchObject({ text: REST, joined: false })
  })

  test("forgets a turn that ends with the switch off, and the text carried into it: the next line is judged alone", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).replyAlways([verdict("no", "other")])
    const goesOn = "or is it due on Monday?"

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    await until(bench, 2_000)
    say(bench, "system", "still due on Friday", { startMs: 1_500, endMs: 2_000 })
    bench.on = false
    endTurn(bench, "system", 2_000)
    bench.on = true
    await until(bench, 3_000)
    say(bench, "system", goesOn, { startMs: 2_000, endMs: 3_000 })
    endTurn(bench, "system", 3_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([BROKEN_OFF, goesOn])
    expect(bench.told).toEqual(["nominated 1 at 1000", "ended 1 superseded at 2000", "nominated 2 at 3000", "ended 2 declined at 3000"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, outcome: "superseded" },
      { firstSeq: 3, lastSeq: 3, joined: false }
    ])
  })

  test("joins nothing to a turn that ended with the switch off", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])
    bench.on = false

    await until(bench, 1_000)
    say(bench, "system", BROKEN_OFF, { startMs: 0, endMs: 1_000 })
    endTurn(bench, "system", 1_000)
    bench.on = true
    await until(bench, 2_000)
    say(bench, "system", REST, { startMs: 1_000, endMs: 2_000 })
    endTurn(bench, "system", 2_000)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([REST])
    expect(records(bench)).toMatchObject([{ firstSeq: 2, lastSeq: 2, joined: false }])
  })
})
