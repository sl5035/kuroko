import { describe, expect, test } from "vitest"
import type { NameMatch } from "../../../src/store/aliases"
import { meetingCandidates, type CandidateRecord } from "../../../src/store/candidates"
import { deleteMeeting, type MeetingChannel } from "../../../src/store/meetings"
import type { ReplyStep } from "../../../src/testing/index"
import { calls } from "../../models/support"
import {
  assertNoContent,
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
  wait
} from "./support"

/** Made-up people and things, as the store's lookup of names gives them. */
const MAYA: NameMatch = { kind: "person", principalId: "principal-maya" }
const PRIYA: NameMatch = { kind: "person", principalId: "principal-priya" }
const HERON: NameMatch = { kind: "entity", entityId: "entity-heron", type: "project" }
const HERON_EXPORT: NameMatch = { kind: "entity", entityId: "entity-heron-export", type: "issue" }

/** Questions of the other side, each a candidate. */
const SIGN_OFF = "Who signed off the heron rollout plan?"
const CENSUS = "Is the okapi census still due on Friday?"

/** Words numbered from `from` to `to`, one space between each. */
function counted(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_word, index) => `w${from + index}`).join(" ")
}

/** The block of lines said before, each behind who said it, as a message to the classifier holds it. */
function shownBefore(lines: readonly [MeetingChannel, string][]): string[] {
  return ["<before>", ...lines.map(([channel, text]) => `${channel === "system" ? "Them" : "You"}: ${text}`), "</before>"]
}

describe("the watch for questions, at a turn's end", () => {
  test("judges a turn of the other side at its end: one request, one record pending and then judged, nominated and then asked", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])

    say(bench, "system", SIGN_OFF, { startMs: 1_000, endMs: 3_000 })
    endTurn(bench, "system", 3_600)
    const pending = records(bench)
    await wait(bench, 300)

    const id = bench.candidates[0]?.id
    expect(heard(bench)).toEqual([SIGN_OFF])
    expect(pending).toEqual([
      {
        id,
        meetingId: MEETING,
        firstSeq: 1,
        lastSeq: 1,
        turnEndMs: 3_600,
        words: 7,
        shape: "wh",
        mark: true,
        names: 0,
        joined: false,
        promptVersion: "trigger-2",
        verdict: null,
        kind: null,
        outcome: "pending",
        classifyMs: null,
        createdAt: "2026-12-04T09:00:00.000Z"
      }
    ])
    expect(records(bench)).toEqual([{ ...pending[0], outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300 }])
    expect(bench.candidates).toEqual([
      {
        id,
        meetingId: MEETING,
        text: SIGN_OFF,
        firstSeq: 1,
        lastSeq: 1,
        turnEndMs: 3_600,
        features: { words: 7, mark: true, shape: "wh", social: false, asksWhatIs: false },
        names: [],
        joined: false,
        heardAt: 0,
        signal: expect.any(AbortSignal)
      }
    ])
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300"])
    expect(calls(bench.models.db)).toMatchObject([{ role: "classify", outcome: "ok", purposeRef: id }])
    // At the line, at the turn's end, and once more before the ask is handed on.
    expect(bench.switchAsked).toBe(3)
  })

  test("never judges the microphone, whose turn's end ends nothing of the other side's and whose lines are shown behind You, never an echo", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])
    const greeting = "Morning, the okapi census starts in five minutes."
    const question = "Has anyone reviewed the heron write path yet?"

    turnOf(bench, greeting)
    say(bench, "microphone", greeting, { echo: true })
    say(bench, "microphone", question)
    endTurn(bench, "microphone")
    say(bench, "system", "Is the okapi census")
    endTurn(bench, "microphone")
    say(bench, "system", "still due on Friday?")
    endTurn(bench)
    await bench.clock.turn()

    expect(messages(bench)).toEqual([
      [
        ...shownBefore([
          ["system", greeting],
          ["microphone", question]
        ]),
        `<heard>${CENSUS}</heard>`
      ].join("\n")
    ])
    expect(records(bench)).toMatchObject([{ firstSeq: 4, lastSeq: 5 }])
    // At each of the five lines, the echo's too, and at the other side's two turn ends: never at the microphone's.
    expect(bench.switchAsked).toBe(7)
  })

  test("makes a candidate of a question of four words as the rules count them, and not of one of three", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])

    turnOf(bench, "So, who owns ENG-102?")
    turnOf(bench, "So, who owns ENG-102 now?")
    await bench.clock.turn()

    expect(heard(bench)).toEqual(["So, who owns ENG-102 now?"])
    expect(records(bench)).toMatchObject([{ firstSeq: 2, words: 4 }])
  })

  test("makes a candidate of a question of two words that asks what something is and ends in a question mark, and asks of it as of any", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([verdict("ask", "other")])

    turnOf(bench, "What's Kafka.")
    turnOf(bench, "What's Kafka?")
    await bench.clock.turn()

    expect(heard(bench)).toEqual(["What's Kafka?"])
    expect(records(bench)).toMatchObject([{ firstSeq: 2, words: 2, shape: "wh", mark: true, verdict: "ask", kind: "other" }])
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 other at 0"])
  })

  test("never makes a candidate of a statement that names a known person, and looks up no name of it", async () => {
    const bench = openWatchBench()
    bench.known.set("priya", [PRIYA])

    turnOf(bench, "Priya merged the write path on Monday.")
    await bench.clock.turn()

    expect([records(bench), bench.models.openai.requests, bench.looked, bench.told]).toEqual([[], [], [], []])
  })

  test("joins a turn's finals with one space and sends its last 60 words: of 60 every one, of 61 all but the first", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("ask", "owner")])
    // Three finals of 20 words, spaced as a provider may space them; the rules count 59, once "So," is taken off.
    const sixty = [`So, ${counted(1, 19)}`, `  ${counted(20, 39)}  `, `${counted(40, 53)}   who is doing the heron export?`]

    turnOf(bench, ...sixty)
    turnOf(bench, "Alright,", ...sixty)
    await bench.clock.turn()

    const sent = `So, ${counted(1, 53)} who is doing the heron export?`
    expect(heard(bench)).toEqual([sent, sent])
    // The second turn's record begins at its first line, whose one word the cut left out.
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 3, words: 59 },
      { firstSeq: 4, lastSeq: 7, words: 59 }
    ])
  })

  test("shows the classifier the six lines before the turn's first line, oldest first by number, and none stored after it", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])
    const earlier: [MeetingChannel, string][] = [
      ["system", "Morning, all."],
      ["microphone", "Morning to you."],
      ["system", "The heron export reached staging last night."],
      ["microphone", "The okapi census numbers came in too."],
      ["system", "They look right to me."],
      ["microphone", "Same here."],
      ["system", "Good, then on we go."]
    ]
    const blocked = "Is the heron export still blocked on the okapi review?"
    const goOn = "Sorry, go on."

    for (const [channel, text] of earlier) {
      say(bench, channel, text)
      endTurn(bench, channel)
    }
    // A line the user began first is numbered before the other side's next, and stored after it once the echo filter lets it go.
    const held = bench.nextSeq
    bench.nextSeq += 1
    say(bench, "system", blocked)
    say(bench, "microphone", goOn, { seq: held })
    endTurn(bench)
    turnOf(bench, "Who reviewed the okapi census numbers?")
    await bench.clock.turn()

    expect(messages(bench)).toEqual([
      [...shownBefore(earlier.slice(1)), `<heard>${blocked}</heard>`].join("\n"),
      [
        ...shownBefore([...earlier.slice(3), ["microphone", goOn], ["system", blocked]]),
        "<heard>Who reviewed the okapi census numbers?</heard>"
      ].join("\n")
    ])
  })

  test("starts the request before it looks the names up, and counts the things the lookup gives", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([verdict("ask", "status")])
    bench.known.set("maya", [MAYA]).set("heron export", [HERON_EXPORT])
    const requestsAtLookups: number[] = []
    const lookUp = bench.lookUp
    bench.lookUp = (name) => {
      requestsAtLookups.push(bench.models.openai.requests.length)
      return lookUp(name)
    }

    turnOf(bench, "Did Maya finish the heron export?")
    await bench.clock.turn()

    expect(requestsAtLookups[0]).toBe(1)
    expect(bench.candidates.map(({ names }) => names)).toEqual([[MAYA, HERON_EXPORT]])
    expect(records(bench)).toMatchObject([{ names: 2 }])
  })

  test("writes a candidate's record before it tells the listener: inserted with its names before nominated, judged before asked", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])
    bench.known.set("maya", [MAYA])
    const storedWhenTold: CandidateRecord[][] = []
    bench.onTold = () => void storedWhenTold.push(records(bench))

    turnOf(bench, "Did Maya finish the heron export?")
    await wait(bench, 300)

    const id = bench.candidates[0]?.id
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300"])
    expect(storedWhenTold).toMatchObject([
      [{ id, outcome: "pending", verdict: null, names: 1 }],
      [{ id, outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300, names: 1 }]
    ])
  })
})

describe("the watch for questions, and the classifier", () => {
  test("asks at most 12 times within 60,000 ms: a candidate 59,999 ms after the first is rationed, and one 60,000 ms after it is asked", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])
    bench.known.set("heron", [HERON])

    for (let ticket = 1; ticket <= 12; ticket += 1) {
      turnOf(bench, `Who owns heron ticket ${ticket} now?`)
      await wait(bench, 4_500)
    }
    await wait(bench, 5_999)
    const before = { timers: bench.clock.pendingTimers, looked: bench.looked.length }
    turnOf(bench, "Who owns heron ticket 13 now?")
    const rationed = { timers: bench.clock.pendingTimers, looked: bench.looked.length, requests: bench.models.openai.requests.length }
    await wait(bench, 1)
    turnOf(bench, "Who owns heron ticket 14 now?")
    await bench.clock.turn()

    expect(rationed).toEqual({ ...before, requests: 12 })
    expect(heard(bench).at(-1)).toBe("Who owns heron ticket 14 now?")
    expect(bench.candidates.map(({ text }) => text)).not.toContain("Who owns heron ticket 13 now?")
    expect(records(bench).slice(-2)).toMatchObject([
      { turnEndMs: 59_999, promptVersion: null, verdict: null, kind: null, outcome: "rationed", names: 0, classifyMs: null },
      { turnEndMs: 60_000, promptVersion: "trigger-2", verdict: "no", outcome: "judged", names: 1 }
    ])
    expect(bench.logger.records.at(-2)?.fields).toMatchObject({ outcome: "rationed", classifyMs: null })
  })

  test.each(["over_cap", "unpriced_model"] as const)(
    "rations a candidate while the cap holds the classify role's work, paused %s, asking the classifier nothing and looking up no name",
    async (paused) => {
      const bench = openWatchBench()
      bench.models.openai.replyAlways([verdict("ask", "owner")])
      bench.known.set("heron", [HERON])
      bench.paused = paused

      turnOf(bench, SIGN_OFF)
      await bench.clock.turn()

      expect(records(bench)).toMatchObject([
        { promptVersion: null, verdict: null, kind: null, outcome: "rationed", names: 0, classifyMs: null }
      ])
      expect(bench.models.openai.requests).toEqual([])
      expect(bench.looked).toEqual([])
      expect(bench.candidates).toEqual([])
      expect(bench.standingAsked).toEqual(["classify"])
      expect(bench.clock.pendingTimers).toBe(0)
      const logged = bench.logger.records.filter(({ scope, event }) => scope === "live" && event === "candidate")
      expect(logged.at(-1)?.fields).toMatchObject({ outcome: "rationed", classifyMs: null })
    }
  )

  test("asks the cap nothing for a turn the rules do not take for a question", async () => {
    const bench = openWatchBench()
    bench.paused = "over_cap"

    turnOf(bench, "Morning, the okapi census starts in five minutes.")
    await bench.clock.turn()

    expect(records(bench)).toEqual([])
    expect(bench.standingAsked).toEqual([])
  })

  test("counts a candidate the cap held against none of the twelve calls of the minute", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])
    bench.paused = "over_cap"

    turnOf(bench, "Who owns heron ticket 0 now?")
    bench.paused = null
    await wait(bench, 1)
    // Twelve asked from 1 ms to 49,501 ms: had the held one counted, the twelfth would be the thirteenth call within 60,000 ms.
    for (let ticket = 1; ticket <= 12; ticket += 1) {
      turnOf(bench, `Who owns heron ticket ${ticket} now?`)
      await wait(bench, 4_500)
    }

    expect(bench.models.openai.requests).toHaveLength(12)
    expect(records(bench).map(({ outcome }) => outcome)).toEqual(["rationed", ...Array.from({ length: 12 }, () => "judged")])
  })

  test("asks the cap after the window: a candidate the window rations reads nothing of the cap", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])

    for (let ticket = 1; ticket <= 12; ticket += 1) {
      turnOf(bench, `Who owns heron ticket ${ticket} now?`)
      await wait(bench, 4_500)
    }
    await wait(bench, 5_999)
    const asked = [...bench.standingAsked]
    turnOf(bench, "Who owns heron ticket 13 now?")

    expect(asked).toEqual(Array.from({ length: 12 }, () => "classify"))
    expect(bench.standingAsked).toEqual(asked)
    expect(records(bench).at(-1)).toMatchObject({ turnEndMs: 59_999, outcome: "rationed" })
  })

  test("throws a read of the cap that fails out of the turn's end, asking the classifier nothing, keeping no record and looking up no name", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("ask", "owner")])
    bench.known.set("heron", [HERON])
    bench.standingFails = new Error("the disk is full")

    expect(() => turnOf(bench, SIGN_OFF)).toThrow(bench.standingFails)
    await bench.clock.turn()

    expect(bench.standingAsked).toEqual(["classify"])
    expect(bench.models.openai.requests).toEqual([])
    expect(records(bench)).toEqual([])
    expect(bench.looked).toEqual([])
    expect(bench.candidates).toEqual([])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("keeps the calls of the last minute through a stop and into another meeting", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("no", "other")])

    for (let ticket = 1; ticket <= 12; ticket += 1) turnOf(bench, `Who owns heron ticket ${ticket} now?`)
    await bench.clock.turn()
    bench.noticing.stop()
    openMeeting(bench, "meeting-2")
    turnOf(bench, "Who owns heron ticket 13 now?")

    expect(records(bench)).toMatchObject([{ meetingId: "meeting-2", outcome: "rationed" }])
    expect(bench.models.openai.requests).toHaveLength(12)
  })

  test("ends an ask's work 8,000 ms after its turn's end: still open at 7,999 ms, aborted for its deadline at 8,000, its record judged", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 300)
    await wait(bench, 7_699)
    const open = { told: [...bench.told], aborted: bench.candidates[0]?.signal.aborted }
    await wait(bench, 1)

    expect(open).toEqual({ told: ["nominated 1 at 0", "asked 1 owner at 300"], aborted: false })
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300", "ended 1 deadline at 8000"])
    expect(records(bench)).toMatchObject([{ outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300 }])
    expect(bench.logger.records.map(({ event }) => event)).toEqual(["candidate"])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test.each<[string, ReplyStep[], number, Partial<CandidateRecord>]>([
    ["no", [verdict("no", "owner")], 0, { outcome: "judged", verdict: "no", kind: null, classifyMs: 0 }],
    ["unfinished", [verdict("unfinished", "other")], 0, { outcome: "judged", verdict: "unfinished", kind: null, classifyMs: 0 }],
    ["late", [{ pauseMs: 2_500 }, verdict("ask", "owner")], 2_500, { outcome: "late", verdict: null, kind: null, classifyMs: 2_500 }],
    ["failed", ["It asks who signed the plan off."], 0, { outcome: "failed", verdict: null, kind: null, classifyMs: 0 }]
  ])("ends at once the work of a candidate the classifier calls %s, and hands nothing on", async (_what, reply, replyMs, record) => {
    const bench = openWatchBench()
    bench.models.openai.reply(reply)

    turnOf(bench, SIGN_OFF)
    await wait(bench, replyMs)

    expect(bench.told).toEqual(["nominated 1 at 0", `ended 1 declined at ${replyMs}`])
    expect(records(bench)).toMatchObject([record])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test.each<[string, number, Partial<CandidateRecord>, string[]]>([
    ["takes a verdict that comes at 2,499 ms", 2_499, { outcome: "judged", verdict: "ask", classifyMs: 2_499 }, ["asked 1 owner at 2499"]],
    [
      "records late one that has not come by 2,500 ms",
      2_500,
      { outcome: "late", verdict: null, classifyMs: 2_500 },
      ["ended 1 declined at 2500"]
    ]
  ])("%s", async (_what, replyMs, record, told) => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: replyMs }, verdict("ask", "owner")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 2_499)
    await wait(bench, 1)

    expect(records(bench)).toMatchObject([record])
    expect(bench.told).toEqual(["nominated 1 at 0", ...told])
  })

  // The real clock reads parts of a millisecond, and the table takes whole numbers alone: unrounded, no record would be settled.
  test.each([
    [300.4, 300],
    [300.5, 301]
  ])("keeps the classifier's time in whole milliseconds: a reply after %f ms is kept as %i", async (replyMs, classifyMs) => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: replyMs }, verdict("no", "other")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, replyMs)

    expect(records(bench)).toMatchObject([{ outcome: "judged", classifyMs }])
    expect(bench.logger.records.map(({ event }) => event)).toEqual(["candidate"])
  })

  test("calls failed a candidate whose classifier threw what no provider fails with, logs the throw, and ends its work", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ fail: new TypeError("made-up fault") }])

    turnOf(bench, SIGN_OFF)
    await bench.clock.turn()

    const candidateId = bench.candidates[0]?.id
    expect(records(bench)).toMatchObject([{ outcome: "failed", verdict: null, kind: null, classifyMs: null }])
    expect(bench.told).toEqual(["nominated 1 at 0", "ended 1 declined at 0"])
    expect(bench.logger.records.map(({ level, event, fields }) => [level, event, fields])).toEqual([
      ["info", "candidate", expect.objectContaining({ candidateId, outcome: "failed", failure: "error" })],
      ["error", "classify_failed", { meetingId: MEETING, candidateId, error: "TypeError", code: undefined }]
    ])
  })
})

describe("the watch for questions, and its switch", () => {
  test("does nothing with the switch off, not even a lookup, a timer or a line of the log, and once it is on judges the next turn alone", async () => {
    const bench = openWatchBench()
    bench.on = false
    bench.known.set("heron", [HERON])
    bench.models.openai.replyAlways([verdict("no", "other")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 10_000)
    const off = {
      requests: bench.models.openai.requests.length,
      records: records(bench),
      looked: [...bench.looked],
      log: [...bench.logger.records],
      timers: bench.clock.pendingTimers,
      told: [...bench.told]
    }
    bench.on = true
    turnOf(bench, CENSUS)
    await bench.clock.turn()

    expect(off).toEqual({ requests: 0, records: [], looked: [], log: [], timers: 0, told: [] })
    expect(messages(bench)).toEqual([`<heard>${CENSUS}</heard>`])
    expect(records(bench)).toMatchObject([{ firstSeq: 2, outcome: "judged" }])
  })

  test("lets go of the turn under way and the lines before at a line stored with the switch off, the user's too, and ends no work there", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")]).replyAlways([verdict("no", "other")])

    turnOf(bench, SIGN_OFF)
    say(bench, "system", "Is the okapi census")
    bench.on = false
    say(bench, "microphone", "Sorry, my line dropped for a moment.")
    bench.on = true
    await wait(bench, 300)
    turnOf(bench, "still due on Friday?")
    await bench.clock.turn()

    expect(messages(bench)).toEqual([`<heard>${SIGN_OFF}</heard>`, "<heard>still due on Friday?</heard>"])
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300", "nominated 2 at 300", "ended 2 declined at 300"])
    expect(records(bench)).toMatchObject([
      { firstSeq: 1, lastSeq: 1, outcome: "judged", verdict: "ask" },
      { firstSeq: 4, lastSeq: 4, joined: false, outcome: "judged", verdict: "no" }
    ])
  })

  test("hands nothing on once the switch is turned off between a turn's end and its ask: the record keeps the ask, and the work stops", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])

    turnOf(bench, SIGN_OFF)
    bench.on = false
    await wait(bench, 300)

    expect(bench.told).toEqual(["nominated 1 at 0", "ended 1 stopped at 300"])
    expect(records(bench)).toMatchObject([{ outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300 }])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("lets go of a call under way when the switch is off at the other side's next turn end, which asks nothing itself", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).replyAlways([verdict("ask", "date")])
    await wait(bench, 10_000)

    say(bench, "system", SIGN_OFF, { startMs: 8_000, endMs: 10_000 })
    endTurn(bench, "system", 10_000)
    bench.on = false
    await wait(bench, 1_500)
    say(bench, "system", CENSUS, { startMs: 11_500, endMs: 12_200 })
    await wait(bench, 700)
    endTurn(bench, "system", 12_200)
    await bench.clock.turn()
    const id = bench.candidates[0]?.id
    await wait(bench, 1_000)

    expect(bench.candidates.map(({ heardAt, turnEndMs }) => [heardAt, turnEndMs])).toEqual([[10_000, 10_000]])
    expect(bench.told).toEqual(["nominated 1 at 10000", "ended 1 stopped at 12200"])
    expect(records(bench)).toEqual([expect.objectContaining({ id, outcome: "stopped", verdict: null, kind: null, classifyMs: null })])
    expect(calls(bench.models.db)).toMatchObject([{ outcome: "cancelled", purposeRef: id }])
    expect(bench.models.openai.requests).toHaveLength(1)
  })
})

describe("the watch for questions, letting go", () => {
  test("lets go of everything on stop: a call under way and an ask's work end, no timer is left, and nothing after writes or tells", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")]).reply([{ pauseMs: 2_400 }, verdict("ask", "date")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 300)
    await wait(bench, 700)
    turnOf(bench, CENSUS)
    await wait(bench, 1_000)
    bench.noticing.stop()
    await bench.clock.turn()
    const stopped = { told: [...bench.told], records: records(bench), log: bench.logger.records.length, timers: bench.clock.pendingTimers }
    await wait(bench, 10_000)
    bench.models.openai.reply([verdict("no", "other")])
    turnOf(bench, "Who reviewed the okapi census numbers?")
    await bench.clock.turn()

    const [first, second] = bench.candidates.map(({ id }) => id)
    expect(stopped.told).toEqual([
      "nominated 1 at 0",
      "asked 1 owner at 300",
      "nominated 2 at 1000",
      "ended 1 stopped at 2000",
      "ended 2 stopped at 2000"
    ])
    expect(stopped.records).toMatchObject([
      { id: first, outcome: "judged", verdict: "ask" },
      { id: second, outcome: "stopped", verdict: null, classifyMs: null }
    ])
    expect(stopped.timers).toBe(0)
    expect(calls(bench.models.db).map(({ outcome, purposeRef }) => [outcome, purposeRef])).toEqual([
      ["ok", first],
      ["cancelled", second],
      ["ok", bench.candidates[2]?.id]
    ])
    // The reply the second was waiting for never came; the lines said before the stop are forgotten with it.
    expect(bench.told.slice(stopped.told.length)).toEqual(["nominated 3 at 12000", "ended 3 declined at 12000"])
    expect(records(bench).slice(0, 2)).toEqual(stopped.records)
    expect(bench.logger.records).toHaveLength(stopped.log + 1)
    expect(messages(bench).at(-1)).toBe("<heard>Who reviewed the okapi census numbers?</heard>")
  })

  test("takes no answer that comes once its candidate's work has ended: a reply cut off at the moment of a stop leaves the record stopped", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_500 }, verdict("ask", "owner")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 2_499)
    // The runner cuts the reply off at 2,500 ms, and the stop comes before anything that waits on that cut has gone on.
    bench.clock.advance(1)
    bench.noticing.stop()
    await bench.clock.turn()

    expect(records(bench)).toMatchObject([{ outcome: "stopped", verdict: null, classifyMs: null }])
    expect(bench.logger.records.map(({ fields }) => fields.outcome)).toEqual(["stopped"])
    expect(bench.told).toEqual(["nominated 1 at 0", "ended 1 stopped at 2500"])
  })

  test("starts afresh for another meeting: what it held of the one before is let go, and none of its lines are shown", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 2_400 }, verdict("ask", "owner")]).reply([verdict("ask", "date")])

    turnOf(bench, SIGN_OFF)
    say(bench, "system", "And the okapi")
    await wait(bench, 1_000)
    openMeeting(bench, "meeting-2")
    turnOf(bench, CENSUS)
    await bench.clock.turn()

    expect(bench.told).toEqual(["nominated 1 at 0", "ended 1 stopped at 1000", "nominated 2 at 1000", "asked 2 date at 1000"])
    expect(meetingCandidates(bench.models.db, MEETING)).toMatchObject([{ outcome: "stopped" }])
    expect(records(bench)).toMatchObject([{ meetingId: "meeting-2", firstSeq: 1, lastSeq: 1, outcome: "judged" }])
    expect(messages(bench).at(-1)).toBe(`<heard>${CENSUS}</heard>`)
  })

  test("starts afresh for another meeting also when it first hears of it at a turn's end: the turn left open before is not judged", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([verdict("ask", "date")])

    say(bench, "system", SIGN_OFF)
    openMeeting(bench, "meeting-2")
    endTurn(bench)
    turnOf(bench, CENSUS)
    await bench.clock.turn()

    expect(heard(bench)).toEqual([CENSUS])
    expect(meetingCandidates(bench.models.db, MEETING)).toEqual([])
    expect(records(bench)).toMatchObject([{ meetingId: "meeting-2", firstSeq: 1, lastSeq: 1, outcome: "judged" }])
    // The end of the turn left open, said in the meeting before, does not even ask the switch.
    expect(bench.switchAsked).toBe(4)
  })
})

describe("the watch for questions, what it keeps and logs", () => {
  test("logs what the listener throws and goes on: the record is settled, and the next turn is judged", async () => {
    const bench = openWatchBench()
    bench.models.openai.replyAlways([{ pauseMs: 300 }, verdict("ask", "owner")])
    bench.listenerFails = new TypeError("made-up fault")

    turnOf(bench, SIGN_OFF)
    await wait(bench, 300)
    turnOf(bench, CENSUS)
    await wait(bench, 300)

    const [first, second] = bench.candidates.map(({ id }) => id)
    const failed = (candidateId: string | undefined): unknown => ({
      level: "error",
      scope: "live",
      event: "candidate_listener_failed",
      fields: { meetingId: MEETING, candidateId, error: "TypeError", code: undefined }
    })
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300", "nominated 2 at 300", "asked 2 owner at 600"])
    expect(records(bench)).toMatchObject([
      { outcome: "judged", verdict: "ask" },
      { outcome: "judged", verdict: "ask" }
    ])
    expect(bench.logger.records.filter(({ level }) => level === "error")).toEqual([
      failed(first),
      failed(first),
      failed(second),
      failed(second)
    ])
  })

  test("logs a lookup of names that throws and goes on: the candidate is recorded naming nothing, handed on, and ended at its deadline", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])
    bench.lookUp = () => {
      throw new TypeError("made-up fault")
    }

    turnOf(bench, SIGN_OFF)
    await wait(bench, 300)
    await wait(bench, 7_700)

    const candidateId = bench.candidates[0]?.id
    expect(bench.candidates.map(({ names }) => names)).toEqual([[]])
    expect(records(bench)).toMatchObject([{ id: candidateId, names: 0, outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 300 }])
    expect(calls(bench.models.db)).toMatchObject([{ role: "classify", outcome: "ok", purposeRef: candidateId }])
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300", "ended 1 deadline at 8000"])
    expect(bench.logger.records.map(({ level, event, fields }) => [level, event, fields])).toEqual([
      ["error", "candidate_lookup_failed", { meetingId: MEETING, candidateId, error: "TypeError", code: undefined }],
      ["info", "candidate", expect.objectContaining({ candidateId, outcome: "judged" })]
    ])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("keeps no record of a meeting erased under it, logs that, and goes on as it would", async () => {
    const bench = openWatchBench()
    bench.models.openai.reply([{ pauseMs: 300 }, verdict("ask", "owner")])

    say(bench, "system", SIGN_OFF)
    deleteMeeting(bench.models.db, MEETING)
    endTurn(bench)
    await wait(bench, 300)

    const candidateId = bench.candidates[0]?.id
    expect(records(bench)).toEqual([])
    expect(bench.told).toEqual(["nominated 1 at 0", "asked 1 owner at 300"])
    expect(bench.logger.records.map(({ level, event, fields }) => [level, event, fields.candidateId])).toEqual([
      ["error", "candidate_not_recorded", candidateId],
      ["info", "candidate", candidateId]
    ])
  })

  test("keeps records that hold no word that was said, and a log that holds none", async () => {
    const bench = openWatchBench()
    bench.known.set("heron", [HERON])
    bench.models.openai
      .reply([verdict("ask", "owner")])
      .reply([{ pauseMs: 2_500 }, verdict("ask", "date")])
      .reply(["The heron rollout, signed off."])
      .reply([{ fail: new TypeError("made-up fault") }])
      .replyAlways([{ pauseMs: 2_400 }, verdict("no", "other")])
    bench.listenerFails = new TypeError("made-up fault")

    turnOf(bench, SIGN_OFF)
    say(bench, "microphone", "Has anyone reviewed the heron write path yet?")
    say(bench, "microphone", SIGN_OFF, { echo: true })
    turnOf(bench, CENSUS)
    await wait(bench, 2_500)
    turnOf(bench, "Did Maya finish the heron export?")
    turnOf(bench, "Which okapi tracker holds the census figures?")
    await bench.clock.turn()
    for (let ticket = 1; ticket <= 9; ticket += 1) turnOf(bench, `Who owns heron ticket ${ticket} now?`)
    bench.noticing.stop()
    await bench.clock.turn()

    expect(records(bench).map(({ outcome }) => outcome)).toEqual([
      "judged",
      "late",
      "failed",
      "failed",
      ...Array(8).fill("stopped"),
      "rationed"
    ])
    expect(() => assertNoContent(bench)).not.toThrow()
  })

  test("logs each candidate once its outcome is set, with what came of it and nothing the record says of its line", async () => {
    const bench = openWatchBench()
    bench.known.set("heron", [HERON])
    bench.models.openai
      .reply([{ pauseMs: 300 }, verdict("ask", "owner")])
      .reply([{ pauseMs: 2_500 }, verdict("ask", "date")])
      .reply(["It asks who signed the plan off."])
      .reply([{ pauseMs: 2_400 }, verdict("no", "other")])

    turnOf(bench, SIGN_OFF)
    await wait(bench, 300)
    turnOf(bench, CENSUS)
    await wait(bench, 2_500)
    turnOf(bench, "Any idea who owns the heron export?")
    await bench.clock.turn()
    turnOf(bench, "So the okapi census closes Friday?")
    await wait(bench, 1_000)
    bench.noticing.stop()
    await wait(bench, 10_000)

    const ids = records(bench).map(({ id }) => id)
    const line = (index: number, fields: object): unknown => ({
      level: "info",
      scope: "live",
      event: "candidate",
      fields: { meetingId: MEETING, candidateId: ids[index], ...fields }
    })
    expect(bench.logger.records).toEqual([
      line(0, { outcome: "judged", classifyMs: 300 }),
      line(1, { outcome: "late", classifyMs: 2_500, failure: "timeout" }),
      line(2, { outcome: "failed", classifyMs: 0, failure: "unreadable" }),
      line(3, { outcome: "stopped", classifyMs: null })
    ])
    // What the rules read and the model found is the record's, which goes with its meeting.
    expect(records(bench)).toMatchObject([
      { verdict: "ask", kind: "owner", words: 7, shape: "wh", mark: true, names: 1, joined: false },
      { verdict: null, kind: null, words: 8, shape: "yes_no", mark: true, names: 0, joined: false },
      { verdict: null, kind: null, words: 7, shape: "embedded", mark: true, names: 1, joined: false },
      { verdict: null, kind: null, words: 5, shape: "none", mark: true, names: 0, joined: false }
    ])
  })
})
