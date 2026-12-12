import type { DecisionVerdict } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { EXTRACTOR_VERSION } from "../../src/ingest/extract"
import { checkStatements, claimsOf, type PassedStatement, type StatementLookups } from "../../src/ingest/extractChecks"
import {
  paragraphsOf,
  type ExtractContext,
  type ExtractedUnitKind,
  type ExtractLine,
  type ItemEntry
} from "../../src/ingest/extractContext"
import { EXTRACT_PROMPT, type ExtractedStatement } from "../../src/ingest/extractPrompt"
import {
  decisionKey,
  firstStatedTimes,
  MOST_VERDICTS,
  MOST_VERSIONS_BACK,
  planDecisions,
  QUALIFIERS,
  replaceDecidedReading,
  writtenDecisionPlaces,
  type DecisionPlan,
  type Judged,
  type StatedPlace
} from "../../src/ingest/decisions"
import type { HeldSide, JudgedPair } from "../../src/ingest/verdict"
import { resolveDatePhrase } from "../../src/ledger/dates"
import { decisionSentenceKeyOf, episodeIdOf, extractionDerivationIdOf, topicIdOf, type StatementPlace } from "../../src/ledger/ids"
import { nameItem, nameProject, type ItemNames } from "../../src/ledger/names"
import { recordPerson, type PersonVersion } from "../../src/ledger/people"
import { locateQuote } from "../../src/ledger/quote"
import { subjectTimeline } from "../../src/ledger/timeline"
import { resolveName } from "../../src/store/aliases"
import { insertClaim, objectClaims, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { insertEvent, storedVersion, type ObjectRef } from "../../src/store/events"
import { deleteExtractionRuns, insertExtractionRun, unitRuns } from "../../src/store/extractionRuns"
import { subjectFacts } from "../../src/store/facts"
import { foundTopic, keepQuestions } from "../../src/store/topics"
import { FakeClock } from "../../src/testing/index"
import { notingDb } from "../store/support"
import { believedOf } from "../store/timelineTables/support"
import { ACCOUNT, at, MINUTE, openBench, START, TurnCountingClock, TurnHoldingClock, type Bench } from "./support"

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

/** Writes one version of an object into the log by hand at a time, and gives its number in the log. */
function writeVersion(db: Db, { kind, ...object }: Written, step: Step, occurredAt: string): number {
  const op = step === "absent" || step === "tombstone" ? step : "upsert"
  const payloadJson = op === "upsert" && step !== null ? JSON.stringify({ text: step }) : null
  const seq = insertEvent(db, {
    ...object,
    eventId: `${object.objectId}@${occurredAt}`,
    kind,
    sourceVersion: occurredAt,
    op,
    via: "poll",
    occurredAt,
    receivedAt: occurredAt,
    actorRef: null,
    contentHash: payloadJson === null ? "" : `hash-${occurredAt}`,
    visibility: "public",
    payloadJson
  })
  if (seq === undefined) throw new Error(`the log already holds ${object.objectId}@${occurredAt}`)
  return seq
}

/** Writes versions of an object into the log by hand, each a minute after the one before, and gives their numbers in the log. */
function writeVersions(db: Db, written: Written, steps: readonly Step[], firstMinute = 0): number[] {
  return steps.map((step, index) => writeVersion(db, written, step, at(firstMinute + index)))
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
    ['we go with Post"gres', "a quote mark inside a word"],
    ['we go with " Postgres', "a quote mark that opens and closes no word"],
    ['we go with "the managed queue of the cloud vendor', "a run of seven words its quote mark leaves open to the end"],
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
      sent: [],
      decisions: null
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

// The sample's two statements of the webhook retry cap: the design document's 5, and the thread's 3 three weeks later.
const QUESTION = "What is the webhook retry cap?"
const DESIGN_AT = "2026-10-05T14:00:00.000Z"
const THREAD_AT = "2026-10-28T15:00:00.000Z"
const FIVE = "Webhook retries are capped at 5"
const FIVE_PARAGRAPH = `The payment processor sends a webhook for every payment event. ${FIVE}, with a backoff of 30 seconds.`
const THREE = "Decision: cap webhook retries at 3"
const CAP_MESSAGE = `Agreed. ${THREE}.`
// A decision of free text on how webhooks are retried, and another that would replace it.
const RETRIED = "How are failed webhooks retried?"
const BACKOFF = "failed webhooks are retried with a fixed backoff"
const JITTER = "failed webhooks are retried with jitter"
const FIXED = "Failed webhooks are retried with a fixed backoff"
/** When the readings by hand are stored, a minute apart: after every version a test writes. */
const READ_FROM = Date.UTC(2026, 10, 30, 12)
const MODEL = "made-up-quoll-mini"

const ASK: Written = { accountId: ACCOUNT, source: "slack", objectId: "message-ask", kind: "message" }
const REPLY: Written = { accountId: ACCOUNT, source: "slack", objectId: "message-reply", kind: "message" }
const BACKOFF_MESSAGE: Written = { accountId: ACCOUNT, source: "slack", objectId: "message-backoff", kind: "message" }
const JITTER_MESSAGE: Written = { accountId: ACCOUNT, source: "slack", objectId: "message-jitter", kind: "message" }
const MEETING_LINE: Written = { accountId: ACCOUNT, source: "meeting", objectId: "meeting-1:4", kind: "transcript_segment" }
const RUNBOOK: Written = { accountId: ACCOUNT, source: "notion", objectId: "doc-runbook", kind: "document" }
// A decision said in a meeting, in free text.
const SPOKEN = "we cap webhook retries per endpoint"
const READ_AT = new Date(READ_FROM).toISOString()

// Things the lookup of names can know, each by a name a question could fold to, and a line that names each of them.
const ISSUE_OBJECT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" }
const ENG_101: ItemNames = { key: "ENG-101", earlierKeys: [], containerId: null }
const PROJECT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "project:webhooks" }
const MAYA: PersonVersion = {
  accountId: ACCOUNT,
  source: "linear",
  ref: "user:maya",
  displayName: "Maya Okafor",
  handle: null,
  email: null,
  bot: false,
  at: DESIGN_AT,
  newest: true
}
const NAMING = { newest: true, at: DESIGN_AT }
const NAMES_MESSAGE = "Agreed with Maya Okafor: ENG-101 ships with webhook retries capped at 3."
const NAMES_QUOTE = "Maya Okafor: ENG-101 ships with webhook retries capped at 3"

/** What a statement of a reply says when nothing in it is the matter of a test: the thread's second line decides the cap. */
const DECIDES: ExtractedStatement = {
  line: 2,
  quote: THREE,
  basis: "The thread settles the retry cap.",
  speech_act: "decides",
  subject: "new",
  new_topic: QUESTION,
  predicate: "decision",
  value: THREE,
  person: "",
  date_phrase: "",
  date_iso: "",
  since_phrase: "",
  since_iso: "",
  replaces: ""
}

// A decision's checks ask the store nothing: a reading by hand is checked with lookups that know nobody.
const KNOWS_NOBODY: StatementLookups = {
  personNamed: () => undefined,
  personName: () => null,
  principalOf: () => undefined,
  identityIn: () => undefined,
  statesOf: () => [],
  readDate: (phrase, said) => resolveDatePhrase(phrase, { at: Date.parse(said), timeZone: "UTC", direction: "future" })
}

/** One stored version of an object, as the lines of a unit are read from it. */
interface Version {
  object: Written
  eventSeq: number
  text: string
  at: string
}

/** A unit as a test reads it: its key and kind, and the versions of its members in the order of its lines. */
interface TestUnit {
  key: string
  kind: ExtractedUnitKind
  versions: readonly Version[]
}

/** A statement of a reply: its line and quote, and what else differs from DECIDES; its value is its quote unless it says otherwise. */
type Stated = Pick<ExtractedStatement, "line" | "quote"> & Partial<ExtractedStatement>

/** What a reading by hand gave, and what it was handed. */
interface ReadingDone {
  passed: PassedStatement[]
  plan: DecisionPlan
  changed: FactKey[]
  stated: Map<string, string>
  readAt: string
}

/** A bench whose readings are stored from READ_FROM on. */
function readingBench(): Bench {
  return openBench(new FakeClock(READ_FROM))
}

/** Writes a version of an object that holds a text, as a unit's line is read from it. */
function stored(db: Db, object: Written, text: string, writtenAt: string): Version {
  return { object, eventSeq: writeVersion(db, object, text, writtenAt), text, at: writtenAt }
}

/** The design document whose second paragraph is the one given, at a time. */
function design(db: Db, paragraph: string, writtenAt = DESIGN_AT): Version {
  return stored(db, DESIGN, `Webhooks\n\n${paragraph}`, writtenAt)
}

function documentUnit(version: Version): TestUnit {
  return { key: `doc:${version.object.objectId}`, kind: "document", versions: [version] }
}

function threadUnit(...versions: Version[]): TestUnit {
  return { key: `thread:${versions[0]?.object.objectId ?? ""}`, kind: "thread", versions }
}

/** The thread on the cap: its question at 14:00, and its decision of 3 an hour later. */
function capThread(db: Db): { ask: Version; cap: Version; unit: TestUnit } {
  const ask = stored(db, ASK, "What should the webhook retry cap be?", "2026-10-28T14:00:00.000Z")
  const cap = stored(db, THREAD_MESSAGE, CAP_MESSAGE, THREAD_AT)
  return { ask, cap, unit: threadUnit(ask, cap) }
}

/** A reply added to a thread a day after its last line, which states nothing. */
function withReply(db: Db, unit: TestUnit): TestUnit {
  return { ...unit, versions: [...unit.versions, stored(db, REPLY, "Sounds good to me.", "2026-10-29T15:00:00.000Z")] }
}

/** The lines of a unit as the extraction model numbers them: a document's paragraphs, each message whole, a meeting's spoken. */
function unitContext({ key, kind, versions }: TestUnit, items: readonly ItemEntry[]): ExtractContext {
  const lines = versions.flatMap(({ object, eventSeq, text, at: writtenAt }) => {
    const parts = object.kind === "document" ? paragraphsOf(text) : [{ offset: 0, text }]
    return parts.map((part): Omit<ExtractLine, "n"> => ({
      objectId: object.objectId,
      eventSeq,
      ...part,
      at: writtenAt,
      day: writtenAt.slice(0, 10),
      by: kind === "meeting" ? "Them" : "Someone",
      authorIdentityId: null,
      spoken: kind === "meeting"
    }))
  })
  return {
    unit: { accountId: ACCOUNT, source: versions[0]?.object.source ?? "", unitKey: key },
    kind,
    title: key,
    memberEventIds: versions.map(({ object, eventSeq }) => `${object.objectId}@${eventSeq}`),
    lines: lines.map((line, index) => ({ ...line, n: index + 1 })),
    before: [],
    people: [],
    items: [...items],
    facts: [],
    sent: [],
    decisions: null
  }
}

/**
 * What a reading by hand is handed beside its unit and reply: the items its lines name, what its plan may ask and was answered, and what
 * the search found for a decision whose question names no topic.
 */
interface ReadingOptions {
  items?: readonly ItemEntry[]
  verdicts?: boolean
  judged?: ReadonlyMap<string, readonly Judged[]>
  searches?: boolean
  found?: ReadonlyMap<string, readonly string[]>
  timeZone?: string
}

/**
 * Reads a unit as a reading does by hand: its reply held to the checks, the first statement of each written decision found before the
 * store's transaction, then in it the plan of its decisions, stored in place of the unit's earlier readings, and the reading noted.
 */
async function readUnit(
  bench: Bench,
  unit: TestUnit,
  statements: readonly Stated[],
  { items = [], verdicts = false, judged = new Map(), searches = false, found = new Map(), timeZone = "UTC" }: ReadingOptions = {}
): Promise<ReadingDone> {
  const { db, clock } = bench
  const context = unitContext(unit, items)
  const reply = { claims: statements.map((statement) => ({ ...DECIDES, value: statement.quote, ...statement })) }
  const { passed } = checkStatements(reply, context, KNOWS_NOBODY)
  const stated = await firstStatedTimes({ db, clock }, writtenDecisionPlaces(reply, context))
  clock.advance(MINUTE)
  const readAt = new Date(clock.now()).toISOString()
  const derivationId = extractionDerivationIdOf(EXTRACTOR_VERSION, EXTRACT_PROMPT.version, MODEL, context.memberEventIds)
  return db.transaction(() => {
    const previous = unitRuns(db, context.unit)
    const reading = { derivationId, previous, at: readAt, timeZone, verdicts, searches, found, stated }
    const plan = planDecisions(db, passed, context, reading, judged)
    const changed = replaceDecidedReading(db, previous, claimsOf(passed, context, derivationId), plan, readAt)
    deleteExtractionRuns(db, previous)
    const run = { derivationId, ...context.unit, model: MODEL, promptVersion: EXTRACT_PROMPT.version, proposed: 0, kept: 0, at: readAt }
    insertExtractionRun(db, run, [...context.sent, ...plan.sent, ...plan.inherited])
    return { passed, plan, changed, stated, readAt }
  })
}

/** Where a quote stands in a stored version's text: at its first place there. */
function placeIn({ object, eventSeq, text }: Version, quote: string): StatementPlace {
  const quoteStart = text.indexOf(quote)
  if (quoteStart === -1) throw new Error("the quote is not in the version")
  const { accountId, source, objectId } = object
  return { accountId, source, objectId, eventSeq, quoteStart, quoteEnd: quoteStart + quote.length }
}

/** The topic a statement standing at a quote's first place in a version founds. */
function topicAt(version: Version, quote: string): string {
  return topicIdOf(placeIn(version, quote))
}

/** The believed stretches of a topic's decision, oldest first, in `believedOf`'s form. */
function decided(db: Db, topicId: string): string {
  return believedOf(db, { subjectId: topicId, predicate: "decision" })
}

/** The decision claims read from an object, of any reading, in the order of their ids. */
function decisionClaims(db: Db, { accountId, source, objectId }: Written): NewClaim[] {
  return objectClaims(db, { accountId, source, objectId }).filter(({ predicate }) => predicate === "decision")
}

/** The only decision claim read from an object. */
function onlyDecision(db: Db, object: Written): NewClaim {
  const [claim, other] = decisionClaims(db, object)
  if (claim === undefined || other !== undefined) throw new Error(`${object.objectId} holds no decision claim, or several`)
  return claim
}

/** Every question kept beside a decision claim. */
function keptQuestions(db: Db): { claimId: string; question: string; names: number }[] {
  return db.all("SELECT claim_id AS claimId, question, names FROM decision_question ORDER BY question, claim_id")
}

/** What the lookup of names gives for a name, as topics' ids. */
function topicsNamed(db: Db, name: string): string[] {
  return resolveName(db, name).map((match) => (match.kind === "entity" ? `${match.type} ${match.entityId}` : match.kind))
}

/** A due date of 2026-11-14 that a reading took from a message's first ten characters, about a subject. */
function dueOn(subjectId: string, { object, eventSeq, at: writtenAt }: Version): NewClaim {
  const { accountId, source, objectId } = object
  return {
    id: "claim-due",
    accountId,
    source,
    objectId,
    eventSeq,
    ordinal: 0,
    subjectId,
    predicate: "due_date",
    op: "set",
    valueKind: "date",
    valueKey: "2026-11-14",
    valueText: "2026-11-14",
    valueCategory: null,
    effectiveFrom: writtenAt,
    effectiveBasis: "stated",
    assertedAt: writtenAt,
    actorIdentityId: null,
    tier: 2,
    method: "llm",
    quote: { speechAct: "states", start: 0, end: 10 },
    derivationId: "reading-1"
  }
}

/** A decision of 5 on a topic that a test writes by hand, as a reading of a version's first ten characters would store it. */
function decisionOn(topicId: string, version: Version, id: string): NewClaim {
  return { ...dueOn(topicId, version), id, predicate: "decision", valueKind: "text", valueKey: "number:5", valueText: "capped at 5" }
}

/** The rows of a topic's facts, believed or retracted, as stored. */
function factRows(db: Db, topicId: string): unknown[] {
  return db.all("SELECT * FROM fact WHERE subject_id = ? ORDER BY id", topicId)
}

/** A side of a pair a plan lists: its line and day, and where in the line the decision's quote stands, at its first place there. */
function sideOf(line: string, day: string, quote: string): HeldSide {
  const start = line.indexOf(quote)
  if (start === -1) throw new Error("the quote is not in the line")
  return { line, day, quote: { start, end: start + quote.length } }
}

/** A verdict whose two quotes stood in their lines. */
function judgedAs(verdict: DecisionVerdict): JudgedPair {
  return { outcome: "judged", verdict, quotesFound: true }
}

/** The object a claim was read from, as a plan names it. */
function objectOf({ accountId, source, objectId }: ObjectRef): ObjectRef {
  return { accountId, source, objectId }
}

/** What the second of two readings by hand made of a pair a verdict was handed back on. */
interface JudgedReading {
  db: Db
  /** The topic of the decision in force, which the first reading founded. */
  topic: string
  /** The topic the decision read second would found. */
  own: string
  standing: NewClaim
  read: NewClaim
  plan: DecisionPlan
}

/**
 * Reads two free-text decisions on how failed webhooks are retried, the design document's fixed backoff of 2026-10-05 and a message's
 * jitter of 2026-10-28, and hands the second reading the verdict on the pair: the message is read second where `newerRead`.
 */
async function readJudged(newerRead: boolean, judged: JudgedPair): Promise<JudgedReading> {
  const bench = readingBench()
  const { db } = bench
  const backoff = design(db, `${FIXED}.`)
  const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
  const earlier = { version: backoff, unit: documentUnit(backoff), statement: { line: 2, quote: FIXED, speech_act: "states" as const } }
  const later = { version: jitter, unit: threadUnit(jitter), statement: { line: 1, quote: JITTER } }
  const [inForce, read] = newerRead ? [earlier, later] : [later, earlier]
  await readUnit(bench, inForce.unit, [{ ...inForce.statement, new_topic: RETRIED }])
  const standing = onlyDecision(db, inForce.version.object)
  const own = topicAt(read.version, read.statement.quote)
  const handed = new Map([[own, [{ standingClaimId: standing.id, judged }]]])

  const { plan } = await readUnit(bench, read.unit, [{ ...read.statement, new_topic: RETRIED }], { verdicts: true, judged: handed })

  return { db, topic: standing.subjectId, own, standing, read: onlyDecision(db, read.version.object), plan }
}

describe("planDecisions: which decisions a reading stores", () => {
  test("leaves and counts a decision on a known item, one said to commit or to report, and a new one whose question names what its quote does not", async () => {
    const bench = readingBench()
    const message = `${CAP_MESSAGE} And we drop the flag.`
    const minutes = stored(bench.db, THREAD_MESSAGE, message, THREAD_AT)
    const item: ItemEntry = {
      id: "S1",
      entityId: "entity-eng-101",
      type: "issue",
      key: "ENG-101",
      title: "Retry failed webhooks",
      object: ISSUE_OBJECT
    }

    const { passed, plan } = await readUnit(
      bench,
      threadUnit(minutes),
      [
        { line: 1, quote: THREE, subject: "S1", new_topic: "" },
        { line: 1, quote: THREE, speech_act: "commits", new_topic: "What retry cap was promised?" },
        { line: 1, quote: THREE, speech_act: "reports", new_topic: "What retry cap was reported?" },
        { line: 1, quote: THREE, new_topic: "Does Ravi cap webhook retries?" },
        { line: 1, quote: THREE, new_topic: "Will we cap webhook retries?" },
        { line: 1, quote: "we drop the flag", new_topic: "Can we drop the flag?" },
        { line: 1, quote: THREE, new_topic: QUESTION }
      ],
      { items: [item] }
    )

    expect(passed).toHaveLength(7)
    expect(plan.left).toBe(6)
    expect(plan.claims.map(({ subjectId, valueText }) => [subjectId, valueText])).toEqual([[topicAt(minutes, THREE), THREE]])
    expect(plan.questions.map(({ question, names }) => [question, names])).toEqual([[QUESTION, true]])
    expect(keptQuestions(bench.db).map(({ question }) => question)).toEqual([QUESTION])
  })

  test.each([
    { kind: "an issue's key", question: "ENG-101", name: (db: Db) => void nameItem(db, ISSUE_OBJECT, "issue", ENG_101, NAMING) },
    { kind: "a project's title", question: "Webhook retries", name: (db: Db) => void nameProject(db, PROJECT, "Webhook retries", NAMING) },
    { kind: "a person's name", question: "Maya Okafor", name: (db: Db) => void recordPerson(db, MAYA) }
  ])(
    "leaves a new decision whose question is $kind the lookup gives already, and keeps it where the lookup gives nothing",
    async ({ question, name }) => {
      const unnamed = readingBench()
      const named = readingBench()
      name(named.db)
      const statement = { line: 1, quote: NAMES_QUOTE, new_topic: question }

      const kept = await readUnit(unnamed, threadUnit(stored(unnamed.db, THREAD_MESSAGE, NAMES_MESSAGE, THREAD_AT)), [statement])
      const left = await readUnit(named, threadUnit(stored(named.db, THREAD_MESSAGE, NAMES_MESSAGE, THREAD_AT)), [statement])

      expect(kept.plan.left).toBe(0)
      expect(kept.plan.questions.map(({ question: asked, names }) => [asked, names])).toEqual([[question, true]])
      expect(left.plan).toMatchObject({ left: 1, claims: [], topics: [], questions: [] })
      expect(keptQuestions(named.db)).toEqual([])
      expect(resolveName(named.db, question)).toHaveLength(1)
    }
  )

  test("founds a topic of a written decides whose id is its place's and whose row holds no word, and stores its quote, value and first statement", async () => {
    const bench = readingBench()
    const { db } = bench
    const ask = stored(db, ASK, "What should the webhook retry cap be?", "2026-10-28T14:00:00.000Z")
    stored(db, THREAD_MESSAGE, CAP_MESSAGE, THREAD_AT)
    const edited = stored(db, THREAD_MESSAGE, `${CAP_MESSAGE} (edited)`, "2026-10-28T15:05:00.000Z")
    const topic = topicAt(edited, THREE)

    const { plan, readAt, stated } = await readUnit(bench, threadUnit(ask, edited), [{ line: 2, quote: THREE }])

    expect(stated.get(topic)).toBe(THREAD_AT)
    expect(plan.topics).toEqual([{ id: topic, createdAt: readAt }])
    expect(db.get("SELECT type, label, account_id AS accountId, object_id AS objectId FROM entity WHERE id = ?", topic)).toEqual({
      type: "topic",
      label: "",
      accountId: null,
      objectId: null
    })
    expect(readEntity(db, topic)?.label).toBe(QUESTION)
    expect(topicsNamed(db, "WHAT IS THE WEBHOOK-RETRY CAP")).toEqual([`topic ${topic}`])
    const claim = onlyDecision(db, THREAD_MESSAGE)
    expect(claim).toMatchObject({
      subjectId: topic,
      predicate: "decision",
      op: "set",
      valueKind: "text",
      valueText: THREE,
      valueKey: "number:3",
      valueCategory: null,
      tier: 2,
      effectiveBasis: "stated",
      effectiveFrom: THREAD_AT,
      assertedAt: edited.at,
      eventSeq: edited.eventSeq,
      ordinal: 8,
      method: "llm",
      quote: { speechAct: "decides", start: 8, end: 42 }
    })
    expect(storedVersion(db, edited.eventSeq)?.text?.slice(8, 42)).toBe(THREE)
    expect(keptQuestions(db)).toEqual([{ claimId: claim.id, question: QUESTION, names: 1 }])
    expect(decided(db, topic)).toBe("number:3[10-28T15:00,open)")
  })

  test("keeps a question on one line, without the marks that take no room", async () => {
    const bench = readingBench()
    const thread = capThread(bench.db)

    const { plan } = await readUnit(bench, thread.unit, [
      { line: 2, quote: THREE, new_topic: " What is the\nwebhook retry\u200b  cap?\u2028" }
    ])

    expect(plan.questions.map(({ question }) => question)).toEqual([QUESTION])
    expect(topicsNamed(bench.db, QUESTION)).toEqual([`topic ${topicAt(thread.cap, THREE)}`])
  })

  test.each([
    ['We go with "Postgres".', 'go with "Postgres"', 'go with "Postgres'],
    ["We go with “Postgres”.", "go with “Postgres”", "go with “Postgres"],
    ['We go with "Postgres."', 'go with "Postgres."', 'go with "Postgres'],
    ['"Postgres" it is, from today.', '"Postgres" it is', 'Postgres" it is'],
    ["“Postgres” it is, from today.", "“Postgres” it is", "Postgres” it is"],
    ['We go with "Postgres".', '"Postgres"', "Postgres"]
  ])("keys %j quoted as %j by the choice its line quotes, though the quote it stores is %j", async (line, quote, kept) => {
    const bench = readingBench()

    await readUnit(bench, threadUnit(stored(bench.db, THREAD_MESSAGE, line, THREAD_AT)), [{ line: 1, quote }])

    expect(onlyDecision(bench.db, THREAD_MESSAGE)).toMatchObject({ valueText: kept, valueKey: "choice:postgres" })
  })

  test.each([
    ['We go with "Postgres for the jobs queue" from next sprint on.', 'go with "Postgres for the jobs', "a quote that ends inside the run"],
    ['Okay, we keep "both regions for now.', 'we keep "both regions for now', "a quote mark the line never closes"]
  ])("keys %j quoted as %j as a sentence: %s", async (line, quote) => {
    const bench = readingBench()

    await readUnit(bench, threadUnit(stored(bench.db, THREAD_MESSAGE, line, THREAD_AT)), [{ line: 1, quote }])

    expect(onlyDecision(bench.db, THREAD_MESSAGE)).toMatchObject({ valueText: quote, valueKey: decisionSentenceKeyOf(quote) })
  })

  test("founds a topic of a written states too, dated from its version", async () => {
    const bench = readingBench()
    const version = design(bench.db, FIVE_PARAGRAPH)

    await readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])

    const claim = onlyDecision(bench.db, DESIGN)
    expect(claim).toMatchObject({ subjectId: topicAt(version, FIVE), valueKey: "number:5", effectiveBasis: "stated", tier: 2 })
    expect(claim.quote?.speechAct).toBe("states")
    expect(decided(bench.db, topicAt(version, FIVE))).toBe("number:5[10-05T14:00,open)")
  })

  test.each([
    { order: "the design document first", designFirst: true },
    { order: "the thread first", designFirst: false }
  ])(
    "files two typed decisions of one question, read with $order, on one topic: 3 now, and 5 before it until 3 was decided",
    async ({ designFirst }) => {
      const bench = readingBench()
      const { db } = bench
      const version = design(db, FIVE_PARAGRAPH)
      const thread = capThread(db)
      const readDesign = () => readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])
      const readThread = () => readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])

      await (designFirst ? readDesign() : readThread())
      await (designFirst ? readThread() : readDesign())

      const topic = designFirst ? topicAt(version, FIVE) : topicAt(thread.cap, THREE)
      expect([onlyDecision(db, DESIGN).subjectId, onlyDecision(db, THREAD_MESSAGE).subjectId]).toEqual([topic, topic])
      expect(decided(db, topic)).toBe("number:5[10-05T14:00,10-28T15:00) number:3[10-28T15:00,open)")
      const [key] = subjectTimeline(db, topic)?.keys ?? []
      expect(key?.current.map(({ valueKey }) => valueKey)).toEqual(["number:3"])
      expect(key?.replaced?.valueKey).toBe("number:5")
      const five = subjectFacts(db, topic).find(({ valueKey }) => valueKey === "number:5")
      expect(five).toMatchObject({
        validTo: THREAD_AT,
        closedBy: episodeIdOf({ subjectId: topic, predicate: "decision" }, "number:3", THREAD_AT)
      })
      for (const claim of [onlyDecision(db, DESIGN), onlyDecision(db, THREAD_MESSAGE)]) {
        const text = storedVersion(db, claim.eventSeq)?.text ?? ""
        expect(claim.quote).not.toBeNull()
        expect(locateQuote(text, claim.valueText)).toEqual({ found: "once", start: claim.quote?.start, end: claim.quote?.end })
      }
    }
  )

  test("files a spoken decision on its question's topic as a proposal that closes nothing, though it is free text, and one alone founds a proposed topic", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])
    await readUnit(bench, capThread(db).unit, [{ line: 2, quote: THREE }])
    const heard = (into: Db): TestUnit => ({
      key: "meeting:meeting-1:0",
      kind: "meeting",
      versions: [stored(into, MEETING_LINE, `So ${SPOKEN} then.`, "2026-11-02T10:00:00.000Z")]
    })
    const alone = readingBench()
    const meetingAlone = heard(alone.db)

    await readUnit(bench, heard(db), [{ line: 1, quote: SPOKEN }])
    await readUnit(alone, meetingAlone, [{ line: 1, quote: SPOKEN }])

    const topic = topicAt(version, FIVE)
    const proposed = `${decisionSentenceKeyOf(SPOKEN)}[11-02T10:00,open):proposed`
    expect(onlyDecision(db, MEETING_LINE)).toMatchObject({
      subjectId: topic,
      tier: 3,
      effectiveBasis: "said",
      effectiveFrom: "2026-11-02T10:00:00.000Z"
    })
    expect(decided(db, topic)).toBe(`number:5[10-05T14:00,10-28T15:00) number:3[10-28T15:00,open) ${proposed}`)
    expect(onlyDecision(alone.db, MEETING_LINE).subjectId).toBe(topicAt(meetingAlone.versions[0] ?? version, SPOKEN))
    expect(decided(alone.db, onlyDecision(alone.db, MEETING_LINE).subjectId)).toBe(proposed)
  })

  test("makes one stretch with two claims of two decisions of the same value", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, "Webhook retries are capped at 3, with a backoff of 30 seconds.")
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: "Webhook retries are capped at 3", speech_act: "states" }])
    await readUnit(bench, capThread(db).unit, [{ line: 2, quote: THREE }])

    const topic = topicAt(version, "Webhook retries are capped at 3")
    expect(decided(db, topic)).toBe("number:3[10-05T14:00,open)")
    const roles = db.all<{ claimId: string; role: string }>(
      `SELECT fc.claim_id AS claimId, fc.role FROM fact f JOIN fact_claim fc ON fc.fact_id = f.id
       WHERE f.subject_id = ? AND f.retracted_at IS NULL ORDER BY fc.role`,
      topic
    )
    expect(roles).toEqual([
      { claimId: onlyDecision(db, DESIGN).id, role: "basis" },
      { claimId: onlyDecision(db, THREAD_MESSAGE).id, role: "corroborates" }
    ])
  })

  test("founds a topic of its own, which its question does not name, for a free-text decision on a question whose decision is free text, asking nothing yet", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, `Failed webhooks are retried with a fixed backoff.`)
    await readUnit(bench, documentUnit(version), [
      { line: 2, quote: "Failed webhooks are retried with a fixed backoff", speech_act: "states", new_topic: RETRIED }
    ])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }])

    const first = topicAt(version, "Failed webhooks are retried with a fixed backoff")
    const split = topicAt(jitter, JITTER)
    expect(plan).toMatchObject({ asks: [], sent: [], left: 0, topics: [{ id: split }] })
    expect(plan.questions.map(({ question, names }) => [question, names])).toEqual([[RETRIED, false]])
    expect(topicsNamed(db, RETRIED)).toEqual([`topic ${first}`])
    expect(readEntity(db, split)?.label).toBe(RETRIED)
    expect(decided(db, first)).toBe(`${decisionSentenceKeyOf(BACKOFF)}[10-05T14:00,open)`)
    expect(decided(db, split)).toBe(`${decisionSentenceKeyOf(JITTER)}[10-28T15:00,open)`)

    const keep = stored(db, BACKOFF_MESSAGE, `We keep it: ${BACKOFF}.`, "2026-11-02T10:00:00.000Z")
    await readUnit(bench, threadUnit(keep), [{ line: 1, quote: BACKOFF, new_topic: RETRIED }])

    expect(onlyDecision(db, BACKOFF_MESSAGE).subjectId).toBe(first)
    expect(decided(db, first)).toBe(`${decisionSentenceKeyOf(BACKOFF)}[10-05T14:00,open)`)
  })

  test.each([
    { which: "the one in force is free text and the new one typed", inForce: "Webhook retries are capped per endpoint", said: CAP_MESSAGE },
    {
      which: "the one in force is typed and the new one free text",
      inForce: FIVE,
      said: "Agreed. Decision: cap webhook retries per endpoint."
    }
  ])("founds a topic of its own, which its question does not name, where $which", async ({ inForce, said }) => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, `${inForce}, with a backoff of 30 seconds.`)
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: inForce, speech_act: "states" }])
    const message = stored(db, THREAD_MESSAGE, said, THREAD_AT)
    const quote = said.slice("Agreed. ".length, -1)

    const { plan, readAt } = await readUnit(bench, threadUnit(message), [{ line: 1, quote }])

    expect(plan.topics).toEqual([{ id: topicAt(message, quote), createdAt: readAt }])
    expect(plan.questions.map(({ names }) => names)).toEqual([false])
    expect(topicsNamed(db, QUESTION)).toEqual([`topic ${topicAt(version, inForce)}`])
  })

  test("founds a topic of its own for a decision of another value at the very instant of the one in force, from another object", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, FIVE_PARAGRAPH, THREAD_AT)
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])
    const thread = capThread(db)

    const { plan } = await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])

    expect(plan.questions.map(({ names }) => names)).toEqual([false])
    expect(decided(db, topicAt(version, FIVE))).toBe("number:5[10-28T15:00,open)")
    expect(decided(db, topicAt(thread.cap, THREE))).toBe("number:3[10-28T15:00,open)")
    expect(topicsNamed(db, QUESTION)).toEqual([`topic ${topicAt(version, FIVE)}`])
  })

  test("founds a topic of its own, which its question does not name, where the question names two topics", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    const named = ["topic-by-hand-1", "topic-by-hand-2"]
    for (const [index, topic] of named.entries()) {
      foundTopic(db, { id: topic, createdAt: READ_AT })
      insertClaim(db, decisionOn(topic, thread.ask, `claim-by-hand-${index}`))
    }
    keepQuestions(db, [
      { claimId: "claim-by-hand-0", question: QUESTION, names: true },
      { claimId: "claim-by-hand-1", question: QUESTION, names: true }
    ])

    const { plan } = await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])

    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual([topicAt(thread.cap, THREE)])
    expect(plan.questions.map(({ names }) => names)).toEqual([false])
    expect(topicsNamed(db, QUESTION).sort()).toEqual(named.map((topic) => `topic ${topic}`).sort())
  })

  test("keeps the question of a statement read before as naming nothing where a statement before it in the reply founded a topic by it", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE, new_topic: "How many webhook retries do we allow?" }])
    const reply = stored(db, REPLY, "We cap invoice retries at 2.", "2026-10-29T15:00:00.000Z")
    const unit = { ...thread.unit, versions: [...thread.unit.versions, reply] }

    const { plan } = await readUnit(bench, unit, [
      { line: 3, quote: "cap invoice retries at 2" },
      { line: 2, quote: THREE }
    ])

    const founded = topicAt(reply, "cap invoice retries at 2")
    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual([founded, topicAt(thread.cap, THREE)])
    expect(plan.questions.map(({ question, names }) => [question, names])).toEqual([
      [QUESTION, true],
      [QUESTION, false]
    ])
    expect(topicsNamed(db, QUESTION)).toEqual([`topic ${founded}`])
  })

  test("skips a claim the plan already holds: the same words listed again under another question", async () => {
    const bench = readingBench()
    const thread = capThread(bench.db)

    const { passed, plan } = await readUnit(bench, thread.unit, [
      { line: 2, quote: THREE },
      { line: 2, quote: THREE, new_topic: "How many webhook retries do we allow?" }
    ])

    expect(passed).toHaveLength(2)
    expect(plan.claims).toHaveLength(1)
    expect(plan.questions.map(({ question }) => question)).toEqual([QUESTION])
    expect(onlyDecision(bench.db, THREAD_MESSAGE).subjectId).toBe(topicAt(thread.cap, THREE))
  })
})

describe("planDecisions: a statement read again", () => {
  test("keeps its claim id, topic, tier, value, time and facts when its thread is read again with a reply", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const before = onlyDecision(db, THREAD_MESSAGE)
    const topic = topicAt(thread.cap, THREE)
    const facts = factRows(db, topic)

    const { plan } = await readUnit(bench, withReply(db, thread.unit), [{ line: 2, quote: THREE }])

    const after = onlyDecision(db, THREAD_MESSAGE)
    expect(plan.topics).toEqual([])
    expect(after.derivationId).not.toBe(before.derivationId)
    expect({ ...after, derivationId: before.derivationId }).toEqual(before)
    expect(factRows(db, topic)).toEqual(facts)
  })

  test("stays where it was read with another question, the decision it closed stays closed, and the topic goes by both questions", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const topic = topicAt(version, FIVE)
    const other = "How many times is a webhook retried?"

    await readUnit(bench, withReply(db, thread.unit), [{ line: 2, quote: THREE, new_topic: other }])

    expect(onlyDecision(db, THREAD_MESSAGE).subjectId).toBe(topic)
    expect(decided(db, topic)).toBe("number:5[10-05T14:00,10-28T15:00) number:3[10-28T15:00,open)")
    expect(topicsNamed(db, QUESTION)).toEqual([`topic ${topic}`])
    expect(topicsNamed(db, other)).toEqual([`topic ${topic}`])
  })

  test("stays where it was read with a question that now fails the check of its words, with no question kept", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const before = onlyDecision(db, THREAD_MESSAGE)

    const { plan } = await readUnit(bench, withReply(db, thread.unit), [
      { line: 2, quote: THREE, new_topic: "Will we cap webhook retries?" }
    ])

    expect(plan.left).toBe(0)
    expect(onlyDecision(db, THREAD_MESSAGE).id).toBe(before.id)
    expect(keptQuestions(db)).toEqual([])
    expect(readEntity(db, topicAt(thread.cap, THREE))?.label).toBe("")
  })

  test("files a statement on the topic its own place founded before, though its question is not kept now", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const replied = withReply(db, thread.unit)
    await readUnit(bench, replied, [])
    const topic = topicAt(thread.cap, THREE)

    const { plan } = await readUnit(bench, replied, [{ line: 2, quote: THREE, new_topic: "Will we cap webhook retries?" }])

    expect(plan).toMatchObject({ left: 0, topics: [], questions: [] })
    expect(onlyDecision(db, THREAD_MESSAGE).subjectId).toBe(topic)
    expect(decided(db, topic)).toBe("number:3[10-28T15:00,open)")
  })

  test("tells two decisions of one version of a document apart when it is read again", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const version = design(db, "Webhook retries are capped at 3.\n\nFailed webhooks are retried with a fixed backoff.")
    const capped = { line: 2, quote: "Webhook retries are capped at 3", speech_act: "states" as const }
    const retried = {
      line: 3,
      quote: "Failed webhooks are retried with a fixed backoff",
      speech_act: "states" as const,
      new_topic: RETRIED
    }
    await readUnit(bench, documentUnit(version), [capped, retried])

    const { plan } = await readUnit(bench, documentUnit(version), [{ ...capped, new_topic: "Will we cap webhook retries?" }, retried])

    expect(plan.left).toBe(0)
    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual([
      topicAt(thread.cap, THREE),
      topicAt(version, "Failed webhooks are retried with a fixed backoff")
    ])
  })

  test("takes the time of the earliest claim of a statement read before", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    const window: TestUnit = { key: `window:launch:${THREAD_AT}`, kind: "window", versions: [thread.cap] }
    await readUnit(bench, window, [{ line: 1, quote: THREE }])
    const earlier = "2026-10-27T15:00:00.000Z"
    insertClaim(db, { ...onlyDecision(db, THREAD_MESSAGE), id: "claim-by-hand", effectiveFrom: earlier, derivationId: "reading-by-hand" })

    const { plan } = await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])

    expect(plan.claims.map(({ subjectId, effectiveFrom }) => [subjectId, effectiveFrom])).toEqual([[topicAt(thread.cap, THREE), earlier]])
  })

  test("files a statement whose earlier claims speak of two topics as one not read before: on the topic its own place founded", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    foundTopic(db, { id: "topic-by-hand", createdAt: READ_AT })
    const elsewhere = {
      ...onlyDecision(db, THREAD_MESSAGE),
      id: "claim-by-hand",
      subjectId: "topic-by-hand",
      derivationId: "reading-by-hand"
    }
    insertClaim(db, { ...elsewhere, effectiveFrom: "2026-10-27T15:00:00.000Z" })

    const { plan } = await readUnit(bench, withReply(db, thread.unit), [{ line: 2, quote: THREE }])

    expect(plan.claims.map(({ subjectId, effectiveFrom }) => [subjectId, effectiveFrom])).toEqual([[topicAt(thread.cap, THREE), THREAD_AT]])
  })

  test("joins the topic its question names where the decision in force there is this statement, quoted otherwise in another unit", async () => {
    const bench = readingBench()
    const { db } = bench
    const version = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(version), [{ line: 2, quote: FIVE, speech_act: "states" }])
    const thread = capThread(db)
    const window: TestUnit = { key: `window:launch:${THREAD_AT}`, kind: "window", versions: [thread.cap] }
    await readUnit(bench, window, [{ line: 1, quote: THREE }])
    foundTopic(db, { id: "topic-by-hand", createdAt: READ_AT })
    insertClaim(db, {
      ...onlyDecision(db, THREAD_MESSAGE),
      id: "claim-by-hand",
      subjectId: "topic-by-hand",
      derivationId: "reading-by-hand"
    })
    const unvalued = "Agreed. Decision: cap webhook retries"

    const { plan } = await readUnit(bench, thread.unit, [{ line: 2, quote: unvalued }])

    expect(plan.claims.map(({ subjectId, valueKey }) => [subjectId, valueKey])).toEqual([
      [topicAt(version, FIVE), decisionSentenceKeyOf(unvalued)]
    ])
  })

  test("keeps the earlier claim's time where the walk back now finds a later first statement", async () => {
    const bench = readingBench()
    const { db } = bench
    const first = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
    design(db, "The payment processor sends a webhook for every payment event.", "2026-10-12T14:00:00.000Z")
    const restored = design(db, FIVE_PARAGRAPH, "2026-10-20T14:00:00.000Z")

    const { stated } = await readUnit(bench, documentUnit(restored), [{ line: 2, quote: FIVE, speech_act: "states" }])

    expect(stated.get(topicAt(restored, FIVE))).toBe("2026-10-20T14:00:00.000Z")
    expect(onlyDecision(db, DESIGN)).toMatchObject({
      subjectId: topicAt(first, FIVE),
      effectiveFrom: DESIGN_AT,
      eventSeq: restored.eventSeq
    })
    expect(decided(db, topicAt(first, FIVE))).toBe("number:5[10-05T14:00,open)")
  })

  test.each([
    { order: "its window, then its thread", windowFirst: true },
    { order: "its thread, then its window", windowFirst: false }
  ])(
    "files a message read in $order on one topic, which keeps the thread's question once the window no longer states it",
    async ({ windowFirst }) => {
      const bench = readingBench()
      const { db } = bench
      const thread = capThread(db)
      const window: TestUnit = { key: `window:launch:${THREAD_AT}`, kind: "window", versions: [thread.cap] }
      const inThread = "How many webhook retries do we allow?"
      const readWindow = () => readUnit(bench, window, [{ line: 1, quote: THREE }])
      const readThread = () => readUnit(bench, thread.unit, [{ line: 2, quote: THREE, new_topic: inThread }])

      await (windowFirst ? readWindow() : readThread())
      await (windowFirst ? readThread() : readWindow())

      const topic = topicAt(thread.cap, THREE)
      expect(decisionClaims(db, THREAD_MESSAGE).map(({ subjectId }) => subjectId)).toEqual([topic, topic])
      expect(decided(db, topic)).toBe("number:3[10-28T15:00,open)")
      expect(topicsNamed(db, QUESTION)).toEqual([`topic ${topic}`])
      expect(topicsNamed(db, inThread)).toEqual([`topic ${topic}`])

      await readUnit(bench, window, [])

      expect(readEntity(db, topic)?.label).toBe(inThread)
      expect(topicsNamed(db, inThread)).toEqual([`topic ${topic}`])
      expect(topicsNamed(db, QUESTION)).toEqual([])
    }
  )

  test("keeps the topic, date and value of a document saved again with its sentence unchanged and its question worded otherwise", async () => {
    const bench = readingBench()
    const { db } = bench
    const first = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
    await readUnit(bench, capThread(db).unit, [{ line: 2, quote: THREE }])
    const saved = stored(db, DESIGN, `Webhooks\n\nRead this before the cutover.\n\n${FIVE_PARAGRAPH}`, "2026-11-01T09:00:00.000Z")
    const other = "How many retries does a webhook get?"

    await readUnit(bench, documentUnit(saved), [{ line: 3, quote: FIVE, speech_act: "states", new_topic: other }])

    const topic = topicAt(first, FIVE)
    expect(onlyDecision(db, DESIGN)).toMatchObject({
      subjectId: topic,
      effectiveFrom: DESIGN_AT,
      valueKey: "number:5",
      eventSeq: saved.eventSeq
    })
    expect(decided(db, topic)).toBe("number:5[10-05T14:00,10-28T15:00) number:3[10-28T15:00,open)")
    expect(topicsNamed(db, other)).toEqual([`topic ${topic}`])
  })

  test("files a document's changed sentence on the topic its question names, with no stretch replaced: a known limit", async () => {
    const bench = readingBench()
    const { db } = bench
    const first = design(db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
    const changed = design(db, FIVE_PARAGRAPH.replace("at 5", "at 4"), "2026-10-20T14:00:00.000Z")

    await readUnit(bench, documentUnit(changed), [{ line: 2, quote: "Webhook retries are capped at 4", speech_act: "states" }])

    const topic = topicAt(first, FIVE)
    expect(onlyDecision(db, DESIGN).subjectId).toBe(topic)
    expect(decided(db, topic)).toBe("number:4[10-20T14:00,open)")
    expect(subjectTimeline(db, topic)?.keys[0]?.replaced).toBeNull()
  })

  test("reads the decision in force without the readings a reading replaces: a document's changed free text joins its topic", async () => {
    const bench = readingBench()
    const { db } = bench
    const first = design(db, "Failed webhooks are retried with a fixed backoff.")
    await readUnit(bench, documentUnit(first), [
      { line: 2, quote: "Failed webhooks are retried with a fixed backoff", speech_act: "states", new_topic: RETRIED }
    ])
    const changed = design(db, "Failed webhooks are retried with jitter.", "2026-10-20T14:00:00.000Z")

    const { plan } = await readUnit(bench, documentUnit(changed), [
      { line: 2, quote: "Failed webhooks are retried with jitter", speech_act: "states", new_topic: RETRIED }
    ])

    const topic = topicAt(first, "Failed webhooks are retried with a fixed backoff")
    expect(plan.topics).toEqual([])
    expect(onlyDecision(db, DESIGN).subjectId).toBe(topic)
    expect(decided(db, topic)).toBe(`${decisionSentenceKeyOf(JITTER)}[10-20T14:00,open)`)
  })

  test("does not match a statement across versions where the new version holds its sentence twice: it lands by its question", async () => {
    const twice = `${FIVE_PARAGRAPH}\n\nTo repeat: ${FIVE}.`
    const other = "How many retries does a webhook get?"
    const landings = await Promise.all(
      [QUESTION, other].map(async (question) => {
        const bench = readingBench()
        const first = design(bench.db, FIVE_PARAGRAPH)
        await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
        const saved = design(bench.db, twice, "2026-11-01T09:00:00.000Z")
        await readUnit(bench, documentUnit(saved), [{ line: 2, quote: FIVE, speech_act: "states", new_topic: question }])
        const subject = onlyDecision(bench.db, DESIGN).subjectId
        return subject === topicAt(first, FIVE) ? "the first topic" : subject === topicAt(saved, FIVE) ? "its own" : subject
      })
    )

    expect(landings).toEqual(["the first topic", "its own"])
  })

  test("does not match a statement across versions where the earlier version holds its sentence twice: it lands by its question", async () => {
    const twice = `${FIVE_PARAGRAPH}\n\nTo repeat: ${FIVE}.`
    const other = "How many retries does a webhook get?"
    const landings = await Promise.all(
      [QUESTION, other].map(async (question) => {
        const bench = readingBench()
        const first = design(bench.db, twice)
        await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
        const saved = design(bench.db, FIVE_PARAGRAPH, "2026-11-01T09:00:00.000Z")
        await readUnit(bench, documentUnit(saved), [{ line: 2, quote: FIVE, speech_act: "states", new_topic: question }])
        const subject = onlyDecision(bench.db, DESIGN).subjectId
        return subject === topicAt(first, FIVE) ? "the first topic" : subject === topicAt(saved, FIVE) ? "its own" : subject
      })
    )

    expect(landings).toEqual(["the first topic", "its own"])
  })

  test("does not match a statement across versions whose quote is only a part of the earlier claim's: it lands by its question", async () => {
    const bench = readingBench()
    const first = design(bench.db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(first), [{ line: 2, quote: `${FIVE}, with a backoff of 30 seconds`, speech_act: "states" }])
    const saved = design(bench.db, `${FIVE}.`, "2026-11-01T09:00:00.000Z")

    await readUnit(bench, documentUnit(saved), [
      { line: 2, quote: FIVE, speech_act: "states", new_topic: "How many retries does a webhook get?" }
    ])

    expect(onlyDecision(bench.db, DESIGN)).toMatchObject({ subjectId: topicAt(saved, FIVE), valueKey: "number:5" })
  })

  test("does not match a statement across versions whose quote adds a condition to the earlier claim's: it lands by its question, with its own value", async () => {
    const longer = `${FIVE} unless a merchant opts out`
    const bench = readingBench()
    const first = design(bench.db, FIVE_PARAGRAPH)
    await readUnit(bench, documentUnit(first), [{ line: 2, quote: FIVE, speech_act: "states" }])
    const saved = design(bench.db, `${longer}.`, "2026-11-01T09:00:00.000Z")

    await readUnit(bench, documentUnit(saved), [
      { line: 2, quote: longer, speech_act: "states", new_topic: "How many retries does a webhook get?" }
    ])

    expect(onlyDecision(bench.db, DESIGN)).toMatchObject({ subjectId: topicAt(saved, longer), valueKey: decisionSentenceKeyOf(longer) })
  })

  test("leaves a topic whose statement a re-read no longer lists with its decision retracted, no label and no name", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    await readUnit(bench, thread.unit, [{ line: 2, quote: THREE }])
    const topic = topicAt(thread.cap, THREE)

    const { changed } = await readUnit(bench, withReply(db, thread.unit), [])

    expect(changed).toEqual([{ subjectId: topic, predicate: "decision" }])
    expect(db.get("SELECT type FROM entity WHERE id = ?", topic)).toEqual({ type: "topic" })
    expect(decided(db, topic)).toBe("")
    expect(db.get("SELECT count(*) AS retracted FROM fact WHERE subject_id = ? AND retracted_at IS NOT NULL", topic)).toEqual({
      retracted: 1
    })
    expect(readEntity(db, topic)?.label).toBe("")
    expect(topicsNamed(db, QUESTION)).toEqual([])
  })

  test("files two free-text decisions a thread gives one question on one topic, the later closing the earlier, read once and again", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = stored(db, BACKOFF_MESSAGE, `Decision: ${BACKOFF}.`, "2026-10-20T15:00:00.000Z")
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const unit = threadUnit(backoff, jitter)
    const statements = [
      { line: 1, quote: BACKOFF, new_topic: RETRIED },
      { line: 2, quote: JITTER, new_topic: RETRIED }
    ]
    const topic = topicAt(backoff, BACKOFF)
    const both = `${decisionSentenceKeyOf(BACKOFF)}[10-20T15:00,10-28T15:00) ${decisionSentenceKeyOf(JITTER)}[10-28T15:00,open)`

    const once = await readUnit(bench, unit, statements)
    const facts = factRows(db, topic)
    const again = await readUnit(bench, withReply(db, unit), statements)

    expect(once.plan.claims.map(({ subjectId }) => subjectId)).toEqual([topic, topic])
    expect(again.plan.claims.map(({ subjectId }) => subjectId)).toEqual([topic, topic])
    expect([once.plan.asks, again.plan.asks]).toEqual([[], []])
    expect(decided(db, topic)).toBe(both)
    expect(factRows(db, topic)).toEqual(facts)
  })
})

describe("planDecisions: a pair only a verdict can tell apart", () => {
  const NEWER = { order: "the later read second", newerRead: true }
  const OLDER = { order: "the earlier read second", newerRead: false }
  const FIXED_KEY = decisionSentenceKeyOf(FIXED)
  const JITTER_KEY = decisionSentenceKeyOf(JITTER)

  test("asks for a verdict on a free-text pair, the earlier its older side, and files the decision read on its own topic until one is handed back", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = stored(db, DESIGN, `Webhooks\n\n${FIXED}.\n\nWe review this after launch.`, DESIGN_AT)
    await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

    const { plan, readAt } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

    const own = topicAt(jitter, JITTER)
    expect(plan.asks).toEqual([
      {
        placeId: own,
        standingClaimId: onlyDecision(db, DESIGN).id,
        standing: { accountId: ACCOUNT, source: "notion", objectId: "doc-webhooks" },
        pair: {
          question: RETRIED,
          older: sideOf(`${FIXED}.`, "2026-10-05", FIXED),
          newer: sideOf(`Decision: ${JITTER}.`, "2026-10-28", JITTER)
        }
      }
    ])
    expect(plan.topics).toEqual([{ id: own, createdAt: readAt }])
    expect(plan.sent).toEqual([])
    expect(plan.questions.map(({ names }) => names)).toEqual([false])
    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(own)
    expect(topicsNamed(db, RETRIED)).toEqual([`topic ${topicAt(backoff, FIXED)}`])
  })

  test("puts an edited message's changed free-text decision to the verdict against its earlier version's, read in another unit, closing nothing yet", async () => {
    const bench = readingBench()
    const { db } = bench
    const first = stored(db, BACKOFF_MESSAGE, `Decision: ${BACKOFF}.`, "2026-10-20T15:00:00.000Z")
    const window: TestUnit = { key: "window:launch:2026-10-20T15:00:00.000Z", kind: "window", versions: [first] }
    await readUnit(bench, window, [{ line: 1, quote: BACKOFF, new_topic: RETRIED }])
    const standing = onlyDecision(db, BACKOFF_MESSAGE)
    const edited = stored(db, BACKOFF_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

    const { plan } = await readUnit(bench, threadUnit(edited), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

    expect(plan.asks.map(({ standingClaimId, pair }) => [standingClaimId, pair.older.line, pair.newer.line])).toEqual([
      [standing.id, `Decision: ${BACKOFF}.`, `Decision: ${JITTER}.`]
    ])
    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual([topicAt(edited, JITTER)])
    expect(decided(db, standing.subjectId)).toBe(`${decisionSentenceKeyOf(BACKOFF)}[10-20T15:00,open)`)
  })

  test("puts a message in force to the verdict whole, a blank line in it included, as the newer side where the decision read is older", async () => {
    const bench = readingBench()
    const { db } = bench
    const said = `Decision: ${JITTER}.\n\nWe can revisit this after launch.`
    const jitter = stored(db, JITTER_MESSAGE, said, THREAD_AT)
    await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }])
    const backoff = design(db, `${FIXED}.`)

    const { plan } = await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }], {
      verdicts: true
    })

    expect(plan.asks.map(({ placeId, pair }) => [placeId, pair])).toEqual([
      [
        topicAt(backoff, FIXED),
        { question: RETRIED, older: sideOf(`${FIXED}.`, "2026-10-05", FIXED), newer: sideOf(said, "2026-10-28", JITTER) }
      ]
    ])
  })

  test.each([
    { zone: "Asia/Tokyo", day: "2026-10-29" },
    { zone: "UTC", day: "2026-10-28" }
  ])(
    "gives a side the day its decision was first stated in the reading's zone: 23:30 UTC on 2026-10-28 is $day in $zone",
    async ({ zone, day }) => {
      const bench = readingBench()
      const { db } = bench
      const backoff = design(db, `${FIXED}.`)
      await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
      const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, "2026-10-28T23:30:00.000Z")

      const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], {
        verdicts: true,
        timeZone: zone
      })

      expect(plan.asks.map(({ pair }) => [pair.older.day, pair.newer.day])).toEqual([["2026-10-05", day]])
    }
  )

  test(`asks at most ${MOST_VERDICTS} verdicts a reading, and files a fifth pair on its own topic with no ask`, async () => {
    const bench = readingBench()
    const { db } = bench
    const things = ["webhooks", "invoices", "refunds", "payouts", "exports"]
    const fixedQuote = (thing: string) => `Failed ${thing} are retried with a fixed backoff`
    const jitterQuote = (thing: string) => `Failed ${thing} are retried with jitter`
    const statesOf = (quoteOf: (thing: string) => string) =>
      things.map((thing, index): Stated => ({
        line: index + 1,
        quote: quoteOf(thing),
        speech_act: "states",
        new_topic: `How are failed ${thing} retried?`
      }))
    const fixed = stored(db, DESIGN, things.map((thing) => `${fixedQuote(thing)}.`).join("\n\n"), DESIGN_AT)
    await readUnit(bench, documentUnit(fixed), statesOf(fixedQuote))
    const runbook = stored(db, RUNBOOK, things.map((thing) => `${jitterQuote(thing)}.`).join("\n\n"), THREAD_AT)

    const { plan } = await readUnit(bench, documentUnit(runbook), statesOf(jitterQuote), { verdicts: true })

    const owns = things.map((thing) => topicAt(runbook, jitterQuote(thing)))
    expect(plan.asks.map(({ placeId }) => placeId)).toEqual(owns.slice(0, MOST_VERDICTS))
    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual(owns)
    expect(plan.topics.map(({ id }) => id)).toEqual(owns)
    expect(plan.questions.map(({ names }) => names)).toEqual(things.map(() => false))
  })

  test.each([NEWER, OLDER])(
    "files the decision read on the topic, with $order, where the verdict says the later supersedes: the earlier closed at the later's time",
    async ({ newerRead }) => {
      const { db, topic, standing, read, plan } = await readJudged(newerRead, judgedAs("supersedes"))

      expect(read).toMatchObject({ subjectId: topic, tier: 2, valueKey: newerRead ? JITTER_KEY : FIXED_KEY })
      expect(decided(db, topic)).toBe(`${FIXED_KEY}[10-05T14:00,10-28T15:00) ${JITTER_KEY}[10-28T15:00,open)`)
      expect(plan.topics).toEqual([])
      expect(plan.questions.map(({ names }) => names)).toEqual([true])
      expect(plan.asks).toEqual([])
      expect(plan.sent).toEqual([objectOf(standing)])
    }
  )

  test.each([NEWER, OLDER])(
    "files the decision read on the topic with the value of the one in force, with $order, where the verdict says both decide the same: one stretch",
    async ({ newerRead }) => {
      const { db, topic, standing, read, plan } = await readJudged(newerRead, judgedAs("same"))

      expect(read).toMatchObject({ subjectId: topic, tier: 2, valueKey: standing.valueKey })
      expect(decided(db, topic)).toBe(`${standing.valueKey}[10-05T14:00,open)`)
      expect(plan.sent).toEqual([objectOf(standing)])
    }
  )

  test("files a later decision the verdict says conflicts with the one in force on the topic one tier weaker: proposed beside it, closing nothing", async () => {
    const { db, topic, standing, read, plan } = await readJudged(true, judgedAs("conflicts"))

    expect(read).toMatchObject({ subjectId: topic, tier: 3, valueKey: JITTER_KEY })
    expect(decided(db, topic)).toBe(`${FIXED_KEY}[10-05T14:00,open) ${JITTER_KEY}[10-28T15:00,open):proposed`)
    expect(plan.questions.map(({ names }) => names)).toEqual([true])
    expect(plan.sent).toEqual([objectOf(standing)])
  })

  const quoteNotFound: JudgedPair = { outcome: "judged", verdict: "supersedes", quotesFound: false }
  test.each([
    { ...OLDER, outcome: "conflicts", judged: judgedAs("conflicts") },
    { ...NEWER, outcome: "compatible", judged: judgedAs("compatible") },
    { ...OLDER, outcome: "compatible", judged: judgedAs("compatible") },
    { ...NEWER, outcome: "scoped", judged: judgedAs("scoped") },
    { ...OLDER, outcome: "scoped", judged: judgedAs("scoped") },
    { ...NEWER, outcome: "supersedes on a quote not found", judged: quoteNotFound },
    { ...OLDER, outcome: "supersedes on a quote not found", judged: quoteNotFound },
    { ...NEWER, outcome: "a reply that could not be read", judged: { outcome: "unanswered", why: "unreadable" } as const },
    { ...OLDER, outcome: "a refusal", judged: { outcome: "unanswered", why: "refused" } as const },
    { ...NEWER, outcome: "a request refused as bad", judged: { outcome: "unanswered", why: "bad_request" } as const }
  ])(
    "files the decision read on a topic of its own, which its question does not name, where the verdict is $outcome with $order",
    async ({ newerRead, judged }) => {
      const { db, topic, own, standing, read, plan } = await readJudged(newerRead, judged)
      const [inForceFrom, readFrom] = newerRead ? ["10-05T14:00", "10-28T15:00"] : ["10-28T15:00", "10-05T14:00"]

      expect(read).toMatchObject({ subjectId: own, tier: 2 })
      expect(plan.topics.map(({ id }) => id)).toEqual([own])
      expect(plan.questions.map(({ names }) => names)).toEqual([false])
      expect(topicsNamed(db, RETRIED)).toEqual([`topic ${topic}`])
      expect(decided(db, topic)).toBe(`${standing.valueKey}[${inForceFrom},open)`)
      expect(decided(db, own)).toBe(`${read.valueKey}[${readFrom},open)`)
      expect(plan.asks).toEqual([])
      expect(plan.sent).toEqual([objectOf(standing)])
    }
  )

  test("does not file a decision by a verdict handed back against another decision than the one in force now: it asks again, on its own topic", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = design(db, `${FIXED}.`)
    await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const judged = new Map([[topicAt(jitter, JITTER), [{ standingClaimId: "claim-in-force-no-longer", judged: judgedAs("supersedes") }]]])

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true, judged })

    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(topicAt(jitter, JITTER))
    expect(plan.asks.map(({ standingClaimId }) => standingClaimId)).toEqual([onlyDecision(db, DESIGN).id])
    expect(plan.sent).toEqual([])
    expect(decided(db, topicAt(backoff, FIXED))).toBe(`${FIXED_KEY}[10-05T14:00,open)`)
  })

  test("carries what the reading that filed a statement by a verdict was sent to the reading that keeps that filing, asking nothing", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = design(db, `${FIXED}.`)
    await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
    const standing = onlyDecision(db, DESIGN)
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const judged = new Map([[topicAt(jitter, JITTER), [{ standingClaimId: standing.id, judged: judgedAs("same") }]]])
    const statement = { line: 1, quote: JITTER, new_topic: RETRIED }
    const first = await readUnit(bench, threadUnit(jitter), [statement], { verdicts: true, judged })

    const { plan } = await readUnit(bench, withReply(db, threadUnit(jitter)), [statement], { verdicts: true })

    expect(first.plan.sent).toEqual([objectOf(standing)])
    expect(onlyDecision(db, JITTER_MESSAGE)).toMatchObject({ subjectId: standing.subjectId, valueKey: standing.valueKey })
    expect([plan.asks, plan.sent, plan.inherited]).toEqual([[], [], [objectOf(standing)]])
  })

  test("names the object of the decisions in force once among what the reading was shaped by, however many pairs were judged against it", async () => {
    const bench = readingBench()
    const { db } = bench
    const invoices = "Failed invoices are retried with a fixed backoff"
    const both = stored(db, DESIGN, `Webhooks\n\n${FIXED}.\n\n${invoices}.`, DESIGN_AT)
    const question = "How are failed invoices retried?"
    await readUnit(bench, documentUnit(both), [
      { line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED },
      { line: 3, quote: invoices, speech_act: "states", new_topic: question }
    ])
    const later = "failed invoices are retried with jitter"
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}, and ${later}.`, THREAD_AT)
    const [webhooksInForce, invoicesInForce] = decisionClaims(db, DESIGN).toSorted((a, b) => a.ordinal - b.ordinal)
    const judged = new Map([
      [topicAt(jitter, JITTER), [{ standingClaimId: webhooksInForce?.id ?? "", judged: judgedAs("supersedes") }]],
      [topicAt(jitter, later), [{ standingClaimId: invoicesInForce?.id ?? "", judged: judgedAs("supersedes") }]]
    ])

    const { plan } = await readUnit(
      bench,
      threadUnit(jitter),
      [
        { line: 1, quote: JITTER, new_topic: RETRIED },
        { line: 1, quote: later, new_topic: question }
      ],
      { verdicts: true, judged }
    )

    expect(plan.claims.map(({ subjectId }) => subjectId)).toEqual([topicAt(both, FIXED), topicAt(both, invoices)])
    expect(plan.sent).toEqual([{ accountId: ACCOUNT, source: "notion", objectId: "doc-webhooks" }])
  })

  test("asks nothing for two free-text decisions at one instant from two objects: the one read founds its own topic", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = design(db, `${FIXED}.`, THREAD_AT)
    await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

    expect(plan).toMatchObject({ asks: [], sent: [], topics: [{ id: topicAt(jitter, JITTER) }] })
    expect(plan.questions.map(({ names }) => names)).toEqual([false])
  })

  test.each([
    { verdict: "supersedes" as const, where: "on the topic its question names", onTopic: true },
    { verdict: "compatible" as const, where: "on its own topic", onTopic: false }
  ])(
    "asks nothing for a decision a verdict filed $where when its thread is read again, and keeps it there",
    async ({ verdict, onTopic }) => {
      const bench = readingBench()
      const { db } = bench
      const backoff = design(db, `${FIXED}.`)
      await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
      const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
      const thread = threadUnit(jitter)
      const statement = { line: 1, quote: JITTER, new_topic: RETRIED }
      const judged = new Map([[topicAt(jitter, JITTER), [{ standingClaimId: onlyDecision(db, DESIGN).id, judged: judgedAs(verdict) }]]])
      await readUnit(bench, thread, [statement], { verdicts: true, judged })
      const before = onlyDecision(db, JITTER_MESSAGE)
      const topic = onTopic ? topicAt(backoff, FIXED) : topicAt(jitter, JITTER)
      const facts = factRows(db, topic)

      const { plan } = await readUnit(bench, withReply(db, thread), [statement], { verdicts: true })

      expect(before.subjectId).toBe(topic)
      expect(plan).toMatchObject({ asks: [], sent: [], topics: [] })
      expect({ ...onlyDecision(db, JITTER_MESSAGE), derivationId: before.derivationId }).toEqual(before)
      expect(factRows(db, topic)).toEqual(facts)
    }
  )

  test("asks nothing for a decision a re-read states in place of the one in force it no longer lists: it is asserted on the topic at its tier", async () => {
    const bench = readingBench()
    const { db } = bench
    const backoff = stored(db, BACKOFF_MESSAGE, `Decision: ${BACKOFF}.`, "2026-10-20T15:00:00.000Z")
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const unit = threadUnit(backoff, jitter)
    await readUnit(bench, unit, [{ line: 1, quote: BACKOFF, new_topic: RETRIED }])
    const topic = topicAt(backoff, BACKOFF)

    const { plan } = await readUnit(bench, withReply(db, unit), [{ line: 2, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

    expect(plan).toMatchObject({ asks: [], sent: [], topics: [] })
    expect(onlyDecision(db, JITTER_MESSAGE)).toMatchObject({ subjectId: topic, tier: 2 })
    expect(decisionClaims(db, BACKOFF_MESSAGE)).toEqual([])
    expect(decided(db, topic)).toBe(`${JITTER_KEY}[10-28T15:00,open)`)
  })

  test.each([
    { order: "the later in it read second", inForce: BACKOFF, read: JITTER, newer: true },
    { order: "the earlier in it read second", inForce: JITTER, read: BACKOFF, newer: false }
  ])("orders two decisions of one message at one instant by where each stands in it, with $order", async ({ inForce, read, newer }) => {
    const bench = readingBench()
    const { db } = bench
    const ask = stored(db, ASK, "How should failed webhooks be retried?", "2026-10-28T14:00:00.000Z")
    const both = stored(db, THREAD_MESSAGE, `Decision: ${BACKOFF}. Update: ${JITTER}.`, THREAD_AT)
    const window: TestUnit = { key: `window:launch:${THREAD_AT}`, kind: "window", versions: [both] }
    await readUnit(bench, window, [{ line: 1, quote: inForce, new_topic: RETRIED }])
    const standing = onlyDecision(db, THREAD_MESSAGE)
    const judged = new Map([[topicAt(both, read), [{ standingClaimId: standing.id, judged: judgedAs("conflicts") }]]])

    await readUnit(bench, threadUnit(ask, both), [{ line: 2, quote: read, new_topic: RETRIED }], { judged })

    const filed = decisionClaims(db, THREAD_MESSAGE).find(({ valueText }) => valueText === read)
    expect(filed).toMatchObject(newer ? { subjectId: standing.subjectId, tier: 3 } : { subjectId: topicAt(both, read), tier: 2 })
  })

  test("founds its own topic and asks nothing where the words of the decision in force are no longer stored", async () => {
    const bench = readingBench()
    const { db } = bench
    const erased: Version = { object: DESIGN, eventSeq: writeVersion(db, DESIGN, null, DESIGN_AT), text: "", at: DESIGN_AT }
    foundTopic(db, { id: "topic-by-hand", createdAt: READ_AT })
    insertClaim(db, { ...decisionOn("topic-by-hand", erased, "claim-by-hand"), valueKey: FIXED_KEY })
    keepQuestions(db, [{ claimId: "claim-by-hand", question: RETRIED, names: true }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

    expect(plan).toMatchObject({ asks: [], sent: [], topics: [{ id: topicAt(jitter, JITTER) }] })
    expect(plan.questions.map(({ names }) => names)).toEqual([false])
  })
})

describe("planDecisions: a decision whose question names no topic", () => {
  // The jitter worded as a question no topic goes by, and the sentence the model wrote of it.
  const REWORDED = "What backoff do failed webhooks use?"
  const JITTER_SENTENCE = "Failed webhooks are retried with jitter."
  const EVERY_TEN = "Failed webhooks are retried every ten minutes"
  const FIXED_KEY = decisionSentenceKeyOf(FIXED)
  const JITTER_KEY = decisionSentenceKeyOf(JITTER)
  const JITTER_SAID = "we retry failed webhooks with jitter"

  /** The design document's fixed backoff of 2026-10-05 and the runbook's ten minutes of 2026-10-12, each read on a topic of its own. */
  interface Found {
    db: Db
    design: string
    runbook: string
    jitter: Version
    /** The jitter's statement, on its reworded question. */
    statement: Stated
  }

  async function withTwoTopics(bench: Bench): Promise<Found> {
    const { db } = bench
    const backoff = design(db, `${FIXED}.`)
    await readUnit(bench, documentUnit(backoff), [{ line: 2, quote: FIXED, speech_act: "states", new_topic: RETRIED }])
    const runbook = stored(db, RUNBOOK, `Webhooks\n\n${EVERY_TEN}.`, "2026-10-12T10:00:00.000Z")
    await readUnit(bench, documentUnit(runbook), [{ line: 2, quote: EVERY_TEN, speech_act: "states", new_topic: "How often?" }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const statement = { line: 1, quote: JITTER, new_topic: REWORDED, value: JITTER_SENTENCE }
    return { db, design: topicAt(backoff, FIXED), runbook: topicAt(runbook, EVERY_TEN), jitter, statement }
  }

  /** The verdicts handed back on the decision a place founds a topic for, each against the decision in force read from an object. */
  function handedOn(db: Db, own: string, verdicts: readonly [object: Written, judged: JudgedPair][]): Map<string, Judged[]> {
    return new Map([[own, verdicts.map(([object, judged]) => ({ standingClaimId: onlyDecision(db, object).id, judged }))]])
  }

  test("lists a search for it by its question and sentence while the reading may search, and files it on its own topic meanwhile", async () => {
    const bench = readingBench()
    const { db, jitter, statement } = await withTwoTopics(bench)

    const { plan, readAt } = await readUnit(bench, threadUnit(jitter), [statement], { verdicts: true, searches: true })

    const own = topicAt(jitter, JITTER)
    expect(plan.searches).toEqual([{ placeId: own, query: `${REWORDED} ${JITTER_SENTENCE}` }])
    expect(plan).toMatchObject({ asks: [], sent: [], topics: [{ id: own, createdAt: readAt }] })
    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(own)
  })

  test.each([
    { case: "a reading that may not search", question: REWORDED, searches: false, asks: 0 },
    { case: "a question that names a topic, whose decision in force it is put against", question: RETRIED, searches: true, asks: 1 }
  ])("lists no search for $case", async ({ question, searches, asks }) => {
    const bench = readingBench()
    const { jitter, statement } = await withTwoTopics(bench)

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ ...statement, new_topic: question }], { verdicts: true, searches })

    expect([plan.searches, plan.asks.length]).toEqual([[], asks])
  })

  test("puts it to the verdict against the decision in force of each topic found, in the order found, the earlier its older side", async () => {
    const bench = readingBench()
    const { db, design: designTopic, runbook, jitter, statement } = await withTwoTopics(bench)
    const own = topicAt(jitter, JITTER)

    const { plan } = await readUnit(bench, threadUnit(jitter), [statement], {
      verdicts: true,
      found: new Map([[own, [runbook, designTopic]]])
    })

    const newer = sideOf(`Decision: ${JITTER}.`, "2026-10-28", JITTER)
    expect(plan.asks).toEqual([
      {
        placeId: own,
        standingClaimId: onlyDecision(db, RUNBOOK).id,
        standing: objectOf(RUNBOOK),
        pair: { question: REWORDED, older: sideOf(`${EVERY_TEN}.`, "2026-10-12", EVERY_TEN), newer }
      },
      {
        placeId: own,
        standingClaimId: onlyDecision(db, DESIGN).id,
        standing: objectOf(DESIGN),
        pair: { question: REWORDED, older: sideOf(`${FIXED}.`, "2026-10-05", FIXED), newer }
      }
    ])
    expect(plan).toMatchObject({ searches: [], sent: [], topics: [{ id: own }] })
    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(own)
  })

  test.each([
    {
      verdict: "supersedes" as const,
      tier: 2,
      from: "read",
      believed: `${FIXED_KEY}[10-05T14:00,10-28T15:00) ${JITTER_KEY}[10-28T15:00,open)`
    },
    { verdict: "same" as const, tier: 2, from: "in force", believed: `${FIXED_KEY}[10-05T14:00,open)` },
    {
      verdict: "conflicts" as const,
      tier: 3,
      from: "read",
      believed: `${FIXED_KEY}[10-05T14:00,open) ${JITTER_KEY}[10-28T15:00,open):proposed`
    }
  ])(
    "files it on the first topic found where the verdict there is $verdict, as a name of the topic would, and the topic goes by its question",
    async ({ verdict, tier, from, believed }) => {
      const bench = readingBench()
      const { db, design: designTopic, runbook, jitter, statement } = await withTwoTopics(bench)
      const own = topicAt(jitter, JITTER)
      const judged = handedOn(db, own, [[DESIGN, judgedAs(verdict)]])

      const { plan } = await readUnit(bench, threadUnit(jitter), [statement], { found: new Map([[own, [designTopic, runbook]]]), judged })

      const valueKey = from === "read" ? JITTER_KEY : FIXED_KEY
      expect(onlyDecision(db, JITTER_MESSAGE)).toMatchObject({ subjectId: designTopic, tier, valueKey })
      expect(decided(db, designTopic)).toBe(believed)
      expect(plan).toMatchObject({ asks: [], topics: [], sent: [objectOf(DESIGN)] })
      expect(topicsNamed(db, REWORDED)).toEqual([`topic ${designTopic}`])
    }
  )

  test("files it on a later topic found whose verdict joins where those before it are compatible or scoped, the words of each shown", async () => {
    const bench = readingBench()
    const { db, design: designTopic, runbook, jitter, statement } = await withTwoTopics(bench)
    const own = topicAt(jitter, JITTER)
    const judged = handedOn(db, own, [
      [RUNBOOK, judgedAs("scoped")],
      [DESIGN, judgedAs("supersedes")]
    ])

    const { plan } = await readUnit(bench, threadUnit(jitter), [statement], { found: new Map([[own, [runbook, designTopic]]]), judged })

    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(designTopic)
    expect(plan.sent).toEqual([objectOf(RUNBOOK), objectOf(DESIGN)])
  })

  test("founds its own topic, which its question names, where every topic found is judged compatible or scoped", async () => {
    const bench = readingBench()
    const { db, design: designTopic, runbook, jitter, statement } = await withTwoTopics(bench)
    const own = topicAt(jitter, JITTER)
    const judged = handedOn(db, own, [
      [RUNBOOK, judgedAs("compatible")],
      [DESIGN, judgedAs("scoped")]
    ])

    const { plan } = await readUnit(bench, threadUnit(jitter), [statement], { found: new Map([[own, [runbook, designTopic]]]), judged })

    expect(onlyDecision(db, JITTER_MESSAGE)).toMatchObject({ subjectId: own, tier: 2 })
    expect(plan).toMatchObject({ asks: [], topics: [{ id: own }], sent: [objectOf(RUNBOOK), objectOf(DESIGN)] })
    expect(topicsNamed(db, REWORDED)).toEqual([`topic ${own}`])
    expect(decided(db, designTopic)).toBe(`${FIXED_KEY}[10-05T14:00,open)`)
  })

  test.each([
    { what: "no verdict came back", first: [] as [Written, JudgedPair][], sent: [] as ObjectRef[] },
    {
      what: "the reply could not be read",
      first: [[RUNBOOK, { outcome: "unanswered", why: "unreadable" }]] as [Written, JudgedPair][],
      sent: [objectOf(RUNBOOK)]
    }
  ])("founds its own topic, though a later topic found joins, where on an earlier one $what", async ({ first, sent }) => {
    const bench = readingBench()
    const { db, design: designTopic, runbook, jitter, statement } = await withTwoTopics(bench)
    const own = topicAt(jitter, JITTER)
    const judged = handedOn(db, own, [...first, [DESIGN, judgedAs("supersedes")]])

    const { plan } = await readUnit(bench, threadUnit(jitter), [statement], { found: new Map([[own, [runbook, designTopic]]]), judged })

    expect(onlyDecision(db, JITTER_MESSAGE).subjectId).toBe(own)
    expect(plan.sent).toEqual(sent)
    expect(decided(db, designTopic)).toBe(`${FIXED_KEY}[10-05T14:00,open)`)
  })

  test("asks nothing of a topic found whose decision in force came later than it, or at its very instant, and founds its own topic", async () => {
    const bench = readingBench()
    const { db } = bench
    const later = stored(db, BACKOFF_MESSAGE, `Decision: ${BACKOFF}.`, "2026-11-05T10:00:00.000Z")
    await readUnit(bench, threadUnit(later), [{ line: 1, quote: BACKOFF, new_topic: RETRIED }])
    const atOnce = stored(db, RUNBOOK, `Webhooks\n\n${EVERY_TEN}.`, THREAD_AT)
    await readUnit(bench, documentUnit(atOnce), [{ line: 2, quote: EVERY_TEN, speech_act: "states", new_topic: "How often?" }])
    const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
    const own = topicAt(jitter, JITTER)
    const found = new Map([[own, [topicAt(later, BACKOFF), topicAt(atOnce, EVERY_TEN)]]])

    const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: REWORDED }], { verdicts: true, found })

    expect(plan).toMatchObject({ asks: [], sent: [], topics: [{ id: own }] })
  })

  test("puts a spoken decision to the verdict against a topic found, and proposes it there where it supersedes, closing nothing", async () => {
    const said = `So ${JITTER_SAID} then.`
    const statement = { line: 1, quote: JITTER_SAID, new_topic: REWORDED }
    /** A bench whose meeting says the jitter on 2026-11-02, after the two topics' decisions: the topic its place founds, and its unit. */
    const heard = async (bench: Bench): Promise<{ db: Db; designTopic: string; own: string; meeting: TestUnit }> => {
      const { db, design: designTopic } = await withTwoTopics(bench)
      const line = stored(db, MEETING_LINE, said, "2026-11-02T10:00:00.000Z")
      return {
        db,
        designTopic,
        own: topicAt(line, JITTER_SAID),
        meeting: { key: "meeting:meeting-1:0", kind: "meeting", versions: [line] }
      }
    }
    const askingBench = readingBench()
    const asking = await heard(askingBench)
    const judging = readingBench()
    const { db, designTopic, own, meeting } = await heard(judging)
    const judged = handedOn(db, own, [[DESIGN, judgedAs("supersedes")]])

    const { plan } = await readUnit(askingBench, asking.meeting, [statement], {
      verdicts: true,
      found: new Map([[asking.own, [asking.designTopic]]])
    })
    await readUnit(judging, meeting, [statement], { found: new Map([[own, [designTopic]]]), judged })

    expect(plan.asks.map(({ pair }) => pair)).toEqual([
      { question: REWORDED, older: sideOf(`${FIXED}.`, "2026-10-05", FIXED), newer: sideOf(said, "2026-11-02", JITTER_SAID) }
    ])
    expect(onlyDecision(db, MEETING_LINE)).toMatchObject({ subjectId: designTopic, tier: 3 })
    expect(decided(db, designTopic)).toBe(`${FIXED_KEY}[10-05T14:00,open) ${decisionSentenceKeyOf(JITTER_SAID)}[11-02T10:00,open):proposed`)
  })

  describe("where the topic found holds only a decision said in a meeting", () => {
    const SAID_KEY = decisionSentenceKeyOf(JITTER_SAID)
    const SAID_LINE = `So ${JITTER_SAID} then.`

    /** A bench whose meeting proposed the jitter on 2026-10-20 on a topic of its own, and the topic it founded. */
    async function proposed(bench: Bench): Promise<string> {
      const line = stored(bench.db, MEETING_LINE, SAID_LINE, "2026-10-20T10:00:00.000Z")
      await readUnit(bench, { key: "meeting:meeting-1:0", kind: "meeting", versions: [line] }, [
        { line: 1, quote: JITTER_SAID, new_topic: RETRIED }
      ])
      return topicAt(line, JITTER_SAID)
    }

    test("puts a later written decision to the verdict against the proposal", async () => {
      const bench = readingBench()
      const topic = await proposed(bench)
      const jitter = stored(bench.db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
      const own = topicAt(jitter, JITTER)

      const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: REWORDED }], {
        verdicts: true,
        found: new Map([[own, [topic]]])
      })

      expect(plan.asks).toEqual([
        {
          placeId: own,
          standingClaimId: onlyDecision(bench.db, MEETING_LINE).id,
          standing: objectOf(MEETING_LINE),
          pair: {
            question: REWORDED,
            older: sideOf(SAID_LINE, "2026-10-20", JITTER_SAID),
            newer: sideOf(`Decision: ${JITTER}.`, "2026-10-28", JITTER)
          }
        }
      ])
    })

    test.each([
      {
        verdict: "supersedes" as const,
        valueKey: JITTER_KEY,
        believed: `${SAID_KEY}[10-20T10:00,10-28T15:00):disputed ${JITTER_KEY}[10-28T15:00,open)`
      },
      { verdict: "same" as const, valueKey: SAID_KEY, believed: `${SAID_KEY}[10-28T15:00,open)` },
      {
        verdict: "conflicts" as const,
        valueKey: JITTER_KEY,
        believed: `${SAID_KEY}[10-20T10:00,10-28T15:00):disputed ${JITTER_KEY}[10-28T15:00,open)`
      }
    ])(
      "files a later written decision there in force where the verdict is $verdict, taking the proposal up",
      async ({ verdict, valueKey, believed }) => {
        const bench = readingBench()
        const { db } = bench
        const topic = await proposed(bench)
        const jitter = stored(db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)
        const own = topicAt(jitter, JITTER)
        const judged = handedOn(db, own, [[MEETING_LINE, judgedAs(verdict)]])

        const { plan } = await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: REWORDED }], {
          found: new Map([[own, [topic]]]),
          judged
        })

        expect(onlyDecision(db, JITTER_MESSAGE)).toMatchObject({ subjectId: topic, tier: 2, valueKey })
        expect(decided(db, topic)).toBe(believed)
        expect(plan).toMatchObject({ topics: [], sent: [objectOf(MEETING_LINE)] })
        expect(topicsNamed(db, REWORDED)).toEqual([`topic ${topic}`])
      }
    )

    test("files a written decision whose question names the topic there as the verdict on a topic found does where it supersedes", async () => {
      const bench = readingBench()
      const topic = await proposed(bench)
      const jitter = stored(bench.db, JITTER_MESSAGE, `Decision: ${JITTER}.`, THREAD_AT)

      await readUnit(bench, threadUnit(jitter), [{ line: 1, quote: JITTER, new_topic: RETRIED }], { verdicts: true })

      expect(onlyDecision(bench.db, JITTER_MESSAGE)).toMatchObject({ subjectId: topic, tier: 2, valueKey: JITTER_KEY })
      expect(decided(bench.db, topic)).toBe(`${SAID_KEY}[10-20T10:00,10-28T15:00):disputed ${JITTER_KEY}[10-28T15:00,open)`)
    })

    test("asks nothing of it for a later decision said in a meeting, which a verdict could only leave apart or end it with", async () => {
      const bench = readingBench()
      const topic = await proposed(bench)
      const later = stored(bench.db, { ...MEETING_LINE, objectId: "meeting-2:1" }, SAID_LINE, THREAD_AT)
      const own = topicAt(later, JITTER_SAID)
      const meeting: TestUnit = { key: "meeting:meeting-2:0", kind: "meeting", versions: [later] }

      const { plan } = await readUnit(bench, meeting, [{ line: 1, quote: JITTER_SAID, new_topic: REWORDED }], {
        verdicts: true,
        found: new Map([[own, [topic]]])
      })

      expect(plan).toMatchObject({ asks: [], topics: [{ id: own }] })
    })
  })

  test(`shares the reading's ${MOST_VERDICTS} verdicts with the pairs its questions name: a pair past them is not asked`, async () => {
    const bench = readingBench()
    const { db, design: designTopic, runbook, statement } = await withTwoTopics(bench)
    const things = ["invoices", "refunds", "payouts"]
    const fixedQuote = (thing: string): string => `Failed ${thing} are retried with a fixed backoff`
    const jitterQuote = (thing: string): string => `Failed ${thing} are retried with jitter`
    const named = (quoteOf: (thing: string) => string): Stated[] =>
      things.map((thing) => ({ line: 1, quote: quoteOf(thing), new_topic: `How are failed ${thing} retried?` }))
    const fixed = stored(db, BACKOFF_MESSAGE, things.map((thing) => `${fixedQuote(thing)}.`).join(" "), "2026-10-06T10:00:00.000Z")
    await readUnit(bench, threadUnit(fixed), named(fixedQuote))
    const text = [`Decision: ${JITTER}.`, ...things.map((thing) => `${jitterQuote(thing)}.`)].join(" ")
    const jitter = stored(db, JITTER_MESSAGE, text, "2026-10-28T16:00:00.000Z")
    const own = topicAt(jitter, JITTER)

    const { plan } = await readUnit(bench, threadUnit(jitter), [statement, ...named(jitterQuote)], {
      verdicts: true,
      found: new Map([[own, [designTopic, runbook]]])
    })

    const pairsNamed = things.slice(0, MOST_VERDICTS - 2).map((thing) => topicAt(jitter, jitterQuote(thing)))
    expect(plan.asks.map(({ placeId }) => placeId)).toEqual([own, own, ...pairsNamed])
  })
})

describe("replaceDecidedReading", () => {
  test("stores a plan's topics, then the claims, the reading's own among them, then its questions, and gives the keys that changed", async () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    const context = unitContext(thread.unit, [])
    const reply = { claims: [DECIDES] }
    const { passed } = checkStatements(reply, context, KNOWS_NOBODY)
    const stated = await firstStatedTimes({ db, clock: bench.clock }, writtenDecisionPlaces(reply, context))
    const reading = {
      derivationId: "reading-1",
      previous: [],
      at: READ_AT,
      timeZone: "UTC",
      verdicts: false,
      searches: false,
      found: new Map(),
      stated
    }
    const plan = planDecisions(db, passed, context, reading, new Map())
    const issue = nameItem(db, ISSUE_OBJECT, "issue", ENG_101, NAMING)
    const due = dueOn(issue, thread.cap)

    const changed = replaceDecidedReading(db, [], [due], plan, READ_AT)

    const topic = topicAt(thread.cap, THREE)
    const keys = [
      { subjectId: issue, predicate: "due_date" },
      { subjectId: topic, predicate: "decision" }
    ].sort((a, b) => (a.subjectId < b.subjectId ? -1 : 1))
    expect(changed).toEqual(keys)
    expect(
      objectClaims(db, THREAD_MESSAGE)
        .map(({ predicate }) => predicate)
        .sort()
    ).toEqual(["decision", "due_date"])
    expect(readEntity(db, topic)?.label).toBe(QUESTION)
    expect(believedOf(db, { subjectId: issue, predicate: "due_date" })).toBe("2026-11-14[10-28T15:00,open):proposed")
  })

  test("stores the reading's own claims alone with no plan", () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    const issue = nameItem(db, ISSUE_OBJECT, "issue", ENG_101, NAMING)

    const changed = replaceDecidedReading(db, [], [dueOn(issue, thread.cap)], null, READ_AT)

    expect(changed).toEqual([{ subjectId: issue, predicate: "due_date" }])
    expect(keptQuestions(db)).toEqual([])
  })

  test("stores nothing of a plan when one of its questions cannot be kept", () => {
    const bench = readingBench()
    const { db } = bench
    const thread = capThread(db)
    const topic = topicAt(thread.cap, THREE)
    const plan: DecisionPlan = {
      claims: [decisionOn(topic, thread.cap, "claim-decided")],
      topics: [{ id: topic, createdAt: READ_AT }],
      questions: [{ claimId: "claim-never-stored", question: QUESTION, names: true }],
      asks: [],
      searches: [],
      sent: [],
      inherited: [],
      left: 0
    }

    expect(() => replaceDecidedReading(db, [], [], plan, READ_AT)).toThrow(/FOREIGN KEY/)
    expect(db.get("SELECT count(*) AS topics FROM entity WHERE id = ?", topic)).toEqual({ topics: 0 })
    expect(decisionClaims(db, THREAD_MESSAGE)).toEqual([])
  })
})
