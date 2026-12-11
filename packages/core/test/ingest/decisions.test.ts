import { describe, expect, test } from "vitest"
import {
  decisionKey,
  firstStatedTimes,
  MOST_VERSIONS_BACK,
  QUALIFIERS,
  writtenDecisionPlaces,
  type StatedPlace
} from "../../src/ingest/decisions"
import { paragraphsOf, type ExtractContext, type ExtractLine } from "../../src/ingest/extractContext"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { decisionSentenceKeyOf, topicIdOf } from "../../src/ledger/ids"
import type { Db } from "../../src/store/database"
import { insertEvent, type ObjectRef } from "../../src/store/events"
import { FakeClock } from "../../src/testing/index"
import { notingDb } from "../store/support"
import { ACCOUNT, at, openBench, START, TurnCountingClock, TurnHoldingClock } from "./support"

/** An object a test writes versions of by hand, with the kind of its versions. */
interface Written extends ObjectRef {
  kind: string
}

/** A version as a test writes it: its text, null for one whose content is erased, or the removal it is. */
type Step = string | null

const DESIGN: Written = { accountId: ACCOUNT, source: "notion", objectId: "doc-webhooks", kind: "document" }
const THREAD_MESSAGE: Written = { accountId: ACCOUNT, source: "slack", objectId: "message-cap", kind: "message" }
const SAID = "We cap webhook retries at 3, with backoff."
const QUOTE = "cap webhook retries at 3"
const UNSAID = "We cap webhook retries at 5, with backoff."
// A design document of three paragraphs, whose second and third each state a decision.
const DESIGN_TEXT = `Webhooks\n\n${SAID}\n\nWe go with "Postgres" for the queue.`

/** Writes versions of an object into the log by hand, each a minute after the one before, and gives their numbers in the log. */
function writeVersions(db: Db, { kind, ...object }: Written, steps: readonly Step[], firstMinute = 0): number[] {
  return steps.map((step, index) => {
    const minute = firstMinute + index
    const op = step === "absent" || step === "tombstone" ? step : "upsert"
    const payloadJson = op === "upsert" && step !== null ? JSON.stringify({ text: step }) : null
    const seq = insertEvent(db, {
      ...object,
      eventId: `${object.objectId}@${minute}`,
      kind,
      sourceVersion: at(minute),
      op,
      via: "poll",
      occurredAt: at(minute),
      receivedAt: at(minute),
      actorRef: null,
      contentHash: payloadJson === null ? "" : `hash-${minute}`,
      visibility: "public",
      payloadJson
    })
    if (seq === undefined) throw new Error(`the log already holds ${object.objectId}@${minute}`)
    return seq
  })
}

/** Where a quote stands in a version's text, read at a time. */
function placeOf({ accountId, source, objectId }: ObjectRef, eventSeq: number, text: string, quote: string, readAt: string): StatedPlace {
  const quoteStart = text.indexOf(quote)
  if (quoteStart === -1) throw new Error("the quote is not in the text")
  return { accountId, source, objectId, eventSeq, quoteStart, quoteEnd: quoteStart + quote.length, at: readAt }
}

/** When the design document first stated QUOTE, by the walk from the last of these versions, which states it. */
async function firstStated(steps: readonly Step[], clock: FakeClock = new FakeClock(START)): Promise<string | undefined> {
  const bench = openBench(clock)
  const last = writeVersions(bench.db, DESIGN, steps).at(-1) ?? 0
  const place = placeOf(DESIGN, last, SAID, QUOTE, at(steps.length - 1))
  const times = await firstStatedTimes({ db: bench.db, clock }, [place])
  expect([...times.keys()]).toEqual([topicIdOf(place)])
  return times.get(topicIdOf(place))
}

describe("decisionKey", () => {
  test.each([
    ["Decision: cap webhook retries at 3", "number:3"],
    ["cap webhook retries at three", "number:3"],
    ["cap webhook retries at twelve", "number:12"],
    ["cap the batch at 1,000", "number:1000"],
    ["raise the timeout to 3.5", "number:3.5"],
    ["the cutover is 2026-11-21", "number:2026-11-21"],
    ["cap webhook retries at (3).", "number:3"],
    ['we go with "Postgres"', "choice:postgres"],
    ["we go with “Postgres”", "choice:postgres"],
    ["we go with `pg-bouncer`", "choice:pg bouncer"],
    ['we go with "the managed queue of the vendor"', "choice:the managed queue of the vendor"],
    ['cap webhook retries at 3 with "exponential backoff"', "number:3"]
  ])("reads %j as %s, a value code compares", (text, key) => {
    expect(decisionKey(text)).toEqual({ key, typed: true })
  })

  test.each([
    ["cap webhook retries at thirteen", "a number in words past twelve"],
    ["cap webhook retries at one hundred", "a number in words of two words"],
    ["we go with option iv", "a Roman numeral"],
    ["cap webhook retries between 3 and 5", "two numbers"],
    ["ship the cutover on Nov 21", "a month"],
    ["ship the cutover on Friday the 3rd", "a weekday"],
    ["freeze the branch for 3 weeks", "a unit of time"],
    ["we keep one replica", "no number and no quoted run"],
    ["don't cap webhook retries at 3", "a negation with a straight apostrophe"],
    ["won’t cap webhook retries at 3", "a negation with a curly apostrophe"],
    ['we don\'t go with "Postgres"', "a negation beside a quoted run"],
    ['we go with "the managed queue of the cloud vendor"', "a quoted run of seven words"],
    ['we go with "Postgres" over "MySQL"', "two quoted runs"],
    ['we go with "Postgres', "a quote mark left open"],
    ["ship the cutover on the 3rd", "a number that is part of a word"],
    ["move ENG-101 to the new queue", "a number that is part of a key"],
    ["raise the budget by 3%", "a number with a sign after it"],
    ["set the offset to -3", "a number with a sign before it"]
  ])("reads %j as a sentence: %s", (text) => {
    expect(decisionKey(text)).toEqual({ key: decisionSentenceKeyOf(text), typed: false })
  })

  test("holds the eleven words that make a decision more than its value", () => {
    expect([...QUALIFIERS]).toEqual(["not", "no", "never", "cannot", "without", "instead", "neither", "nor", "except", "unless", "if"])
  })

  test.each([...QUALIFIERS])("reads a number beside %j as a sentence", (word) => {
    const text = `${word} cap webhook retries at 3`

    expect(decisionKey(text)).toEqual({ key: decisionSentenceKeyOf(text), typed: false })
    expect(decisionKey(text.toUpperCase()).typed).toBe(false)
  })
})

describe("writtenDecisionPlaces", () => {
  const STATEMENT: ExtractedStatement = {
    line: 1,
    quote: QUOTE,
    basis: "The text settles the cap.",
    speech_act: "decides",
    subject: "new",
    new_topic: "What is the webhook retry cap?",
    predicate: "decision",
    value: QUOTE,
    person: "",
    date_phrase: "",
    date_iso: "",
    since_phrase: "",
    since_iso: "",
    replaces: ""
  }

  /** The design document's lines, its version number 30, as the extraction model numbers them. */
  function designLines(): ExtractLine[] {
    return paragraphsOf(DESIGN_TEXT).map(({ offset, text }, index) => ({
      n: index + 1,
      objectId: DESIGN.objectId,
      eventSeq: 30,
      offset,
      text,
      at: at(30),
      day: "2026-10-10",
      by: "Someone",
      authorIdentityId: null,
      spoken: false
    }))
  }

  function contextOf(lines: readonly ExtractLine[]): ExtractContext {
    return {
      unit: { accountId: ACCOUNT, source: DESIGN.source, unitKey: `doc:${DESIGN.objectId}` },
      kind: "document",
      title: "Webhooks",
      memberEventIds: ["event-30"],
      lines: [...lines],
      before: [],
      people: [],
      items: [],
      facts: [],
      sent: []
    }
  }

  function placesOf(statements: readonly Partial<ExtractedStatement>[], lines = designLines()): StatedPlace[] {
    return writtenDecisionPlaces({ claims: statements.map((statement) => ({ ...STATEMENT, ...statement })) }, contextOf(lines))
  }

  /** The design document's lines with its second, the decision's, changed. */
  function withDecisionLine(change: Partial<ExtractLine>): ExtractLine[] {
    return designLines().map((line) => (line.n === 2 ? { ...line, ...change } : line))
  }

  test("gives the place of a decides and of a states on written lines, each in its version's whole text, with the time of the line", () => {
    const places = placesOf([
      { line: 2, quote: "We cap webhook retries at 3" },
      { line: 3, quote: 'we go with "Postgres" for the queue', speech_act: "states" }
    ])
    const object = { accountId: ACCOUNT, source: DESIGN.source, objectId: DESIGN.objectId, eventSeq: 30, at: at(30) }

    expect(places).toEqual([
      { ...object, quoteStart: 10, quoteEnd: 37 },
      { ...object, quoteStart: 54, quoteEnd: 89 }
    ])
    expect(places.map(({ quoteStart, quoteEnd }) => DESIGN_TEXT.slice(quoteStart, quoteEnd))).toEqual([
      "We cap webhook retries at 3",
      'We go with "Postgres" for the queue'
    ])
  })

  test("gives none for a commits, a statement of another predicate, a line number the unit lacks, or a quote found twice or nowhere", () => {
    expect(
      placesOf([
        { line: 2, speech_act: "commits" },
        { line: 2, speech_act: "proposes" },
        { line: 2, speech_act: "reports" },
        { line: 2, predicate: "status" },
        { line: 0 },
        { line: 4 },
        { line: 2, quote: "cap webhook retries at 5" }
      ])
    ).toEqual([])
    expect(placesOf([{ line: 2 }], withDecisionLine({ text: `${SAID} ${SAID}` }))).toEqual([])
    expect(placesOf([{ line: 2 }], withDecisionLine({ text: SAID }))).toHaveLength(1)
  })

  test("gives none for a decision on a spoken line, which stays proposed, and one for the same words written", () => {
    expect(placesOf([{ line: 2 }], withDecisionLine({ spoken: true }))).toEqual([])
    expect(placesOf([{ line: 2 }], withDecisionLine({ spoken: false }))).toHaveLength(1)
  })
})

describe("firstStatedTimes", () => {
  test("gives the time of the first of three versions that each hold the words", async () => {
    expect(await firstStated([SAID, SAID, SAID])).toBe(at(0))
  })

  test("gives the time of the version read where the version before it lacks the words, whatever versions before that say", async () => {
    expect(await firstStated([SAID, UNSAID, SAID])).toBe(at(2))
  })

  test("ends the walk at a version whose content is erased", async () => {
    expect(await firstStated([null, SAID, SAID])).toBe(at(1))
  })

  test("passes over an absence, which holds no content, and ends at a deletion", async () => {
    expect(await firstStated([SAID, "absent", SAID])).toBe(at(0))
    expect(await firstStated([SAID, "tombstone", SAID])).toBe(at(2))
  })

  test(`reads at most ${MOST_VERSIONS_BACK} earlier versions: with 100 that hold the words the 100th back's time, and with 101 still the 100th back's`, async () => {
    expect(MOST_VERSIONS_BACK).toBe(100)
    expect(await firstStated(Array.from({ length: 101 }, () => SAID))).toBe(at(0))
    expect(await firstStated(Array.from({ length: 102 }, () => SAID))).toBe(at(1))
  })

  test("counts a version that holds the words twice as one that states them", async () => {
    expect(await firstStated([`${SAID} Again: ${SAID}`, SAID])).toBe(at(0))
  })

  test("gives a version alone its own time", async () => {
    expect(await firstStated([SAID])).toBe(at(0))
  })

  test("gives a place whose own version holds no text, or is no version of the log, the time it was read at", async () => {
    const bench = openBench()
    const erased = writeVersions(bench.db, DESIGN, [SAID, null]).at(-1) ?? 0
    const inErased = placeOf(DESIGN, erased, SAID, QUOTE, at(7))
    const inNone = placeOf({ ...DESIGN, objectId: "doc-never" }, 999, SAID, QUOTE, at(8))

    const times = await firstStatedTimes({ db: bench.db, clock: bench.clock }, [inErased, inNone])

    expect(times).toEqual(
      new Map([
        [topicIdOf(inErased), at(7)],
        [topicIdOf(inNone), at(8)]
      ])
    )
  })

  test("reads two statements for each object, its version and the versions before it, whatever the number of its places", async () => {
    const bench = openBench()
    const design = writeVersions(bench.db, DESIGN, [DESIGN_TEXT, DESIGN_TEXT]).at(-1) ?? 0
    const message = writeVersions(bench.db, THREAD_MESSAGE, [UNSAID, SAID], 2).at(-1) ?? 0
    const decisions = [
      placeOf(DESIGN, design, DESIGN_TEXT, QUOTE, at(1)),
      placeOf(DESIGN, design, DESIGN_TEXT, 'We go with "Postgres" for the queue', at(1))
    ]
    const statements = [
      [design],
      [ACCOUNT, DESIGN.source, DESIGN.objectId, design, MOST_VERSIONS_BACK],
      [message],
      [ACCOUNT, THREAD_MESSAGE.source, THREAD_MESSAGE.objectId, message, MOST_VERSIONS_BACK]
    ]
    const cap = placeOf(THREAD_MESSAGE, message, SAID, QUOTE, at(3))

    const two = notingDb(bench.db)
    const times = await firstStatedTimes({ db: two.noting, clock: bench.clock }, [...decisions, cap])
    const three = notingDb(bench.db)
    await firstStatedTimes({ db: three.noting, clock: bench.clock }, [
      ...decisions,
      placeOf(DESIGN, design, DESIGN_TEXT, "Webhooks", at(1)),
      cap
    ])

    expect(two.ran.map(({ params }) => params)).toEqual(statements)
    expect(three.ran.map(({ params }) => params)).toEqual(statements)
    expect([...times.values()]).toEqual([at(0), at(0), at(3)])
  })

  test("turns the event loop once for each version it folds: four for words its own version and the three before it hold", async () => {
    const clock = new TurnCountingClock(START)

    expect(await firstStated([SAID, SAID, SAID, SAID], clock)).toBe(at(0))
    expect(clock.turns).toBe(4)
  })

  test("stops at the newest earlier version that lacks the words: two turns, and the two older versions never folded", async () => {
    const clock = new TurnCountingClock(START)

    expect(await firstStated([SAID, SAID, UNSAID, SAID], clock)).toBe(at(3))
    expect(clock.turns).toBe(2)
  })

  test("passes over an absence between two versions that hold the words with no turn", async () => {
    const clock = new TurnCountingClock(START)

    expect(await firstStated([SAID, "absent", SAID], clock)).toBe(at(0))
    expect(clock.turns).toBe(2)
  })

  test("rejects with the signal's reason when it is aborted between two versions, and gives no time", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = openBench(clock)
    const last = writeVersions(bench.db, DESIGN, [SAID, SAID, SAID]).at(-1) ?? 0
    const controller = new AbortController()
    const reason = new Error("the reading was stopped")

    const walking = firstStatedTimes({ db: bench.db, clock }, [placeOf(DESIGN, last, SAID, QUOTE, at(2))], controller.signal)
    const heldAt = clock.waiting
    controller.abort(reason)
    clock.release()

    expect(heldAt).toBe(1)
    await expect(walking).rejects.toBe(reason)
    expect(clock.waiting).toBe(0)
  })
})
