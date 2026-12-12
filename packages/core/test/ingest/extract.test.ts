import { EXTRACTION_DROP_REASONS, type DecisionVerdict } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { eventIdOf } from "../../src/ingest/append"
import { createQueryEmbedder, createRetriever } from "../../src/index/retrieval"
import { derivationHandlers } from "../../src/ingest/derive"
import {
  enqueueExtraction,
  enqueueExtractionOwed,
  EXTRACT_GONE_JOB,
  EXTRACT_JOB,
  extractionAfterCut,
  extractionHandlers,
  EXTRACTOR_VERSION,
  extractUnit,
  MEETING_LONGEST_WAIT_MS,
  MEETING_QUIET_MS,
  OWED_PAGE,
  servingExtractionModel,
  servingRoleModel,
  type ExtractOptions,
  type ExtractOutcome,
  type ExtractSeams
} from "../../src/ingest/extract"
import { MAX_UNIT_CHARS } from "../../src/ingest/extractContext"
import { EXTRACT_PROMPT, EXTRACT_PROMPT_WITH_DECISIONS, type ExtractedStatement } from "../../src/ingest/extractPrompt"
import { deriveFacts } from "../../src/ingest/facts"
import { drain, type RunSummary } from "../../src/ingest/jobs"
import { MOST_KNOWN_DECISIONS, MOST_TOPICS_FOUND, type TopicSearch } from "../../src/ingest/topicSearch"
import type { UnitKind } from "../../src/ingest/units"
import { VERDICT_ROLE, verdictRequest, type VerdictReply } from "../../src/ingest/verdictPrompt"
import { decisionSentenceKeyOf, entityIdOf, extractionDerivationIdOf, identityIdOf, topicIdOf } from "../../src/ledger/ids"
import { locateQuote } from "../../src/ledger/quote"
import { removeTimelineStep } from "../../src/ledger/removal"
import { subjectTimeline } from "../../src/ledger/timeline"
import { CATALOG as SHIPPED_CATALOG } from "../../src/models/catalog"
import { servingModel } from "../../src/models/config"
import { ProviderError, type LlmRequest, type ProviderName } from "../../src/models/types"
import { seededRandom } from "../../src/platform/random"
import { memorySecrets } from "../../src/platform/secrets"
import { insertManagedAccount, setAccountStatus } from "../../src/store/accounts"
import { resolveName } from "../../src/store/aliases"
import { writeChunk, type ChunkRow, type UnitRef } from "../../src/store/chunks"
import { insertClaim, type FactKey } from "../../src/store/claims"
import { openDatabase, type Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { readHead, storedVersion, type ObjectRef } from "../../src/store/events"
import { insertExtractionRun } from "../../src/store/extractionRuns"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import type { BudgetClass } from "../../src/store/modelCalls"
import { readIdentity, readPrincipal } from "../../src/store/people"
import { readSettings, writeSetting } from "../../src/store/settings"
import { topicDecisionClaims } from "../../src/store/topics"
import { FakeClock, MemoryLogger, type ReplyStep, type ScriptedReply } from "../../src/testing/index"
import { said } from "../ledger/support"
import { calls, CATALOG, openModelBench, type ModelBench } from "../models/support"
import { eventLoopTurn } from "../server/support"
import { closing } from "../store/support"
import { believedOf } from "../store/timelineTables/support"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  document,
  issue,
  line,
  message,
  openBench,
  OTHER_ACCOUNT,
  person,
  removal,
  START,
  TurnCountingClock,
  TurnHoldingClock,
  type Bench
} from "./support"

// The Mac's time zone: a line written at 09:00 UTC on 2026-10-10 was written on a Saturday there, whose next Friday is 2026-10-16.
const ZONE = "America/New_York"
// The model the catalog names for the role, which a key for OpenAI alone serves.
const MODEL = "made-up-quoll-mini"
const THIRD_ACCOUNT = "acct-third"

const THREAD: UnitRef = { accountId: ACCOUNT, source: "slack", unitKey: "thread:m1" }
const WINDOW: UnitRef = { accountId: ACCOUNT, source: "slack", unitKey: `window:C-launch:${at(0)}` }
const COMMENT: UnitRef = { accountId: ACCOUNT, source: "linear", unitKey: "object:c1" }

const ITEM: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-101" }
const ITEM_ID = entityIdOf(ITEM)
const DUE: FactKey = { subjectId: ITEM_ID, predicate: "due_date" }

// The ids the made-up chat gives Maya Okafor and the made-up tracker Theo Brandt.
const MAYA = personRef("slack", "U-maya")
const THEO = personRef("linear", "u-theo")
/** Maya Okafor as the chat has her, and as the other account's tracker has her later by the same address: one person. */
const MAYA_IN_CHAT = person("U-maya", { displayName: "Maya Okafor", handle: "maya.o", email: "maya@example.test" }, { source: "slack" })
const MAYA_TRACKED = person("u-maya", { displayName: "Maya Okafor", handle: "mokafor", email: "maya@example.test", createdAt: at(1) })
const THEO_IN_TRACKER = person("u-theo", { displayName: "Theo Brandt", handle: "theo.b", email: null })

const SLIPPING_TEXT = "ENG-101 slips to Friday, the review needs another pass."
const AGREEING_TEXT = "Fine by me, I will tell the others."
const SLIPPING = message("m1", { text: SLIPPING_TEXT }, { actorRef: MAYA })
const AGREEING = message("m2", { parentId: "m1", createdAt: at(1), text: AGREEING_TEXT }, { actorRef: MAYA })
const CORRECTING = message("m3", { parentId: "m1", createdAt: at(5), text: "Correction: ENG-101 now slips to Monday." }, { actorRef: MAYA })

const NONE_DROPPED = Object.fromEntries(EXTRACTION_DROP_REASONS.map((reason) => [reason, 0]))

/** A statement as the model lists one, a status of S1 on the first line unless the fields say otherwise. */
function statement(fields: Partial<ExtractedStatement>): ExtractedStatement {
  return {
    line: 1,
    quote: "",
    basis: "What the line says of the item.",
    speech_act: "states",
    subject: "S1",
    new_topic: "",
    predicate: "status",
    value: "",
    person: "",
    date_phrase: "",
    date_iso: "",
    since_phrase: "",
    since_iso: "",
    replaces: "",
    ...fields
  }
}

// What the thread's first line says of ENG-101's due date, and what its correction says.
const SLIPS = statement({
  quote: "ENG-101 slips to Friday",
  predicate: "due_date",
  value: "Friday",
  date_phrase: "Friday",
  date_iso: "2026-10-16"
})
const SLIPS_AGAIN = statement({
  line: 3,
  quote: "ENG-101 now slips to Monday",
  predicate: "due_date",
  value: "Monday",
  date_phrase: "Monday",
  date_iso: "2026-10-12"
})

// A decision written in the launch channel half an hour in, on a question no item covers, and what the model lists of it.
const SHARDS_TEXT = "We agreed to keep 4 shards for the search index."
const SHARDS_QUOTE = "agreed to keep 4 shards"
const SHARDS_QUESTION = "How many shards does the search index keep?"
const SHARDS = decision(SHARDS_QUOTE, SHARDS_QUESTION, { value: "We keep 4 shards" })
// A thread that opens with that decision, and a reply to it.
const SHARDS_ROOT = message("d1", { createdAt: at(30), text: SHARDS_TEXT })
const FINE_TEXT = "Fine by me."
const FINE = message("d2", { parentId: "d1", createdAt: at(31), text: FINE_TEXT })
const SHARDS_THREAD: UnitRef = { accountId: ACCOUNT, source: "slack", unitKey: "thread:d1" }

/** A written decision as the model lists one, on a new question, on the first line unless the fields say otherwise. */
function decision(quote: string, question: string, fields: Partial<ExtractedStatement> = {}): ExtractedStatement {
  return statement({ quote, speech_act: "decides", subject: "new", new_topic: question, predicate: "decision", value: quote, ...fields })
}

/** The window of the launch channel that opens so many minutes in. */
function windowAt(minutes: number): UnitRef {
  return { ...WINDOW, unitKey: `window:C-launch:${at(minutes)}` }
}

/** A reply that lists the statements. */
function replying(...statements: ExtractedStatement[]): ReplyStep[] {
  return [JSON.stringify({ claims: statements })]
}

/** The tracker's issue ENG-`n`: Theo Brandt's, in review and due on 2026-11-21, each person and state with its id. */
function ticket(n = 101, payload: Partial<PayloadOf<"issue">> = {}, occurredAt = at(0)): SourceEvent {
  const whole: Partial<PayloadOf<"issue">> = {
    key: `ENG-${n}`,
    fields: { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-21" },
    refs: { assignee: [THEO], status: "s-review" },
    statusCategory: "started",
    ...payload
  }
  return issue(`issue-${n}`, whole, { occurredAt })
}

/** A model runner over scripted providers on the bench's own database, and a reading's seams over it. */
interface ReadingBench extends Bench {
  models: ModelBench
  seams: ExtractSeams
  /** The subjects each telling named, in order. */
  told: string[][]
}

/** Stores an account as one the core connected itself, and so runs. */
function runAccount(db: Db, id: string): void {
  insertManagedAccount(db, { id, source: "fixture", label: "A made-up workspace", config: {}, status: "connected", createdAt: at(0) })
}

/**
 * Opens a bench whose clock is in New York, with the bench's account and a key for OpenAI unless the test names other keys. The
 * account is a loaded one unless the test stores it as one the core runs, and the clock a fake one unless the test brings its own.
 */
function openReadingBench(
  keys?: ProviderName[],
  store: (db: Db, id: string) => void = connect,
  clock: FakeClock = new FakeClock(START, ZONE)
): ReadingBench {
  const models = openModelBench({ clock, keys })
  store(models.db, ACCOUNT)
  const bench: Bench = { db: models.db, clock, random: seededRandom(1), logger: models.logger }
  const told: string[][] = []
  const seams: ExtractSeams = {
    ...bench,
    models: models.runner,
    extractionModel: () => servingModel("extract", models.settings, models.secrets, CATALOG)?.model ?? null,
    verdictModel: () => servingModel(VERDICT_ROLE, models.settings, models.secrets, CATALOG)?.model ?? null,
    onFactsChanged: (subjectIds) => void told.push(subjectIds)
  }
  return { ...bench, models, seams, told }
}

/** A bench whose log holds ENG-101 with its facts read and its people. */
function withItem(keys?: ProviderName[], store: (db: Db, id: string) => void = connect): ReadingBench {
  const bench = openReadingBench(keys, store)
  connect(bench.db, OTHER_ACCOUNT)
  append(bench, [MAYA_IN_CHAT, THEO_IN_TRACKER, ticket()])
  append(bench, [MAYA_TRACKED], { accountId: OTHER_ACCOUNT })
  deriveFacts(bench, ITEM)
  return bench
}

/** A bench whose log holds ENG-101 with its facts read and its people, and the thread Maya opened on it with one reply. */
function withThread(keys?: ProviderName[]): ReadingBench {
  const bench = withItem(keys)
  append(bench, [SLIPPING, AGREEING])
  return bench
}

/** Reads a unit as work nobody asked for. */
function read(bench: ReadingBench, unit: UnitRef, again = false): Promise<ExtractOutcome> {
  return extractUnit(bench.seams, unit, { budget: "unprompted", again })
}

/** Reads the thread as it stands, the model replying with the statements. */
async function readThread(bench: ReadingBench, ...statements: ExtractedStatement[]): Promise<ExtractOutcome> {
  bench.models.openai.extractReply(replying(...statements))
  return read(bench, THREAD)
}

/**
 * Reads the thread, and while the model takes a second to read it does what the test says half a second in: after the reading's
 * start, before its reply.
 */
async function readWhile(bench: ReadingBench, meanwhile: () => void): Promise<ExtractOutcome> {
  bench.models.openai.extractReply([{ pauseMs: 1_000 }, ...replying(SLIPS)])
  const reading = read(bench, THREAD)
  // The reading has to reach its wait before the clock moves: only a timer that is set is run.
  await bench.clock.turn()
  bench.clock.advance(500)
  meanwhile()
  bench.clock.advance(500)
  return reading
}

/** What names the reading of a unit whose members are these versions of the bench's account, under the catalog's model. */
function readingOf(...members: SourceEvent[]): string {
  return readingUnder(EXTRACT_PROMPT.version, ...members)
}

/** What names that reading under the instructions of this version. */
function readingUnder(promptVersion: string, ...members: SourceEvent[]): string {
  return extractionDerivationIdOf(
    EXTRACTOR_VERSION,
    promptVersion,
    MODEL,
    members.map((member) => eventIdOf(ACCOUNT, member))
  )
}

/** Every stored reading, without its time. */
function readings({ db }: Bench): unknown[] {
  return db.all(
    `SELECT derivation_id AS derivationId, account_id AS accountId, source, unit_key AS unitKey, model, prompt_version AS promptVersion,
       proposed, kept
     FROM extraction_run ORDER BY derivation_id`
  )
}

/** The objects a reading was sent, in the order of account, source and id. */
function sentTo({ db }: Bench, derivationId: string): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT account_id AS accountId, source, object_id AS objectId FROM extraction_object WHERE derivation_id = ?
     ORDER BY account_id, source, object_id`,
    derivationId
  )
}

/** How many objects any reading was sent. */
function objectsSent({ db }: Bench): number {
  return db.get<{ total: number }>("SELECT count(*) AS total FROM extraction_object")?.total ?? -1
}

/** The claims a model read, each with its object, key, value, tier and reading. */
function modelClaims({ db }: Bench): unknown[] {
  return db.all(
    `SELECT object_id AS objectId, subject_id AS subjectId, predicate, value_key AS valueKey, value_text AS valueText, tier,
       derivation_id AS derivationId
     FROM claim WHERE method = 'llm' ORDER BY id`
  )
}

/** The values a key held whose versions are retracted now, in the order they were written. */
function retracted({ db }: Bench, { subjectId, predicate }: FactKey): string[] {
  return db
    .all<{ value: string }>(
      "SELECT value_key AS value FROM fact WHERE subject_id = ? AND predicate = ? AND retracted_at IS NOT NULL ORDER BY id",
      subjectId,
      predicate
    )
    .map(({ value }) => value)
}

/** The jobs queued to read a unit, or to take what a gone unit's readings gave, in the order of their kinds and keys. */
function extractionJobs({ db }: Bench): { kind: string; key: string; runAt: string; payload: unknown }[] {
  return db
    .all<{ kind: string; key: string; runAt: string; payloadJson: string }>(
      "SELECT kind, key, run_at AS runAt, payload_json AS payloadJson FROM job WHERE kind IN (?, ?) ORDER BY kind, key",
      EXTRACT_GONE_JOB,
      EXTRACT_JOB
    )
    .map(({ payloadJson, ...job }) => ({ ...job, payload: JSON.parse(payloadJson) as unknown }))
}

/** A job queued due at the start, as the core would queue it about a unit. */
function queuedJob(kind: string, unit: UnitRef): { kind: string; key: string; runAt: string; payload: UnitRef } {
  return { kind, key: JSON.stringify([unit.accountId, unit.source, unit.unitKey]), runAt: at(0), payload: unit }
}

/**
 * Cuts every unit that is queued, each cut queueing what it calls for of extraction as a core does, on the bench's seams unless the
 * test hands others.
 */
function cutQueued(bench: ReadingBench, seams: ExtractSeams = bench.seams): Promise<RunSummary> {
  const onCut = (unit: UnitRef, kind: UnitKind | undefined): void => extractionAfterCut({ ...seams, random: bench.random }, unit, kind)
  // No embedding model: the bench's runner is no part of what is cut.
  return drain(bench, derivationHandlers({ db: bench.db, clock: bench.clock, onCut }), { ignoreDelays: true })
}

/** Runs the queued extraction jobs of one kind, and leaves the other kind's waiting. */
function runJobsOf(bench: ReadingBench, kind: string): Promise<RunSummary> {
  const handlers = Object.entries(extractionHandlers(bench.seams)).filter(([handled]) => handled === kind)
  return drain(bench, Object.fromEntries(handlers))
}

/** The objects in the order `sentTo` gives them. */
function inOrder(objects: ObjectRef[]): ObjectRef[] {
  const key = ({ accountId, source, objectId }: ObjectRef): string => `${accountId}\u0000${source}\u0000${objectId}`
  return objects.toSorted((a, b) => (key(a) < key(b) ? -1 : 1))
}

/** The topic a decision founds where its quote stands once in the newest stored version of its object, whose text is given. */
function topicOf({ db }: Bench, object: ObjectRef, text: string, quote: string): string {
  const quoteStart = text.indexOf(quote)
  return topicIdOf({ ...object, eventSeq: readHead(db, object)?.latestSeq ?? -1, quoteStart, quoteEnd: quoteStart + quote.length })
}

/** Every topic stored, with the label its row holds. */
function topics({ db }: Bench): unknown[] {
  return db.all("SELECT id, label FROM entity WHERE type = 'topic' ORDER BY id")
}

/** What a topic's decision is believed to be, in `believedOf`'s form. */
function decidedOn({ db }: Bench, topicId: string): string {
  return believedOf(db, { subjectId: topicId, predicate: "decision" })
}

/** What a name finds, each thing or person by its id. */
function found({ db }: Bench, name: string): string[] {
  return resolveName(db, name).map((match) => (match.kind === "entity" ? match.entityId : match.principalId))
}

// What ENG-101's due date is believed to be while only its tracker says so, and once the thread proposes Friday.
const DUE_AS_TRACKED = "2026-11-21[10-10T09:00,open)"
const FRIDAY_PROPOSED = `${DUE_AS_TRACKED} 2026-10-16[10-10T09:00,open):proposed`

describe("extractUnit", () => {
  test("reads a thread once: stores its claims, notes the reading with its model, instructions and every object sent, and tells once", async () => {
    const bench = withThread()

    const outcome = await readThread(bench, SLIPS)

    const derivationId = readingOf(SLIPPING, AGREEING)
    expect(outcome).toMatchObject({ outcome: "read", derivationId, proposed: 1, stored: 1, dropped: NONE_DROPPED })
    expect(outcome.outcome === "read" ? outcome.passed.map(({ line, predicate, value }) => [line, predicate, value.shown]) : []).toEqual([
      [1, "due_date", "2026-10-16"]
    ])
    expect(readings(bench)).toEqual([
      {
        derivationId,
        accountId: ACCOUNT,
        source: "slack",
        unitKey: "thread:m1",
        model: MODEL,
        promptVersion: "extract-1",
        proposed: 1,
        kept: 1
      }
    ])
    // The lines, the item they name, the writer's identities in both accounts and the identity of the item's owner.
    expect(sentTo(bench, derivationId)).toEqual(
      inOrder([
        { accountId: ACCOUNT, source: "slack", objectId: "m1" },
        { accountId: ACCOUNT, source: "slack", objectId: "m2" },
        ITEM,
        { accountId: ACCOUNT, source: "slack", objectId: MAYA },
        { accountId: OTHER_ACCOUNT, source: "linear", objectId: personRef("linear", "u-maya") },
        { accountId: ACCOUNT, source: "linear", objectId: THEO }
      ])
    )
    expect(modelClaims(bench)).toEqual([
      { objectId: "m1", subjectId: ITEM_ID, predicate: "due_date", valueKey: "2026-10-16", valueText: "2026-10-16", tier: 2, derivationId }
    ])
    expect(believedOf(bench.db, DUE)).toBe(FRIDAY_PROPOSED)
    expect(bench.told).toEqual([[ITEM_ID]])
  })

  test.each<BudgetClass>(["unprompted", "asked"])(
    "meters the call under the role, the reading's name and the class it was asked as, %s",
    async (budget) => {
      const bench = withThread()

      await extractUnit(bench.seams, THREAD, { budget })

      expect(calls(bench.db)).toMatchObject([
        { role: "extract", model: MODEL, outcome: "ok", purposeRef: readingOf(SLIPPING, AGREEING), budget }
      ])
    }
  )

  test("asks nothing for a unit read in the state it is in, and asks again when told to, keeping one reading", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)

    const repeated = await read(bench, THREAD)
    const asked = bench.models.openai.extractRequests.length
    bench.models.openai.extractReply(replying(SLIPS))
    const again = await read(bench, THREAD, true)

    expect(repeated).toEqual({ outcome: "skipped", why: "already_read" })
    expect(asked).toBe(1)
    expect(again).toMatchObject({ outcome: "read", stored: 1 })
    expect(bench.models.openai.extractRequests).toHaveLength(2)
    expect(readings(bench)).toMatchObject([{ derivationId: readingOf(SLIPPING, AGREEING), proposed: 1, kept: 1 }])
    expect(modelClaims(bench)).toHaveLength(1)
    expect(believedOf(bench.db, DUE)).toBe(FRIDAY_PROPOSED)
  })

  test("reads a thread again once a reply is added, replacing its claims, retracting what the earlier reading alone gave and its note", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)
    append(bench, [CORRECTING])

    const outcome = await readThread(bench, SLIPS_AGAIN)

    const derivationId = readingOf(SLIPPING, AGREEING, CORRECTING)
    expect(outcome).toMatchObject({ outcome: "read", derivationId, proposed: 1, stored: 1 })
    expect(readings(bench)).toMatchObject([{ derivationId, proposed: 1, kept: 1 }])
    expect(modelClaims(bench)).toEqual([
      { objectId: "m3", subjectId: ITEM_ID, predicate: "due_date", valueKey: "2026-10-12", valueText: "2026-10-12", tier: 2, derivationId }
    ])
    expect(believedOf(bench.db, DUE)).toBe(`${DUE_AS_TRACKED} 2026-10-12[10-10T09:05,open):proposed`)
    expect(retracted(bench, DUE)).toEqual(["2026-10-16"])
    expect(bench.told).toEqual([[ITEM_ID], [ITEM_ID]])
  })

  test.each([
    [
      "has turned into a direct message",
      "direct_message",
      [message("m2", { parentId: "m1", createdAt: at(1) }, { visibility: "dm", occurredAt: at(2) })]
    ],
    ["has gone out of sight", "gone", [removal("absent", SLIPPING, at(2)), removal("absent", AGREEING, at(2))]]
  ])(
    "takes away what a thread's reading gave once it %s, asks nothing, and does so while no model serves the role too",
    async (_how, why, events) => {
      const bench = withThread()
      await readThread(bench, SLIPS)
      append(bench, events)

      const outcome = await extractUnit({ ...bench.seams, extractionModel: () => null }, THREAD, { budget: "unprompted" })

      expect(outcome).toEqual({ outcome: "skipped", why })
      expect(bench.models.openai.extractRequests).toHaveLength(1)
      expect([readings(bench), modelClaims(bench), objectsSent(bench)]).toEqual([[], [], 0])
      expect(believedOf(bench.db, DUE)).toBe(DUE_AS_TRACKED)
      expect(retracted(bench, DUE)).toEqual(["2026-10-16"])
      expect(bench.told).toEqual([[ITEM_ID], [ITEM_ID]])
    }
  )

  test("puts a thread whose lines hold 16,000 characters to the model", async () => {
    const bench = withThread()
    const long = "c".repeat(MAX_UNIT_CHARS - SLIPPING_TEXT.length - AGREEING_TEXT.length)
    append(bench, [message("m3", { parentId: "m1", createdAt: at(5), text: long })])

    const outcome = await read(bench, THREAD)

    expect(SLIPPING_TEXT.length + AGREEING_TEXT.length + long.length).toBe(16_000)
    expect(outcome).toMatchObject({ outcome: "read" })
    expect(bench.models.openai.extractRequests).toHaveLength(1)
  })

  test("leaves a thread of 16,001 characters unread: takes what its earlier reading gave and notes one with nothing kept, once", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)
    const long = message("m3", {
      parentId: "m1",
      createdAt: at(5),
      text: "c".repeat(MAX_UNIT_CHARS + 1 - SLIPPING_TEXT.length - AGREEING_TEXT.length)
    })
    append(bench, [long])

    const outcome = await read(bench, THREAD)
    const notes = readings(bench)
    const repeated = await read(bench, THREAD)

    const derivationId = readingOf(SLIPPING, AGREEING, long)
    expect([outcome, repeated]).toEqual([
      { outcome: "skipped", why: "too_long" },
      { outcome: "skipped", why: "too_long" }
    ])
    expect(bench.models.openai.extractRequests).toHaveLength(1)
    expect(notes).toEqual([
      {
        derivationId,
        accountId: ACCOUNT,
        source: "slack",
        unitKey: "thread:m1",
        model: MODEL,
        promptVersion: "extract-1",
        proposed: 0,
        kept: 0
      }
    ])
    expect(readings(bench)).toEqual(notes)
    expect([modelClaims(bench), objectsSent(bench)]).toEqual([[], 0])
    expect(believedOf(bench.db, DUE)).toBe(DUE_AS_TRACKED)
    expect(bench.told).toEqual([[ITEM_ID], [ITEM_ID]])
  })

  test.each([
    ["the provider refuses it", "refused", [{ fail: new ProviderError("openai", "refused", 400) }]],
    ["the provider takes it for a bad request", "bad_request", [{ fail: new ProviderError("openai", "bad_request", 400) }]],
    ["its reply is no list of statements", "unreadable", ["Here is what the thread says about the item."]]
  ] as const)(
    "notes a reading with nothing kept and takes what the earlier one gave when %s",
    async (_how, why, reply: readonly ReplyStep[]) => {
      const bench = withThread()
      await readThread(bench, SLIPS)
      append(bench, [CORRECTING])
      bench.models.openai.extractReply([...reply])

      const outcome = await read(bench, THREAD)

      const derivationId = readingOf(SLIPPING, AGREEING, CORRECTING)
      expect(outcome).toEqual({ outcome: "unanswered", derivationId, why })
      expect(readings(bench)).toMatchObject([{ derivationId, model: MODEL, proposed: 0, kept: 0 }])
      expect(sentTo(bench, derivationId)).toContainEqual({ accountId: ACCOUNT, source: "slack", objectId: "m3" })
      expect(modelClaims(bench)).toEqual([])
      expect(believedOf(bench.db, DUE)).toBe(DUE_AS_TRACKED)
      expect(bench.told).toEqual([[ITEM_ID], [ITEM_ID]])
    }
  )

  test("throws a failure that sending the reading again could mend, and writes nothing", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)
    append(bench, [CORRECTING])
    // A wait longer than the runner gives a retry of its own: the failure is the reading's at once.
    const limited = new ProviderError("openai", "rate_limited", 429, 5_000)
    bench.models.openai.extractReply([{ fail: limited }])

    const reading = read(bench, THREAD)

    await expect(reading).rejects.toBe(limited)
    expect(readings(bench)).toMatchObject([{ derivationId: readingOf(SLIPPING, AGREEING), kept: 1 }])
    expect(believedOf(bench.db, DUE)).toBe(FRIDAY_PROPOSED)
    expect(bench.told).toEqual([[ITEM_ID]])
  })

  test("asks nothing, writes nothing and fails at nothing while no model serves the role", async () => {
    const bench = withThread([])

    const outcome = await read(bench, THREAD)

    expect(outcome).toEqual({ outcome: "skipped", why: "no_model" })
    expect([bench.models.openai.extractRequests.length, calls(bench.db).length]).toEqual([0, 0])
    expect([readings(bench), modelClaims(bench), bench.told]).toEqual([[], [], []])
  })

  test("writes nothing when the key that served the role is gone by the time the model is asked", async () => {
    const bench = withThread([])

    const outcome = await extractUnit({ ...bench.seams, extractionModel: () => MODEL }, THREAD, { budget: "unprompted" })

    expect(outcome).toEqual({ outcome: "skipped", why: "no_model" })
    expect(bench.models.openai.extractRequests).toHaveLength(0)
    expect([readings(bench), modelClaims(bench), bench.told]).toEqual([[], [], []])
  })

  test.each<[string, (bench: ReadingBench) => void]>([
    ["ENG-101 is deleted", (bench) => append(bench, [removal("tombstone", ticket(), at(20))])],
    [
      "ENG-101's deletion is stored behind a newer version of it, which is its head",
      (bench) => {
        append(bench, [ticket(101, { title: "Rotate the signing keys again" }, at(30)), removal("tombstone", ticket(), at(20))])
        expect(readHead(bench.db, ITEM)?.op).toBe("upsert")
      }
    ],
    [
      "the other account the writer is known in is marked for removal",
      (bench) => setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")
    ],
    ["a line of the thread is deleted", (bench) => append(bench, [removal("tombstone", AGREEING, at(20))])],
    ["a reply is added", (bench) => append(bench, [CORRECTING])],
    [
      "the model of the role is changed in the settings",
      ({ models }) => {
        models.settings["models.roles"].extract = { provider: "openai", model: "made-up-quoll-large", effort: "none" }
      }
    ]
  ])("stores nothing of a reading during which %s", async (_what, meanwhile) => {
    const bench = withThread()

    const outcome = await readWhile(bench, () => meanwhile(bench))

    expect(bench.models.openai.extractRequests).toHaveLength(1)
    expect(outcome).toEqual({ outcome: "skipped", why: "superseded" })
    expect([readings(bench), modelClaims(bench), objectsSent(bench), bench.told]).toEqual([[], [], 0, []])
  })

  test("stores nothing of a reading during which its account is marked for removal", async () => {
    const bench = withThread()

    const outcome = await readWhile(bench, () => setAccountStatus(bench.db, ACCOUNT, "disconnected"))

    expect(outcome).toEqual({ outcome: "skipped", why: "being_removed" })
    expect([readings(bench), modelClaims(bench), objectsSent(bench), bench.told]).toEqual([[], [], 0, []])
  })

  test("reads nothing of an account on its way out", async () => {
    const bench = withThread()
    setAccountStatus(bench.db, ACCOUNT, "disconnected")

    const outcome = await read(bench, THREAD)

    expect(outcome).toEqual({ outcome: "skipped", why: "being_removed" })
    expect(bench.models.openai.extractRequests).toHaveLength(0)
  })

  test("stores a reading near the owner a source deleted before it, sending nothing of his, and owes the unit nothing after", async () => {
    const bench = withItem(undefined, runAccount)
    append(bench, [SLIPPING, AGREEING])
    // ENG-101's own record still names Theo for its owner once the tracker deletes his person, and his names go.
    append(bench, [removal("tombstone", THEO_IN_TRACKER, at(2))])
    await cutQueued(bench, { ...bench.seams, extractionModel: () => null })

    const outcome = await readThread(bench, SLIPS)

    const derivationId = readingOf(SLIPPING, AGREEING)
    expect(bench.models.openai.extractRequests).toHaveLength(1)
    expect(outcome).toMatchObject({ outcome: "read", derivationId, stored: 1 })
    expect(sentTo(bench, derivationId)).toEqual(
      inOrder([
        { accountId: ACCOUNT, source: "slack", objectId: "m1" },
        { accountId: ACCOUNT, source: "slack", objectId: "m2" },
        ITEM,
        { accountId: ACCOUNT, source: "slack", objectId: MAYA },
        { accountId: OTHER_ACCOUNT, source: "linear", objectId: personRef("linear", "u-maya") }
      ])
    )
    expect(await enqueueExtractionOwed(bench)).toBe(0)
  })

  test("loses a comment's reading and claims in the transaction that stores a deletion of the document it was made on", async () => {
    const bench = withThread()
    const plan = document("doc-1", { title: "Launch plan" }, { source: "linear" })
    append(bench, [plan, comment("c1", { parentId: "doc-1", text: "ENG-101 slips to Friday, as this plan says." })])
    bench.models.openai.extractReply(replying(SLIPS))
    const outcome = await read(bench, COMMENT)
    const before = [readings(bench).length, modelClaims(bench).length, believedOf(bench.db, DUE)]

    append(bench, [removal("tombstone", plan, at(20))])

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(before).toEqual([1, 1, FRIDAY_PROPOSED])
    expect([readings(bench), modelClaims(bench), objectsSent(bench)]).toEqual([[], [], 0])
    expect(believedOf(bench.db, DUE)).toBe(DUE_AS_TRACKED)
  })

  test("keeps what a comment said of its item once the item goes out of sight, as a proposal, and drops it when read again on request", async () => {
    const bench = withThread()
    append(bench, [comment("c1", { parentId: "issue-101", text: "This slips to Friday, the review needs another pass." })])
    const thisSlips = statement({ ...SLIPS, quote: "This slips to Friday" })
    bench.models.openai.extractReply(replying(thisSlips))
    await read(bench, COMMENT)
    append(bench, [removal("absent", ticket(), at(20))])
    // The item's own reading, as its job would run it: an item out of sight says nothing of itself.
    deriveFacts(bench, ITEM)

    const repeated = await read(bench, COMMENT)
    const afterAbsence = believedOf(bench.db, DUE)
    bench.models.openai.extractReply(replying(thisSlips))
    const again = await read(bench, COMMENT, true)

    expect(repeated).toEqual({ outcome: "skipped", why: "already_read" })
    expect(afterAbsence).toBe("2026-10-16[10-10T09:00,open):proposed")
    expect(again).toMatchObject({ outcome: "read", proposed: 1, passed: [], stored: 0, dropped: { ...NONE_DROPPED, subject: 1 } })
    const sent = bench.models.openai.extractRequests.at(-1)
    expect(bench.models.openai.extractRequests).toHaveLength(2)
    expect(JSON.stringify(sent?.messages)).not.toMatch(/S1|ENG-101|signing keys|Theo/)
    expect(modelClaims(bench)).toEqual([])
    expect(believedOf(bench.db, DUE)).toBe("")
    expect(retracted(bench, DUE)).toContain("2026-10-16")
  })

  test("tells of the subjects whose facts bringing an item up to date changed once, after the first transaction and before the model is asked", async () => {
    const bench = openReadingBench()
    append(bench, [THEO_IN_TRACKER, ticket()])
    append(bench, [SLIPPING, AGREEING])
    // A second connection reads only what is committed.
    const other = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: new MemoryLogger() }))
    const heard: unknown[] = []
    const onFactsChanged = (subjectIds: string[]): void => {
      const facts = other.get<{ total: number }>("SELECT count(*) AS total FROM fact WHERE subject_id = ?", ITEM_ID)?.total
      heard.push({ subjectIds, facts, asked: bench.models.openai.extractRequests.length })
    }

    const outcome = await extractUnit({ ...bench.seams, onFactsChanged }, THREAD, { budget: "unprompted" })

    expect(outcome).toMatchObject({ outcome: "read", proposed: 0, stored: 0 })
    expect(heard).toEqual([{ subjectIds: [ITEM_ID], facts: 3, asked: 0 }])
  })

  test.each([
    [false, { outcome: "skipped", why: "already_read" }, { proposed: 0, kept: 0 }],
    [true, { outcome: "read", stored: 1 }, { proposed: 1, kept: 1 }]
  ] as const)(
    "with again %s, finds a unit read in its state while the model read it, and stores its reading only when asked to read it again",
    async (again, outcome, kept) => {
      const bench = withThread()
      bench.models.openai.extractReply([{ pauseMs: 1_000 }, ...replying(SLIPS)])
      const first = extractUnit(bench.seams, THREAD, { budget: "unprompted", again })
      await bench.clock.turn()
      bench.models.openai.extractReply(replying())

      const second = await read(bench, THREAD)
      bench.clock.advance(1_000)

      expect(second).toMatchObject({ outcome: "read", proposed: 0 })
      expect(await first).toMatchObject(outcome)
      expect(readings(bench)).toMatchObject([{ derivationId: readingOf(SLIPPING, AGREEING), ...kept }])
      expect(modelClaims(bench)).toHaveLength(kept.kept)
    }
  )

  test("takes a writer who takes the item on for its owner, by their identity in the item's own account", async () => {
    const bench = withThread()
    append(bench, [
      comment(
        "c1",
        { parentId: "issue-101", authorName: "Theo Brandt", text: "I'll take this one through the review." },
        { actorRef: THEO }
      )
    ])
    const taking = statement({ quote: "I'll take this one", speech_act: "commits", predicate: "owner", value: "I", person: "P1" })
    bench.models.openai.extractReply(replying(taking))

    const outcome = await read(bench, COMMENT)

    expect(outcome).toMatchObject({ outcome: "read", stored: 1, dropped: NONE_DROPPED })
    expect(modelClaims(bench)).toMatchObject([
      { objectId: "c1", subjectId: ITEM_ID, predicate: "owner", valueKey: identityIdOf(ACCOUNT, "linear", THEO), valueText: "" }
    ])
  })

  test("takes a name for a person only where it names one person and nothing else", async () => {
    const bench = withThread()
    append(bench, [person("u-lind", { displayName: "Theo Lind", handle: "tlind", email: null })])
    append(bench, [message("m9", { createdAt: at(30), text: "ENG-101 goes to Theo from Monday." }, { actorRef: MAYA })])
    bench.models.openai.extractReply(replying(statement({ quote: "ENG-101 goes to Theo", predicate: "owner", value: "Theo" })))

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${at(30)}` })

    expect(outcome).toMatchObject({ outcome: "read", stored: 0, dropped: { ...NONE_DROPPED, owner: 1 } })
  })

  test("holds a status to the states the item's own record gave it, each once, and to none a written claim gave", async () => {
    const bench = openReadingBench()
    const done = {
      fields: { status: "Done", assignee: "Theo Brandt", dueDate: "2026-11-21" },
      refs: { assignee: [THEO], status: "s-done" }
    }
    append(bench, [THEO_IN_TRACKER, ticket(), ticket(101, { ...done, statusCategory: "done" }, at(2)), ticket(101, {}, at(4))])
    deriveFacts(bench, ITEM)
    const blocked = { key: { subjectId: ITEM_ID, predicate: "status" }, kind: "category", category: "started", text: "Blocked" } as const
    insertClaim(
      bench.db,
      said({ ...blocked, tier: 2, value: "s-blocked", at: at(3), object: { ...ITEM, source: "slack", objectId: "m-old" } })
    )
    append(bench, [message("m1", { createdAt: at(10), text: "ENG-101 is in review again, though ENG-101 is blocked." })])
    const inReview = statement({ quote: "ENG-101 is in review again", value: "in review" })
    bench.models.openai.extractReply(replying(inReview, statement({ quote: "ENG-101 is blocked", value: "blocked" })))

    const outcome = await read(bench, WINDOW)

    expect(outcome).toMatchObject({ outcome: "read", stored: 1, dropped: { ...NONE_DROPPED, status: 1 } })
    expect(modelClaims(bench)).toMatchObject([
      { objectId: "m1", predicate: "status", valueKey: "s-review", valueText: "In Review" },
      { objectId: "m-old", valueKey: "s-blocked" }
    ])
  })

  test("reads a due date from the day its line was written on the Mac's calendar: 22:00 in New York is the next day in UTC", async () => {
    const bench = withThread()
    const written = "2026-10-11T02:00:00.000Z"
    append(bench, [message("m9", { createdAt: written, text: "ENG-101 is due tomorrow at the latest." }, { actorRef: MAYA })])
    const tomorrow = statement({ quote: "ENG-101 is due tomorrow", predicate: "due_date", value: "tomorrow", date_phrase: "tomorrow" })
    bench.models.openai.extractReply(replying({ ...tomorrow, date_iso: "2026-10-11" }))

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${written}` })

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(bench.models.openai.extractRequests[0]?.messages[0]?.text).toContain(
      "[1] Sat 2026-10-10 | Maya Okafor | ENG-101 is due tomorrow"
    )
    expect(modelClaims(bench)).toMatchObject([{ predicate: "due_date", valueKey: "2026-10-11" }])
  })

  test("takes no writer for an item's owner who has no identity in the item's own account, though one in its source elsewhere", async () => {
    const bench = withThread()
    append(bench, [message("m9", { createdAt: at(30), text: "I'll take ENG-101 from here." }, { actorRef: MAYA })])
    const taking = statement({ quote: "I'll take ENG-101", speech_act: "commits", predicate: "owner", value: "I", person: "P1" })
    bench.models.openai.extractReply(replying(taking))

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${at(30)}` })

    expect(outcome).toMatchObject({ outcome: "read", stored: 0, dropped: { ...NONE_DROPPED, owner: 1 } })
  })

  test("takes no one for an item's owner who has two identities in the item's own account", async () => {
    const bench = withThread()
    const ines = { displayName: "Ines Varga", email: "ines@example.test" }
    append(bench, [
      person("U-ines", { ...ines, handle: "ines.v" }, { source: "slack" }),
      person("u-ines", { ...ines, handle: "ines" }),
      person("u-ines-2", { ...ines, handle: "ivarga", createdAt: at(1) })
    ])
    append(bench, [
      message("m9", { createdAt: at(30), text: "Ines owns ENG-101 from today on." }, { actorRef: personRef("slack", "U-ines") })
    ])
    bench.models.openai.extractReply(
      replying(statement({ quote: "Ines owns ENG-101 from today", predicate: "owner", value: "Ines", person: "P1" }))
    )

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${at(30)}` })

    const identities = [
      ["slack", "U-ines"],
      ["linear", "u-ines"],
      ["linear", "u-ines-2"]
    ] as const
    const [writer, ...inTracker] = identities.map(
      ([source, id]) => readIdentity(bench.db, identityIdOf(ACCOUNT, source, personRef(source, id)))?.principalId
    )
    // The model named the writer, one person with two identities in the item's own account: neither is hers alone there.
    expect(writer).toBeDefined()
    expect(inTracker).toEqual([writer, writer])
    expect(outcome).toMatchObject({ outcome: "read", stored: 0, dropped: { ...NONE_DROPPED, owner: 1 } })
  })

  test("tells of a subject once, however many of its keys a reading changed", async () => {
    const bench = withThread()
    append(bench, [person("u-priya", { displayName: "Priya Raman", handle: "priya.r", email: null })])
    append(bench, [message("m9", { createdAt: at(30), text: "ENG-101 goes to Priya and slips to Friday." }, { actorRef: MAYA })])
    const handedOver = statement({ quote: "ENG-101 goes to Priya", predicate: "owner", value: "Priya" })
    bench.models.openai.extractReply(replying(handedOver, { ...SLIPS, quote: "slips to Friday" }))

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${at(30)}` })

    expect(outcome).toMatchObject({ outcome: "read", stored: 2 })
    expect(bench.told).toEqual([[ITEM_ID]])
  })

  test("stores a written decision on the topic its place founds, which its question labels and names, and counts it as stored", async () => {
    const bench = withThread()
    append(bench, [SHARDS_ROOT, FINE])
    bench.models.openai.extractReply(replying(SHARDS))

    const outcome = await read(bench, SHARDS_THREAD)

    // Named by the rules that store a decision: a unit read under the rules before them is read again.
    const members = [SHARDS_ROOT, FINE].map((member) => eventIdOf(ACCOUNT, member))
    const derivationId = extractionDerivationIdOf("extract-rules-2", EXTRACT_PROMPT.version, MODEL, members)
    const topic = topicOf(bench, { accountId: ACCOUNT, source: "slack", objectId: "d1" }, SHARDS_TEXT, SHARDS_QUOTE)
    expect(EXTRACTOR_VERSION).toBe("extract-rules-2")
    expect(outcome).toMatchObject({ outcome: "read", derivationId, proposed: 1, stored: 1, dropped: NONE_DROPPED })
    expect(
      outcome.outcome === "read" ? outcome.passed.map(({ predicate, subject, value }) => [predicate, subject, value.shown]) : []
    ).toEqual([["decision", { question: SHARDS_QUESTION }, "We keep 4 shards"]])
    expect(readings(bench)).toMatchObject([{ derivationId, unitKey: SHARDS_THREAD.unitKey, proposed: 1, kept: 1 }])
    expect(modelClaims(bench)).toEqual([
      { objectId: "d1", subjectId: topic, predicate: "decision", valueKey: "number:4", valueText: SHARDS_QUOTE, tier: 2, derivationId }
    ])
    expect(decidedOn(bench, topic)).toBe("number:4[10-10T09:30,open)")
    expect(topics(bench)).toEqual([{ id: topic, label: "" }])
    expect(readEntity(bench.db, topic)).toMatchObject({ type: "topic", label: SHARDS_QUESTION })
    expect(found(bench, "how many SHARDS does the search index keep")).toEqual([topic])
    expect(bench.told).toEqual([[topic]])
  })

  test("leaves no word of the name a handle stood for in a claim, a fact or a name once the account that gave the name is removed", async () => {
    const bench = openReadingBench()
    connect(bench.db, THIRD_ACCOUNT)
    // Seen first in the third account, which gives the person the name she is called by; the tracker knows her later by a handle.
    const elsewhere = person("u-q", { displayName: "Quillon Brask", handle: "qbrask", email: "nour@example.test" }, { source: "github" })
    append(bench, [elsewhere], { accountId: THIRD_ACCOUNT })
    const nour = person("u-nour", { displayName: "Nour Haddad", handle: "nour.h", email: "nour@example.test", createdAt: at(5) })
    append(bench, [THEO_IN_TRACKER, nour, ticket(7)])
    deriveFacts(bench, { ...ITEM, objectId: "issue-7" })
    append(bench, [message("m1", { createdAt: at(30), text: "ENG-7 goes to nour.h from today." }, { actorRef: MAYA })])
    const handedOver = statement({ quote: "ENG-7 goes to nour.h", predicate: "owner", value: "nour.h" })
    bench.models.openai.extractReply(replying(handedOver))
    const stored = (): string => JSON.stringify(["claim", "fact", "alias"].map((table) => bench.db.all(`SELECT * FROM ${table}`)))
    const nameNow = (): string | null | undefined => {
      const identity = readIdentity(bench.db, identityIdOf(ACCOUNT, "linear", nour.objectId))
      return readPrincipal(bench.db, identity?.principalId ?? "")?.displayName
    }

    const outcome = await read(bench, { ...WINDOW, unitKey: `window:C-launch:${at(30)}` })
    const before = { stored: stored(), name: nameNow() }
    setAccountStatus(bench.db, THIRD_ACCOUNT, "disconnected")
    let steps = 0
    while (steps < 50 && removeTimelineStep(bench.db, THIRD_ACCOUNT, at(40)).taken) steps += 1

    expect(before.name).toBe("Quillon Brask")
    expect(nameNow()).toBe("Nour Haddad")
    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(outcome.outcome === "read" ? outcome.passed.map(({ value }) => [value.text, value.shown]) : []).toEqual([
      ["nour.h", "Quillon Brask"]
    ])
    expect(JSON.stringify(bench.models.openai.extractRequests)).not.toMatch(/Quillon|Brask/)
    expect(before.stored).toMatch(/Quillon Brask/)
    expect(steps).toBeGreaterThan(0)
    expect(stored()).not.toMatch(/quillon|brask/i)
    expect(modelClaims(bench)).toMatchObject([{ predicate: "owner", valueText: "nour.h" }])
  })

  test("logs counts, kinds and ids, and no word of a unit, of a reply or of a name", async () => {
    const bench = withThread()
    const unseen = statement({ quote: "the review needs no pass at all", value: "in review" })
    bench.models.openai.extractReply([{ pauseMs: 1_500 }, ...replying(SLIPS, unseen)])
    const reading = read(bench, THREAD)
    await bench.clock.turn()
    bench.clock.advance(1_500)
    await reading
    append(bench, [CORRECTING])
    bench.models.openai.extractReply(["Here is what the thread says about ENG-101 and Maya Okafor."])
    await read(bench, THREAD)
    const long = "Long notes on the rollout. ".repeat(600)
    append(bench, [message("m4", { parentId: "m1", createdAt: at(9), text: long })])
    await read(bench, THREAD)

    expect(bench.logger.records.filter(({ event }) => event.startsWith("extract"))).toEqual([
      {
        level: "info",
        scope: "ingest",
        event: "extracted",
        fields: {
          accountId: ACCOUNT,
          unit: "thread",
          lines: 2,
          proposed: 2,
          passed: 1,
          stored: 1,
          dropped: 1,
          decisions: 0,
          topics: 0,
          verdicts: 0,
          left: 0,
          durationMs: 1_500
        }
      },
      { level: "warn", scope: "ingest", event: "extract_unanswered", fields: { accountId: ACCOUNT, unit: "thread", why: "unreadable" } },
      {
        level: "info",
        scope: "ingest",
        event: "extract_left",
        fields: { accountId: ACCOUNT, unit: "thread", why: "too_long", chars: 16_330 }
      }
    ])
    bench.logger.assertNoContent([
      SLIPPING_TEXT,
      AGREEING_TEXT,
      "Correction: ENG-101 now slips to Monday.",
      long,
      "Long notes",
      "ENG-101",
      "Friday",
      "2026-10-16",
      "slips",
      "the review needs no pass at all",
      "Here is what the thread says",
      "What the line says of the item.",
      "Maya Okafor",
      "maya.o",
      "Theo Brandt",
      "theo.b",
      "Rotate the signing keys",
      "thread:m1"
    ])
  })
})

// A design document saved three times ten minutes apart, from the start, each version stating its decision on the shards.
const SPEC_TEXT = "We keep 4 shards for the search index."
const SPEC_NEWEST = `${SPEC_TEXT}\n\nReplicas come later, once the load is known.`
const SPEC_QUOTE = "keep 4 shards for the search index"
const SPEC: UnitRef = { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:spec" }

// Two decisions of free text on where the search index lives, an hour apart in two windows of the channel.
const WHERE_QUESTION = "Where does the search index live?"
const MOVING_TEXT = "We move the search index to the new cluster."
const MOVING_QUOTE = "move the search index to the new cluster"
const KEEPING_TEXT = "We keep the search index on the old cluster."
const KEEPING_QUOTE = "keep the search index on the old cluster"

/** Stores the design document's three versions. */
function writeSpec(bench: Bench): void {
  const versions = [SPEC_TEXT, `${SPEC_TEXT}\n\nReplicas come later.`, SPEC_NEWEST]
  for (const [n, text] of versions.entries()) append(bench, [document("spec", { text }, { occurredAt: at(n * 10) })])
}

describe("extractUnit, of a decision", () => {
  test("dates a document's decision from the first of its stored versions that holds it, and believes it from then", async () => {
    const bench = openReadingBench()
    writeSpec(bench)
    bench.models.openai.extractReply(replying(decision(SPEC_QUOTE, SHARDS_QUESTION, { speech_act: "states" })))

    const outcome = await read(bench, SPEC)

    const topic = topicOf(bench, { accountId: ACCOUNT, source: "gdrive", objectId: "spec" }, SPEC_NEWEST, SPEC_QUOTE)
    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(
      bench.db.all(
        "SELECT subject_id AS subjectId, effective_from AS effectiveFrom, asserted_at AS assertedAt FROM claim WHERE method = 'llm'"
      )
    ).toEqual([{ subjectId: topic, effectiveFrom: at(0), assertedAt: at(20) }])
    expect(decidedOn(bench, topic)).toBe("number:4[10-10T09:00,open)")
  })

  test("stores nothing and notes no reading when its job is stopped while a decision's earlier versions are read", async () => {
    const clock = new TurnHoldingClock(START, ZONE)
    const bench = openReadingBench(undefined, connect, clock)
    writeSpec(bench)
    bench.models.openai.extractReply(replying(decision(SPEC_QUOTE, SHARDS_QUESTION, { speech_act: "states" })))
    const controller = new AbortController()

    const reading = extractUnit(bench.seams, SPEC, { budget: "unprompted", signal: controller.signal })
    for (let turns = 0; clock.waiting === 0 && turns < 50; turns += 1) await eventLoopTurn()
    const heldAt = clock.waiting
    controller.abort()
    clock.release()

    expect(heldAt).toBe(1)
    await expect(reading).rejects.toMatchObject({ name: "AbortError" })
    expect(bench.models.openai.extractRequests).toHaveLength(1)
    expect([readings(bench), modelClaims(bench), objectsSent(bench), topics(bench), bench.told]).toEqual([[], [], 0, [], []])
  })

  test("founds a later decision's own topic, which takes no name, where it meets one of free text while no model serves the verdict, and asks nothing more", async () => {
    const bench = openReadingBench()
    append(bench, [message("m9", { createdAt: at(30), text: MOVING_TEXT }), message("m10", { createdAt: at(90), text: KEEPING_TEXT })])
    bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, WHERE_QUESTION)))
    await read(bench, windowAt(30))
    const asked = bench.models.openai.extractRequests.length
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))

    const outcome = await extractUnit({ ...bench.seams, verdictModel: () => null }, windowAt(90), { budget: "unprompted" })

    const first = topicOf(bench, { accountId: ACCOUNT, source: "slack", objectId: "m9" }, MOVING_TEXT, MOVING_QUOTE)
    const own = topicOf(bench, { accountId: ACCOUNT, source: "slack", objectId: "m10" }, KEEPING_TEXT, KEEPING_QUOTE)
    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect([bench.models.openai.extractRequests.length - asked, bench.models.openai.verdictRequests.length]).toEqual([1, 0])
    expect(own).not.toBe(first)
    expect(
      bench.db.all("SELECT object_id AS objectId, subject_id AS subjectId FROM claim WHERE predicate = 'decision' ORDER BY effective_from")
    ).toEqual([
      { objectId: "m9", subjectId: first },
      { objectId: "m10", subjectId: own }
    ])
    expect(decidedOn(bench, first)).toBe(`${decisionSentenceKeyOf(MOVING_QUOTE)}[10-10T09:30,open)`)
    expect(found(bench, WHERE_QUESTION)).toEqual([first])
    expect(readEntity(bench.db, own)?.label).toBe(WHERE_QUESTION)
  })

  test.each<[string, object, (bench: ReadingBench) => void]>([
    [
      "goes out of sight",
      { outcome: "skipped", why: "gone" },
      (bench) => append(bench, [removal("absent", SHARDS_ROOT, at(40)), removal("absent", FINE, at(40))])
    ],
    [
      "takes a reply past 16,000 characters",
      { outcome: "skipped", why: "too_long" },
      (bench) => {
        const long = "c".repeat(MAX_UNIT_CHARS + 1 - SHARDS_TEXT.length - FINE_TEXT.length)
        append(bench, [message("d3", { parentId: "d1", createdAt: at(35), text: long })])
      }
    ],
    [
      "takes a reply and its reading is refused",
      { outcome: "unanswered", why: "refused" },
      (bench) => {
        append(bench, [message("d3", { parentId: "d1", createdAt: at(35), text: "Noted." })])
        bench.models.openai.extractReply([{ fail: new ProviderError("openai", "refused", 400) }])
      }
    ]
  ])(
    "leaves the topic of a thread's decision with it retracted, no label and no name once the thread %s",
    async (_how, outcome, change) => {
      const bench = openReadingBench()
      append(bench, [SHARDS_ROOT, FINE])
      bench.models.openai.extractReply(replying(SHARDS))
      await read(bench, SHARDS_THREAD)
      const topic = topicOf(bench, { accountId: ACCOUNT, source: "slack", objectId: "d1" }, SHARDS_TEXT, SHARDS_QUOTE)
      const named = found(bench, SHARDS_QUESTION)
      change(bench)

      const changed = await read(bench, SHARDS_THREAD)

      expect(named).toEqual([topic])
      expect(changed).toMatchObject(outcome)
      expect(decidedOn(bench, topic)).toBe("")
      expect(retracted(bench, { subjectId: topic, predicate: "decision" })).toEqual(["number:4"])
      expect(readEntity(bench.db, topic)).toMatchObject({ type: "topic", label: "" })
      expect(found(bench, SHARDS_QUESTION)).toEqual([])
      expect(bench.db.all("SELECT claim_id FROM decision_question")).toEqual([])
      expect(bench.told).toEqual([[topic], [topic]])
    }
  )

  test("logs how many decisions it stored, topics it founded, verdicts it asked and decisions it left, and no word of them", async () => {
    const bench = withItem()
    const onItem = "ENG-101 needs another review pass"
    append(bench, [message("m9", { createdAt: at(30), text: SHARDS_TEXT }), message("m10", { createdAt: at(31), text: `${onItem}.` })])
    // A decision on a known item is left until it names the question it settles.
    bench.models.openai.extractReply(
      replying(SHARDS, statement({ line: 2, quote: onItem, speech_act: "decides", predicate: "decision", value: onItem }))
    )

    await read(bench, windowAt(30))

    expect(bench.logger.records.filter(({ event }) => event === "extracted")).toEqual([
      {
        level: "info",
        scope: "ingest",
        event: "extracted",
        fields: {
          accountId: ACCOUNT,
          unit: "window",
          lines: 2,
          proposed: 2,
          passed: 2,
          stored: 1,
          dropped: 0,
          decisions: 1,
          topics: 1,
          verdicts: 0,
          left: 1,
          durationMs: 0
        }
      }
    ])
    bench.logger.assertNoContent([
      SHARDS_TEXT,
      SHARDS_QUOTE,
      SHARDS_QUESTION,
      "shards",
      "search index",
      onItem,
      "review pass",
      "window:C-launch"
    ])
  })
})

// The two windows' messages on where the search index lives, and what code compares of each decision.
const MOVING = message("m9", { createdAt: at(30), text: MOVING_TEXT })
const KEEPING = message("m10", { createdAt: at(90), text: KEEPING_TEXT })
const MOVED: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "m9" }
const KEPT: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "m10" }
const MOVING_KEY = decisionSentenceKeyOf(MOVING_QUOTE)
const KEEPING_KEY = decisionSentenceKeyOf(KEEPING_QUOTE)
// The move written again half an hour later, to another cluster.
const NEWEST_TEXT = "We move the search index to the newest cluster."
const NEWEST_QUOTE = "move the search index to the newest cluster"
// Five services the channel places on the old cluster half an hour in, and on the new one an hour later, each its own question.
const SERVICES = ["billing service", "search index", "mail relay", "audit store", "build cache"]

/** The topics the two decisions found: the move's, which the question names, and the one the keeping's place founds. */
interface PairTopics {
  first: string
  own: string
}

/** A bench whose channel holds the move half an hour in and, an hour later, the decision to keep the index where it is. */
function withPair(store?: (db: Db, id: string) => void): ReadingBench {
  const bench = openReadingBench(undefined, store)
  append(bench, [MOVING, KEEPING])
  return bench
}

/** Reads the move's window, whose decision founds the topic the question names. */
async function readMove(bench: ReadingBench): Promise<PairTopics> {
  bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, WHERE_QUESTION)))
  await read(bench, windowAt(30))
  return { first: topicOf(bench, MOVED, MOVING_TEXT, MOVING_QUOTE), own: topicOf(bench, KEPT, KEEPING_TEXT, KEEPING_QUOTE) }
}

/** Reads the keeping's window as work nobody asked for unless the test says otherwise, the verdict answering with the steps. */
function readKeeping(bench: ReadingBench, steps: ReplyStep[], options: ExtractOptions = { budget: "unprompted" }): Promise<ExtractOutcome> {
  bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
  bench.models.openai.verdictReply(steps)
  return extractUnit(bench.seams, windowAt(90), options)
}

/** The verdict's reply on a later decision against an earlier one, each quote as its line writes it unless the test says otherwise. */
function judging(verdict: DecisionVerdict, fields: Partial<VerdictReply> = {}): ReplyStep[] {
  const reply: VerdictReply = { new_quote: KEEPING_QUOTE, old_quote: MOVING_QUOTE, basis: "One index lives on one cluster.", verdict }
  return [JSON.stringify({ ...reply, ...fields })]
}

/** Waits until the reading has put its first pair to the verdict, whose reply then waits on the clock. */
async function untilJudging(bench: ReadingBench): Promise<void> {
  for (let turns = 0; bench.models.openai.verdictRequests.length === 0 && turns < 50; turns += 1) await eventLoopTurn()
  // The reply's pause is set once the call is read from.
  await eventLoopTurn()
}

/** Each decision claim stored, the earliest first: its object, topic, value and tier. */
function decisionsStored({ db }: Bench): { objectId: string; subjectId: string; valueKey: string; tier: number }[] {
  return db.all(
    `SELECT object_id AS objectId, subject_id AS subjectId, value_key AS valueKey, tier FROM claim WHERE predicate = 'decision'
     ORDER BY effective_from, object_id`
  )
}

describe("extractUnit, of a decision put to the verdict", () => {
  test("closes the decision in force at the time of a later one of free text the verdict says replaces it, each quoted where it stands", async () => {
    const bench = withPair()
    const { first } = await readMove(bench)

    const outcome = await readKeeping(bench, judging("supersedes"))

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: first, valueKey: KEEPING_KEY, tier: 2 }
    ])
    expect(decidedOn(bench, first)).toBe(`${MOVING_KEY}[10-10T09:30,10-10T10:30) ${KEEPING_KEY}[10-10T10:30,open)`)
    // What a look-up of the question is told: the topic it names alone, the keeping now and the move before it.
    const [key] = subjectTimeline(bench.db, first)?.keys ?? []
    expect([found(bench, WHERE_QUESTION), key?.current.map(({ valueKey }) => valueKey), key?.replaced?.valueKey]).toEqual([
      [first],
      [KEEPING_KEY],
      MOVING_KEY
    ])
    expect(bench.db.all("SELECT speech_act AS act FROM claim WHERE predicate = 'decision'")).toEqual([
      { act: "decides" },
      { act: "decides" }
    ])
    for (const claim of topicDecisionClaims(bench.db, first)) {
      const text = storedVersion(bench.db, claim.eventSeq)?.text ?? ""
      expect(locateQuote(text, claim.valueText)).toEqual({ found: "once", start: claim.quoteStart, end: claim.quoteEnd })
    }
    expect(sentTo(bench, readingOf(KEEPING))).toEqual(inOrder([MOVED, KEPT]))
    expect([bench.models.openai.verdictRequests.length, bench.models.openai.requests.length]).toEqual([1, 0])
  })

  test("files a later decision the verdict says conflicts with the one in force on its topic one tier weaker: proposed, closing nothing", async () => {
    const bench = withPair()
    const { first } = await readMove(bench)

    await readKeeping(bench, judging("conflicts"))

    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: first, valueKey: KEEPING_KEY, tier: 3 }
    ])
    expect(decidedOn(bench, first)).toBe(`${MOVING_KEY}[10-10T09:30,open) ${KEEPING_KEY}[10-10T10:30,open):proposed`)
  })

  test("files a later decision the verdict says decides the same with the value of the one in force: one stretch of both claims", async () => {
    const bench = withPair()
    const { first } = await readMove(bench)

    await readKeeping(bench, judging("same"))

    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: first, valueKey: MOVING_KEY, tier: 2 }
    ])
    expect(decidedOn(bench, first)).toBe(`${MOVING_KEY}[10-10T09:30,open)`)
    const roles = bench.db.all(
      `SELECT c.object_id AS objectId, fc.role FROM fact f JOIN fact_claim fc ON fc.fact_id = f.id JOIN claim c ON c.id = fc.claim_id
       WHERE f.subject_id = ? AND f.retracted_at IS NULL ORDER BY fc.role`,
      first
    )
    expect(roles).toEqual([
      { objectId: "m9", role: "basis" },
      { objectId: "m10", role: "corroborates" }
    ])
  })

  test.each<[string, ReplyStep[]]>([
    ["scoped", judging("scoped")],
    ["compatible", judging("compatible")],
    ["a replacement in words the later line does not hold", judging("supersedes", { new_quote: "keep the index on the old cluster" })],
    ["a refusal", [{ fail: new ProviderError("openai", "refused", 400) }]]
  ])("founds a later decision's own topic, which takes no name, where the verdict gives %s", async (_verdict, steps) => {
    const bench = withPair()
    const { first, own } = await readMove(bench)

    const outcome = await readKeeping(bench, steps)

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
    ])
    expect([decidedOn(bench, first), decidedOn(bench, own)]).toEqual([
      `${MOVING_KEY}[10-10T09:30,open)`,
      `${KEEPING_KEY}[10-10T10:30,open)`
    ])
    expect([found(bench, WHERE_QUESTION), readEntity(bench.db, own)?.label]).toEqual([[first], WHERE_QUESTION])
    // The verdict was shown the words of the decision in force, so the reading goes with them.
    expect(sentTo(bench, readingOf(KEEPING))).toEqual(inOrder([MOVED, KEPT]))
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
  })

  test.each([
    // A wait longer than the runner gives a retry of its own: the failure is the verdict's at once.
    ["rate_limited", new ProviderError("openai", "rate_limited", 429, 5_000)],
    ["auth", new ProviderError("openai", "auth", 401)]
  ])(
    "stores a reading whose verdict fails with %s, the later decision on its own topic, and does not ask for that reading again",
    async (_failure, error) => {
      const bench = withPair()
      const { first, own } = await readMove(bench)
      const asked = bench.models.openai.extractRequests.length

      const outcome = await readKeeping(bench, [{ fail: error }])
      const again = await read(bench, windowAt(90))

      expect([outcome, again]).toMatchObject([
        { outcome: "read", stored: 1 },
        { outcome: "skipped", why: "already_read" }
      ])
      expect(bench.models.openai.extractRequests.length - asked).toBe(1)
      expect(decisionsStored(bench)).toEqual([
        { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
        { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
      ])
      expect(sentTo(bench, readingOf(KEEPING))).toEqual([KEPT])
      expect(bench.logger.records.filter(({ event }) => event === "verdict_failed")).toEqual([
        {
          level: "warn",
          scope: "ingest",
          event: "verdict_failed",
          fields: { accountId: ACCOUNT, unit: "window", error: "ProviderError", message: error.message }
        }
      ])
    }
  )

  test("stores nothing and notes no reading when its job is stopped while the verdict is asked", async () => {
    const bench = withPair()
    await readMove(bench)
    const before = [readings(bench), modelClaims(bench), bench.told]
    const controller = new AbortController()
    const reading = readKeeping(bench, [{ pauseMs: 1_000 }, ...judging("supersedes")], { budget: "unprompted", signal: controller.signal })
    await untilJudging(bench)

    controller.abort()

    await expect(reading).rejects.toMatchObject({ failure: "cancelled" })
    expect([readings(bench), modelClaims(bench), bench.told]).toEqual(before)
  })

  test("stores nothing of a reading whose decision in force is deleted while the verdict reads it", async () => {
    const bench = withPair()
    await readMove(bench)
    const reading = readKeeping(bench, [{ pauseMs: 1_000 }, ...judging("supersedes")])
    await untilJudging(bench)

    append(bench, [removal("tombstone", MOVING, at(100))])
    bench.clock.advance(1_000)

    expect(await reading).toEqual({ outcome: "skipped", why: "superseded" })
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect([readings(bench), modelClaims(bench), objectsSent(bench)]).toEqual([[], [], 0])
  })

  test.each<[string, ExtractOutcome, (bench: ReadingBench) => void]>([
    [
      "its account is marked for removal",
      { outcome: "skipped", why: "being_removed" },
      (bench) => setAccountStatus(bench.db, ACCOUNT, "disconnected")
    ],
    [
      "the model of the role is changed in the settings",
      { outcome: "skipped", why: "superseded" },
      ({ models }) => {
        models.settings["models.roles"].extract = { provider: "openai", model: "made-up-quoll-large", effort: "none" }
      }
    ],
    [
      "a message is added to its window",
      { outcome: "skipped", why: "superseded" },
      (bench) => append(bench, [message("m11", { createdAt: at(95), text: FINE_TEXT })])
    ]
  ])("stores nothing of a reading during whose verdict %s", async (_what, outcome, meanwhile) => {
    const bench = withPair()
    await readMove(bench)
    const before = [readings(bench), modelClaims(bench)]
    const reading = readKeeping(bench, [{ pauseMs: 1_000 }, ...judging("supersedes")])
    await untilJudging(bench)

    meanwhile(bench)
    bench.clock.advance(1_000)

    expect(await reading).toEqual(outcome)
    expect([readings(bench), modelClaims(bench)]).toEqual(before)
  })

  test("stores nothing of a reading whose unit another call reads and stores while its verdict is asked", async () => {
    const bench = withPair()
    const { first, own } = await readMove(bench)
    const reading = readKeeping(bench, [{ pauseMs: 1_000 }, ...judging("supersedes")])
    await untilJudging(bench)

    const meanwhile = await readKeeping(bench, judging("compatible"))
    bench.clock.advance(1_000)

    expect([meanwhile, await reading]).toMatchObject([
      { outcome: "read", stored: 1 },
      { outcome: "skipped", why: "already_read" }
    ])
    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
    ])
  })

  test("founds a later decision's own topic where another decision comes into force while the verdict reads the one it was asked against", async () => {
    const bench = withPair()
    const { first, own } = await readMove(bench)
    const reading = readKeeping(bench, [{ pauseMs: 1_000 }, ...judging("supersedes")])
    await untilJudging(bench)

    // The move is written again otherwise and its window read again: the decision in force on the topic is another claim now.
    append(bench, [message("m9", { createdAt: at(30), text: NEWEST_TEXT }, { occurredAt: at(60) })])
    bench.models.openai.extractReply(replying(decision(NEWEST_QUOTE, WHERE_QUESTION)))
    await read(bench, windowAt(30))
    bench.clock.advance(1_000)

    expect(await reading).toMatchObject({ outcome: "read", stored: 1 })
    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: decisionSentenceKeyOf(NEWEST_QUOTE), tier: 2 },
      { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
    ])
    expect(sentTo(bench, readingOf(KEEPING))).toEqual([KEPT])
  })

  test("goes with its claims in the transaction that stores a deletion of the decision in force its verdict read, and its unit is owed again", async () => {
    const bench = withPair(runAccount)
    const noModel: ExtractSeams = { ...bench.seams, extractionModel: () => null }
    await cutQueued(bench, noModel)
    await readMove(bench)
    await readKeeping(bench, judging("supersedes"))
    const before = [readings(bench).length, decisionsStored(bench).length, sentTo(bench, readingOf(KEEPING))]

    append(bench, [removal("tombstone", MOVING, at(100))])

    expect(before).toEqual([2, 2, inOrder([MOVED, KEPT])])
    expect([readings(bench), modelClaims(bench), objectsSent(bench)]).toEqual([[], [], 0])
    await cutQueued(bench, noModel)
    expect(await enqueueExtractionOwed(bench)).toBe(1)
    expect(extractionJobs(bench)).toEqual([queuedJob(EXTRACT_JOB, windowAt(90))])
  })

  test.each<[DecisionVerdict, string, number]>([
    ["same", MOVING_KEY, 2],
    ["conflicts", KEEPING_KEY, 3]
  ])(
    "goes with a decision a %s verdict filed beside the decision in force, read again since with no verdict, when that one is deleted",
    async (verdict, valueKey, tier) => {
      const bench = withPair()
      const { first } = await readMove(bench)
      await readKeeping(bench, judging(verdict))
      bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
      await extractUnit(bench.seams, windowAt(90), { budget: "asked", again: true })
      const again = [decisionsStored(bench), sentTo(bench, readingOf(KEEPING)), bench.models.openai.verdictRequests.length]

      append(bench, [removal("tombstone", MOVING, at(100))])

      expect(again).toEqual([
        [
          { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
          { objectId: "m10", subjectId: first, valueKey, tier }
        ],
        inOrder([MOVED, KEPT]),
        1
      ])
      expect([readings(bench), modelClaims(bench), objectsSent(bench)]).toEqual([[], [], 0])
    }
  )

  test("goes with a decision a same verdict filed beside the decision in force, its message edited and read again since, when that one is deleted", async () => {
    const bench = withPair()
    const { first } = await readMove(bench)
    await readKeeping(bench, judging("same"))
    const edited = message("m10", { createdAt: at(90), text: `${KEEPING_TEXT} Thanks, all.` }, { occurredAt: at(95) })
    append(bench, [edited])
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    const outcome = await read(bench, windowAt(90))
    const again = [decisionsStored(bench), sentTo(bench, readingOf(edited)), bench.models.openai.verdictRequests.length]

    append(bench, [removal("tombstone", MOVING, at(100))])

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(again).toEqual([
      [
        { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
        { objectId: "m10", subjectId: first, valueKey: MOVING_KEY, tier: 2 }
      ],
      inOrder([MOVED, KEPT]),
      1
    ])
    expect([modelClaims(bench), bench.db.all("SELECT value_key AS valueKey FROM fact WHERE subject_id = ?", first)]).toEqual([[], []])
  })

  test("leaves no word of a deleted decision in force in the value of a decision a same verdict filed beside it, read again since", async () => {
    const hostingText = 'We host the search index on "cluster blue" from today.'
    const hostingQuote = 'host the search index on "cluster blue" from today'
    const stayingQuote = "leave the index where it is, on the blue one"
    const bench = openReadingBench()
    const hosting = message("m9", { createdAt: at(30), text: hostingText })
    append(bench, [hosting, message("m10", { createdAt: at(90), text: "We leave the index where it is, on the blue one." })])
    bench.models.openai.extractReply(replying(decision(hostingQuote, WHERE_QUESTION)))
    await read(bench, windowAt(30))
    bench.models.openai.extractReply(replying(decision(stayingQuote, WHERE_QUESTION)))
    bench.models.openai.verdictReply(judging("same", { new_quote: stayingQuote, old_quote: hostingQuote }))
    await read(bench, windowAt(90))
    bench.models.openai.extractReply(replying(decision(stayingQuote, WHERE_QUESTION)))
    await extractUnit(bench.seams, windowAt(90), { budget: "asked", again: true })
    const again = bench.db.all("SELECT object_id AS objectId, value_key AS valueKey FROM claim WHERE predicate = 'decision' ORDER BY 1")

    append(bench, [removal("tombstone", hosting, at(100))])

    expect(again).toEqual([
      { objectId: "m10", valueKey: "choice:cluster blue" },
      { objectId: "m9", valueKey: "choice:cluster blue" }
    ])
    expect(bench.db.all("SELECT value_key AS valueKey FROM fact WHERE predicate = 'decision' AND retracted_at IS NULL")).toEqual([])
    expect(modelClaims(bench)).toEqual([])
  })

  test("goes with a decision a same verdict filed beside the decision in force of another account, read again since, in that account's removal", async () => {
    const bench = openReadingBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [MOVING], { accountId: OTHER_ACCOUNT })
    append(bench, [KEEPING])
    bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, WHERE_QUESTION)))
    await extractUnit(bench.seams, { ...windowAt(30), accountId: OTHER_ACCOUNT }, { budget: "unprompted" })
    await readKeeping(bench, judging("same"))
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    await extractUnit(bench.seams, windowAt(90), { budget: "asked", again: true })
    const again = decisionsStored(bench).map(({ objectId, valueKey }) => [objectId, valueKey])

    setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")
    let steps = 0
    while (steps < 50 && removeTimelineStep(bench.db, OTHER_ACCOUNT, at(100)).taken) steps += 1

    expect(again).toEqual([
      ["m9", MOVING_KEY],
      ["m10", MOVING_KEY]
    ])
    expect(modelClaims(bench)).toEqual([])
  })

  test("puts four pairs of one reading to the verdict and files the fifth on its own topic", async () => {
    const bench = openReadingBench()
    const placing = (service: string, cluster: string): string => `run the ${service} on the ${cluster} cluster`
    const placed = (cluster: string, minutes: number): SourceEvent[] =>
      SERVICES.map((service, n) => message(`${cluster}-${n}`, { createdAt: at(minutes + n), text: `We ${placing(service, cluster)}.` }))
    const reply = (cluster: string): ReplyStep[] =>
      replying(...SERVICES.map((service, n) => decision(placing(service, cluster), `Where does the ${service} run?`, { line: n + 1 })))
    const topicAt = (cluster: string, n: number, service: string): string =>
      topicOf(
        bench,
        { accountId: ACCOUNT, source: "slack", objectId: `${cluster}-${n}` },
        `We ${placing(service, cluster)}.`,
        placing(service, cluster)
      )
    append(bench, [...placed("old", 30), ...placed("new", 90)])
    bench.models.openai.extractReply(reply("old"))
    await read(bench, windowAt(30))
    bench.models.openai.extractReply(reply("new"))
    for (const service of SERVICES) {
      bench.models.openai.verdictReply(judging("supersedes", { new_quote: placing(service, "new"), old_quote: placing(service, "old") }))
    }

    await read(bench, windowAt(90))

    expect(bench.models.openai.verdictRequests).toHaveLength(4)
    expect(decisionsStored(bench).map(({ objectId, subjectId }) => [objectId, subjectId])).toEqual([
      ...SERVICES.map((service, n) => [`old-${n}`, topicAt("old", n, service)]),
      ...SERVICES.map((service, n) => [`new-${n}`, topicAt(n < 4 ? "old" : "new", n, service)])
    ])
    expect(bench.logger.records.filter(({ event }) => event === "extracted").at(-1)?.fields).toMatchObject({
      decisions: 5,
      topics: 1,
      verdicts: 4,
      left: 0
    })
  })

  test("asks no further verdict, and sends no word of it, once the decision in force of a later pair is deleted while an earlier one is judged", async () => {
    const bench = openReadingBench()
    const services = SERVICES.slice(0, 2)
    const placing = (service: string, cluster: string): string => `run the ${service} on the ${cluster} cluster`
    const placed = (cluster: string, minutes: number): SourceEvent[] =>
      services.map((service, n) => message(`${cluster}-${n}`, { createdAt: at(minutes + n), text: `We ${placing(service, cluster)}.` }))
    const reply = (cluster: string): ReplyStep[] =>
      replying(...services.map((service, n) => decision(placing(service, cluster), `Where does the ${service} run?`, { line: n + 1 })))
    const [first, second] = services.map((service) =>
      judging("supersedes", { new_quote: placing(service, "new"), old_quote: placing(service, "old") })
    )
    const olds = placed("old", 30)
    append(bench, [...olds, ...placed("new", 90)])
    bench.models.openai.extractReply(reply("old"))
    await read(bench, windowAt(30))
    bench.models.openai.extractReply(reply("new"))
    bench.models.openai.verdictReply([{ pauseMs: 1_000 }, ...(first ?? [])])
    bench.models.openai.verdictReply(second ?? [])
    const reading = read(bench, windowAt(90))
    await untilJudging(bench)

    append(
      bench,
      olds.slice(1).map((old) => removal("tombstone", old, at(100)))
    )
    bench.clock.advance(1_000)

    expect(await reading).toEqual({ outcome: "skipped", why: "superseded" })
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect(JSON.stringify(bench.models.openai.verdictRequests)).not.toContain(placing("search index", "old"))
    expect([readings(bench), modelClaims(bench)]).toEqual([[], []])
  })

  test("puts a decision read after a later one is in force to the verdict as the older, and closes it at the later one's time", async () => {
    const bench = withPair()
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    await read(bench, windowAt(90))
    bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, WHERE_QUESTION)))
    bench.models.openai.verdictReply(judging("supersedes"))

    await read(bench, windowAt(30))

    // Each side is the line it was written in, and its day on the Mac's calendar in New York.
    const pair = {
      question: WHERE_QUESTION,
      older: { line: MOVING_TEXT, day: "2026-10-10" },
      newer: { line: KEEPING_TEXT, day: "2026-10-10" }
    }
    const { budget: _budget, signal: _signal, ...sent } = verdictRequest(pair, "unprompted")
    expect(bench.models.openai.verdictRequests).toEqual([{ ...sent, model: MODEL, effort: "low", signal: expect.any(AbortSignal) }])
    const kept = topicOf(bench, KEPT, KEEPING_TEXT, KEEPING_QUOTE)
    expect(decidedOn(bench, kept)).toBe(`${MOVING_KEY}[10-10T09:30,10-10T10:30) ${KEEPING_KEY}[10-10T10:30,open)`)
  })

  test.each<[BudgetClass, ExtractOptions]>([
    ["unprompted", { budget: "unprompted" }],
    ["asked", { budget: "asked", again: true }]
  ])(
    "counts a reading's verdict in the meter under the extract role, the reading's id and the reading's class, %s",
    async (budget, options) => {
      const bench = withPair()
      await readMove(bench)

      await readKeeping(bench, judging("supersedes"), options)

      expect(calls(bench.db)).toMatchObject([
        { role: "extract", purposeRef: readingOf(MOVING), budget: "unprompted" },
        { role: "extract", purposeRef: readingOf(KEEPING), budget },
        { role: "extract", purposeRef: readingOf(KEEPING), budget }
      ])
      const { openai } = bench.models
      expect([openai.extractRequests.length, openai.verdictRequests.length, openai.requests.length]).toEqual([2, 1, 0])
    }
  )

  test("logs the verdicts a reading asked among its counts, and no word of either decision, of the question or of the verdict's reply", async () => {
    const bench = withPair()
    await readMove(bench)

    await readKeeping(bench, judging("supersedes"))

    expect(bench.logger.records.filter(({ event }) => event === "extracted").at(-1)).toEqual({
      level: "info",
      scope: "ingest",
      event: "extracted",
      fields: {
        accountId: ACCOUNT,
        unit: "window",
        lines: 1,
        proposed: 1,
        passed: 1,
        stored: 1,
        dropped: 0,
        decisions: 1,
        topics: 0,
        verdicts: 1,
        left: 0,
        durationMs: 0
      }
    })
    bench.logger.assertNoContent([
      MOVING_TEXT,
      MOVING_QUOTE,
      KEEPING_TEXT,
      KEEPING_QUOTE,
      WHERE_QUESTION,
      "One index lives",
      "search index",
      "cluster",
      "window:C-launch"
    ])
  })
})

// The keeping worded as a question no topic goes by.
const HOSTING_QUESTION = "Which cluster hosts the search index?"

/** The bench's reading seams with the core's search over its store, by word alone since it loads no vector extension, and its queries. */
function withSearch(bench: ReadingBench): { seams: ExtractSeams; queries: string[] } {
  const queries: string[] = []
  const dependencies = { db: bench.db, clock: bench.clock, logger: bench.logger, models: bench.models.runner }
  const retrieve = createRetriever(dependencies)
  const topicSearch: TopicSearch = {
    retrieve: (input) => {
      queries.push(input.query)
      return retrieve(input)
    },
    embedQueries: createQueryEmbedder(dependencies)
  }
  return { seams: { ...bench.seams, topicSearch }, queries }
}

/** The queries a decision's search made: every one after the first, which was the reading's own, for the decisions on record. */
function searchedFor(queries: readonly string[]): string[] {
  return queries.slice(1)
}

/** Reads the keeping's window on the question no topic goes by, on the seams given, the verdict answering with each reply in turn. */
function readHosting(bench: ReadingBench, seams: ExtractSeams, ...replies: ScriptedReply[]): Promise<ExtractOutcome> {
  bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, HOSTING_QUESTION)))
  for (const reply of replies) bench.models.openai.verdictReply(reply)
  return extractUnit(seams, windowAt(90), { budget: "unprompted" })
}

/** Four messages a quarter of an hour apart from the start, each placing the search index on another cluster on a question of its own. */
const PLACINGS = ["red", "green", "blue", "amber"].map((cluster, n) => ({
  message: message(`p${n}`, { createdAt: at(n * 15), text: `We run the search index on the ${cluster} cluster.` }),
  objectId: `p${n}`,
  quote: `run the search index on the ${cluster} cluster`,
  question: `Is the search index on the ${cluster} cluster?`,
  minutes: n * 15
}))

/** A bench whose channel holds the placings and the keeping, all cut, each placing read on a topic of its own. */
async function withPlacings(): Promise<ReadingBench> {
  const bench = openReadingBench()
  append(bench, [...PLACINGS.map(({ message: placing }) => placing), KEEPING])
  await cutQueued(bench)
  for (const { quote, question, minutes } of PLACINGS) {
    bench.models.openai.extractReply(replying(decision(quote, question)))
    await read(bench, windowAt(minutes))
  }
  return bench
}

/** The placing whose words a verdict request showed. */
function placingShown(request: LlmRequest | undefined): (typeof PLACINGS)[number] | undefined {
  return PLACINGS.find(({ quote }) => JSON.stringify(request?.messages ?? []).includes(quote))
}

/** The topic the one decision read from a message is filed on. */
function decisionTopic({ db }: Bench, objectId: string | undefined): string | undefined {
  const sql = "SELECT subject_id AS subjectId FROM claim WHERE predicate = 'decision' AND object_id = ?"
  return objectId === undefined ? undefined : db.get<{ subjectId: string }>(sql, objectId)?.subjectId
}

describe("extractUnit, of a decision whose question names no topic", () => {
  test("files a later decision on the topic the search finds where the verdict says it replaces the one in force, and the topic takes its question", async () => {
    const bench = withPair()
    await cutQueued(bench)
    const { first } = await readMove(bench)
    const { seams, queries } = withSearch(bench)

    const outcome = await readHosting(bench, seams, judging("supersedes"))

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    expect(searchedFor(queries)).toEqual([`${HOSTING_QUESTION} ${KEEPING_QUOTE}`])
    expect(decisionsStored(bench)).toEqual([
      { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
      { objectId: "m10", subjectId: first, valueKey: KEEPING_KEY, tier: 2 }
    ])
    expect(decidedOn(bench, first)).toBe(`${MOVING_KEY}[10-10T09:30,10-10T10:30) ${KEEPING_KEY}[10-10T10:30,open)`)
    const pair = {
      question: HOSTING_QUESTION,
      older: { line: MOVING_TEXT, day: "2026-10-10" },
      newer: { line: KEEPING_TEXT, day: "2026-10-10" }
    }
    const { budget: _budget, signal: _signal, ...sent } = verdictRequest(pair, "unprompted")
    expect(bench.models.openai.verdictRequests).toEqual([{ ...sent, model: MODEL, effort: "low", signal: expect.any(AbortSignal) }])
    expect([found(bench, HOSTING_QUESTION), found(bench, WHERE_QUESTION)]).toEqual([[first], [first]])
    expect(sentTo(bench, readingUnder(EXTRACT_PROMPT_WITH_DECISIONS.version, KEEPING))).toEqual(inOrder([MOVED, KEPT]))
    expect(bench.logger.records.filter(({ event }) => event === "extracted").at(-1)?.fields).toMatchObject({ topics: 0, verdicts: 1 })
  })

  test.each([["compatible"], ["scoped"]] as const)(
    "founds a later decision's own topic, which its question names, where the verdict on the topic the search finds is %s",
    async (verdict) => {
      const bench = withPair()
      await cutQueued(bench)
      const { first, own } = await readMove(bench)

      await readHosting(bench, withSearch(bench).seams, judging(verdict))

      expect(decisionsStored(bench)).toEqual([
        { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
        { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
      ])
      expect([found(bench, HOSTING_QUESTION), found(bench, WHERE_QUESTION)]).toEqual([[own], [first]])
      // The verdict and the reading were shown the words of the decision in force, so the reading goes with them.
      expect(sentTo(bench, readingUnder(EXTRACT_PROMPT_WITH_DECISIONS.version, KEEPING))).toEqual(inOrder([MOVED, KEPT]))
      expect(bench.models.openai.verdictRequests).toHaveLength(1)
    }
  )

  test("founds its own topic and asks no verdict where the search finds no chunk that states a topic", async () => {
    const bench = openReadingBench()
    const freezing = message("m10", { createdAt: at(90), text: "We freeze deploys on Fridays." })
    append(bench, [MOVING, freezing])
    await cutQueued(bench)
    const { first } = await readMove(bench)
    const { seams, queries } = withSearch(bench)
    bench.models.openai.extractReply(replying(decision("freeze deploys on Fridays", "When do deploys freeze?")))

    await extractUnit(seams, windowAt(90), { budget: "unprompted" })

    const own = topicOf(bench, KEPT, "We freeze deploys on Fridays.", "freeze deploys on Fridays")
    expect(searchedFor(queries)).toHaveLength(1)
    expect(decisionsStored(bench).map(({ subjectId }) => subjectId)).toEqual([first, own])
    expect(bench.models.openai.verdictRequests).toEqual([])
  })

  test.each<[string, ReplyStep[]]>([
    // A wait longer than the runner gives a retry of its own: the failure is the verdict's at once.
    ["fails", [{ fail: new ProviderError("openai", "rate_limited", 429, 5_000) }]],
    ["is refused", [{ fail: new ProviderError("openai", "refused", 400) }]]
  ])(
    "founds its own topic, asking no other topic the search found, where the verdict on the best-ranked one %s",
    async (_failure, steps) => {
      const bench = await withPlacings()
      const asked = bench.models.openai.verdictRequests.length
      const { seams } = withSearch(bench)

      const outcome = await readHosting(bench, seams, steps, judging("supersedes"))

      expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
      expect(bench.models.openai.verdictRequests.length - asked).toBe(1)
      expect(decisionTopic(bench, "m10")).toBe(topicOf(bench, KEPT, KEEPING_TEXT, KEEPING_QUOTE))
    }
  )

  test(`puts at most ${MOST_TOPICS_FOUND} topics the search found to the verdict, best-ranked first, and founds its own where none joins`, async () => {
    const bench = await withPlacings()
    const asked = bench.models.openai.verdictRequests.length

    await readHosting(bench, withSearch(bench).seams)

    const requests = bench.models.openai.verdictRequests.slice(asked)
    expect(requests).toHaveLength(MOST_TOPICS_FOUND)
    expect(new Set(requests.map((request) => placingShown(request)?.objectId)).size).toBe(MOST_TOPICS_FOUND)
    expect(decisionTopic(bench, "m10")).toBe(topicOf(bench, KEPT, KEEPING_TEXT, KEEPING_QUOTE))
    expect(bench.logger.records.filter(({ event }) => event === "extracted").at(-1)?.fields).toMatchObject({
      topics: 1,
      verdicts: MOST_TOPICS_FOUND
    })
  })

  test("files it on the first topic found whose verdict joins, and puts no later one to the verdict", async () => {
    const bench = await withPlacings()
    const asked = bench.models.openai.verdictRequests.length
    const joining = (request: LlmRequest): ReplyStep[] => judging("supersedes", { old_quote: placingShown(request)?.quote ?? "" })

    await readHosting(bench, withSearch(bench).seams, judging("compatible"), joining)

    const requests = bench.models.openai.verdictRequests.slice(asked)
    expect(requests).toHaveLength(2)
    expect(decisionTopic(bench, "m10")).toBe(decisionTopic(bench, placingShown(requests[1])?.objectId))
  })

  test("asks no search and no verdict, and founds its own topic, while the reading has no search", async () => {
    const bench = withPair()
    await cutQueued(bench)
    const { first, own } = await readMove(bench)

    await readHosting(bench, bench.seams, judging("supersedes"))

    expect(decisionsStored(bench).map(({ subjectId }) => subjectId)).toEqual([first, own])
    expect(bench.models.openai.verdictRequests).toEqual([])
  })

  test("asks no search for a decision whose question names a topic, and puts the pair to the verdict as before", async () => {
    const bench = withPair()
    await cutQueued(bench)
    const { first } = await readMove(bench)
    const { seams, queries } = withSearch(bench)
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    bench.models.openai.verdictReply(judging("supersedes"))

    await extractUnit(seams, windowAt(90), { budget: "unprompted" })

    expect(searchedFor(queries)).toEqual([])
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect(decisionTopic(bench, "m10")).toBe(first)
  })

  test("puts an earlier decision read after a later one is in force to no verdict, and founds its own topic: the search links forward only", async () => {
    const bench = withPair()
    await cutQueued(bench)
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    await read(bench, windowAt(90))
    const { seams, queries } = withSearch(bench)
    bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, HOSTING_QUESTION)))

    await extractUnit(seams, windowAt(30), { budget: "unprompted" })

    expect(searchedFor(queries)).toHaveLength(1)
    expect(bench.models.openai.verdictRequests).toEqual([])
    expect(decisionTopic(bench, "m9")).toBe(topicOf(bench, MOVED, MOVING_TEXT, MOVING_QUOTE))
  })
})

/** The one message of the reading's last request to the extraction model, and the instructions it was given. */
function lastReading(bench: ReadingBench): { system: string | undefined; message: string } {
  const request = bench.models.openai.extractRequests.at(-1)
  return { system: request?.system, message: JSON.stringify(request?.messages ?? []) }
}

/** The decisions on record a reading's message lists, one a line, or undefined where it lists none. */
function knownDecisions(message: string): string[] | undefined {
  const lines = (JSON.parse(message) as { text: string }[]).flatMap(({ text }) => text.split("\n"))
  const from = lines.indexOf("KNOWN DECISIONS")
  return from === -1 ? undefined : lines.slice(from + 1, lines.indexOf("OPEN FACTS"))
}

describe("extractUnit, shown the decisions on record", () => {
  test("lists the decision on record its words find, and files a decision that names it on that decision's topic, as the verdict says", async () => {
    const bench = withPair()
    await cutQueued(bench)
    const { first } = await readMove(bench)
    const { seams, queries } = withSearch(bench)
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, "", { subject: "D1" })))
    bench.models.openai.verdictReply(judging("supersedes"))

    const outcome = await extractUnit(seams, windowAt(90), { budget: "unprompted" })

    expect(outcome).toMatchObject({ outcome: "read", stored: 1 })
    const { system, message } = lastReading(bench)
    expect(system).toBe(EXTRACT_PROMPT_WITH_DECISIONS.instructions)
    expect(knownDecisions(message)).toEqual([`D1 ${WHERE_QUESTION} | decided 2026-10-10: ${MOVING_QUOTE}`])
    // Its decision named one on record: no search for a topic follows the reading's own.
    expect(queries).toHaveLength(1)
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect(decidedOn(bench, first)).toBe(`${MOVING_KEY}[10-10T09:30,10-10T10:30) ${KEEPING_KEY}[10-10T10:30,open)`)
    const reading = readingUnder(EXTRACT_PROMPT_WITH_DECISIONS.version, KEEPING)
    expect(sentTo(bench, reading)).toEqual(inOrder([MOVED, KEPT]))
    expect(readings(bench)).toContainEqual(expect.objectContaining({ derivationId: reading, promptVersion: "extract-2" }))
  })

  test.each([["compatible"], ["scoped"]] as const)(
    "founds a decision that names one on record on a topic of its own where the verdict on the two is %s",
    async (verdict) => {
      const bench = withPair()
      await cutQueued(bench)
      const { first, own } = await readMove(bench)
      bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, "", { subject: "D1" })))
      bench.models.openai.verdictReply(judging(verdict))

      await extractUnit(withSearch(bench).seams, windowAt(90), { budget: "unprompted" })

      expect(decisionsStored(bench)).toEqual([
        { objectId: "m9", subjectId: first, valueKey: MOVING_KEY, tier: 2 },
        { objectId: "m10", subjectId: own, valueKey: KEEPING_KEY, tier: 2 }
      ])
    }
  )

  test("lists a topic whose decision was only said aloud as proposed, by the day it was said", async () => {
    const bench = openReadingBench()
    append(bench, [
      line(1, { text: SHIPPING_SAID }),
      document("release", { createdAt: at(90), text: RELEASE_TEXT }, { occurredAt: at(90) })
    ])
    await cutQueued(bench)
    bench.models.openai.extractReply(replying(decision(SHIPPING_QUOTE, SHIPPING_QUESTION)))
    await read(bench, { accountId: ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:0" })
    bench.models.openai.extractReply(replying())

    await extractUnit(withSearch(bench).seams, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:release" }, { budget: "unprompted" })

    expect(knownDecisions(lastReading(bench).message)).toEqual([`D1 ${SHIPPING_QUESTION} | proposed 2026-10-10: ${SHIPPING_QUOTE}`])
  })

  test("lists no decision of the unit being read, which its reading replaces", async () => {
    const bench = withPair()
    await cutQueued(bench)
    await readMove(bench)
    bench.models.openai.extractReply(replying(decision(MOVING_QUOTE, WHERE_QUESTION)))

    await extractUnit(withSearch(bench).seams, windowAt(30), { budget: "unprompted", again: true })

    expect(knownDecisions(lastReading(bench).message)).toEqual(["(none)"])
  })

  test(`lists at most ${MOST_KNOWN_DECISIONS} decisions on record, each topic once`, async () => {
    const clusters = Array.from({ length: MOST_KNOWN_DECISIONS + 1 }, (_, n) => `zone-${n}`)
    const bench = openReadingBench()
    append(bench, [
      ...clusters.map((cluster, n) =>
        message(`z${n}`, { createdAt: at(n * 15), text: `We run the search index on the ${cluster} cluster.` })
      ),
      message("z-last", { createdAt: at(180), text: "We keep the search index where it is." })
    ])
    await cutQueued(bench)
    for (const [n, cluster] of clusters.entries()) {
      bench.models.openai.extractReply(replying(decision(`run the search index on the ${cluster} cluster`, `Is the index on ${cluster}?`)))
      await read(bench, windowAt(n * 15))
    }
    bench.models.openai.extractReply(replying())

    await extractUnit(withSearch(bench).seams, windowAt(180), { budget: "unprompted" })

    const listed = knownDecisions(lastReading(bench).message) ?? []
    expect(listed.map((entry) => entry.split(" ")[0])).toEqual(Array.from({ length: MOST_KNOWN_DECISIONS }, (_, n) => `D${n + 1}`))
    expect(new Set(listed.map((entry) => entry.slice(entry.indexOf(" ")))).size).toBe(MOST_KNOWN_DECISIONS)
  })

  test("lists none, under the instructions that know of none, while the reading has no search", async () => {
    const bench = withPair()
    await cutQueued(bench)
    await readMove(bench)
    bench.models.openai.extractReply(replying(decision(KEEPING_QUOTE, WHERE_QUESTION)))
    bench.models.openai.verdictReply(judging("supersedes"))

    await extractUnit(bench.seams, windowAt(90), { budget: "unprompted" })

    const { system, message } = lastReading(bench)
    expect(system).toBe(EXTRACT_PROMPT.instructions)
    expect(knownDecisions(message)).toBeUndefined()
    expect(readings(bench)).toContainEqual(expect.objectContaining({ derivationId: readingOf(KEEPING), promptVersion: "extract-1" }))
  })
})

// A message that settles where billing lives and then moves the search index: two decisions, billing's first.
const BILLING_QUESTION = "Where does billing live?"
const BILLING_QUOTE = "billing stays on the ledger database"
const BOTH_TEXT = `We agreed ${BILLING_QUOTE}. ${MOVING_TEXT}`
const BILLING_KEY = decisionSentenceKeyOf(BILLING_QUOTE)

/** A bench whose channel holds both decisions half an hour in and the keeping an hour later, all cut, and reads the first window. */
async function withBoth(listed: readonly ExtractedStatement[], later: SourceEvent = KEEPING): Promise<ReadingBench> {
  const bench = openReadingBench()
  append(bench, [message("m9", { createdAt: at(30), text: BOTH_TEXT }), later])
  await cutQueued(bench)
  bench.models.openai.extractReply(replying(...listed))
  await read(bench, windowAt(30))
  return bench
}

describe("extractUnit, of a decision put to the verdict against a message that holds two", () => {
  test("files a later decision whose question names no topic on the topic whose own decision the verdict quoted, never the other's", async () => {
    const bench = await withBoth([decision(BILLING_QUOTE, BILLING_QUESTION), decision(MOVING_QUOTE, WHERE_QUESTION)])
    const billing = topicOf(bench, MOVED, BOTH_TEXT, BILLING_QUOTE)
    const search = topicOf(bench, MOVED, BOTH_TEXT, MOVING_QUOTE)
    // Whichever topic it is asked about, the verdict compares the keeping with the move.
    bench.models.openai.verdictReplyAlways(judging("supersedes"))

    await readHosting(bench, withSearch(bench).seams)

    expect(decisionTopic(bench, "m10")).toBe(search)
    expect(decidedOn(bench, search)).toBe(`${MOVING_KEY}[10-10T09:30,10-10T10:30) ${KEEPING_KEY}[10-10T10:30,open)`)
    expect(decidedOn(bench, billing)).toBe(`${BILLING_KEY}[10-10T09:30,open)`)
  })

  test("puts first, of the topics one hit states, the one whose decision holds the most words of the query, wherever it stands", async () => {
    const bench = await withBoth([decision(BILLING_QUOTE, BILLING_QUESTION), decision(MOVING_QUOTE, WHERE_QUESTION)])
    const { seams, queries } = withSearch(bench)
    const asked = bench.models.openai.verdictRequests.length

    await readHosting(bench, seams, judging("supersedes"))

    expect(searchedFor(queries)).toEqual([`${HOSTING_QUESTION} ${KEEPING_QUOTE}`])
    expect(bench.models.openai.verdictRequests.length - asked).toBe(1)
    expect(decisionTopic(bench, "m10")).toBe(topicOf(bench, MOVED, BOTH_TEXT, MOVING_QUOTE))
  })

  test("founds a later decision's own topic where the verdict on the one topic the search finds quoted another decision of its message", async () => {
    const bench = await withBoth([decision(BILLING_QUOTE, BILLING_QUESTION)])
    const billing = topicOf(bench, MOVED, BOTH_TEXT, BILLING_QUOTE)
    const asked = bench.models.openai.verdictRequests.length

    await readHosting(bench, withSearch(bench).seams, judging("supersedes"))

    expect(bench.models.openai.verdictRequests.length - asked).toBe(1)
    expect(decisionTopic(bench, "m10")).toBe(topicOf(bench, KEPT, KEEPING_TEXT, KEEPING_QUOTE))
    expect(decidedOn(bench, billing)).toBe(`${BILLING_KEY}[10-10T09:30,open)`)
  })

  test("founds a later decision's own topic where the verdict on the topic its question names quoted another decision of the message", async () => {
    const movingText = "Billing moves to the new cluster."
    const movingQuote = "Billing moves to the new cluster"
    const bench = await withBoth([decision(BILLING_QUOTE, BILLING_QUESTION)], message("m10", { createdAt: at(90), text: movingText }))
    const billing = topicOf(bench, MOVED, BOTH_TEXT, BILLING_QUOTE)
    bench.models.openai.extractReply(replying(decision(movingQuote, BILLING_QUESTION)))
    bench.models.openai.verdictReply(judging("same", { new_quote: movingQuote }))

    await extractUnit(bench.seams, windowAt(90), { budget: "unprompted" })

    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect(decisionTopic(bench, "m10")).toBe(topicOf(bench, KEPT, movingText, movingQuote))
    expect(decidedOn(bench, billing)).toBe(`${BILLING_KEY}[10-10T09:30,open)`)
  })
})

// A meeting that decides aloud to ship the release on Friday, and a document that writes it down later, each on a question of its own.
const SHIPPING_QUESTION = "When do we ship the release?"
const SHIPPING_SAID = "So we ship the release on Friday."
const SHIPPING_QUOTE = "ship the release on Friday"
const SHIPPING_KEY = decisionSentenceKeyOf(SHIPPING_QUOTE)
const RELEASE_QUESTION = "Which day does the release go out?"
const RELEASE_TEXT = "Release\n\nThe release goes out on Friday."
const RELEASE_QUOTE = "release goes out on Friday"

describe("extractUnit, of a written decision whose question names no topic, where the topic found holds only a proposal", () => {
  test("files it on that topic where the verdict says it decides the same, and the decision said aloud is written down", async () => {
    const bench = openReadingBench()
    append(bench, [
      line(1, { text: SHIPPING_SAID }),
      document("release", { createdAt: at(90), text: RELEASE_TEXT }, { occurredAt: at(90) })
    ])
    await cutQueued(bench)
    bench.models.openai.extractReply(replying(decision(SHIPPING_QUOTE, SHIPPING_QUESTION)))
    await read(bench, { accountId: ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:0" })
    const said = topicOf(bench, { accountId: ACCOUNT, source: "meeting", objectId: "meeting-1:1" }, SHIPPING_SAID, SHIPPING_QUOTE)
    const proposed = decidedOn(bench, said)
    bench.models.openai.extractReply(replying(decision(RELEASE_QUOTE, RELEASE_QUESTION, { line: 2, speech_act: "states" })))
    bench.models.openai.verdictReply(judging("same", { new_quote: RELEASE_QUOTE, old_quote: SHIPPING_QUOTE }))

    await extractUnit(withSearch(bench).seams, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:release" }, { budget: "unprompted" })

    expect(proposed).toBe(`${SHIPPING_KEY}[10-10T09:00,open):proposed`)
    expect(bench.models.openai.verdictRequests).toHaveLength(1)
    expect(decisionTopic(bench, "release")).toBe(said)
    expect(decidedOn(bench, said)).toBe(`${SHIPPING_KEY}[10-10T10:30,open)`)
    expect(found(bench, RELEASE_QUESTION)).toEqual([said])
  })
})

describe("extraction jobs", () => {
  test("queue a unit's reading once, due at once or after its wait, and read it as work nobody asked for", async () => {
    const bench = withThread()

    enqueueExtraction(bench, THREAD)
    enqueueExtraction(bench, THREAD)
    enqueueExtraction(bench, WINDOW, { delayMs: 60_000, maxWaitMs: 600_000 })
    const queued = bench.db.all<{ kind: string; key: string; payloadJson: string; runAt: string }>(
      "SELECT kind, key, payload_json AS payloadJson, run_at AS runAt FROM job WHERE kind = ? ORDER BY run_at",
      EXTRACT_JOB
    )
    const ran = await drain(bench, extractionHandlers(bench.seams))

    expect(queued.map(({ payloadJson, ...job }) => ({ ...job, payload: JSON.parse(payloadJson) as unknown }))).toEqual([
      { kind: EXTRACT_JOB, key: JSON.stringify([ACCOUNT, "slack", "thread:m1"]), runAt: at(0), payload: THREAD },
      { kind: EXTRACT_JOB, key: JSON.stringify([ACCOUNT, "slack", WINDOW.unitKey]), runAt: at(1), payload: WINDOW }
    ])
    expect(ran).toEqual({ done: 1, failed: 0 })
    expect(calls(bench.db)).toMatchObject([{ role: "extract", purposeRef: readingOf(SLIPPING, AGREEING), budget: "unprompted" }])
    expect(readings(bench)).toMatchObject([{ unitKey: "thread:m1" }])
  })

  test("keep a kept meeting's stretch waiting while it is asked for every 30,000 ms, and make it due 600,000 ms after the first ask and not at 599,999", async () => {
    const bench = openReadingBench()
    const stretch: UnitRef = { accountId: MEETINGS_ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:0" }
    const run = (): Promise<RunSummary> => drain(bench, extractionHandlers(bench.seams))
    const waiting: RunSummary[] = []

    // Twenty asks, from 0 to 570,000 ms: each alone would make it due a minute on.
    for (let asks = 0; asks < 20; asks++) {
      if (asks > 0) bench.clock.advance(30_000)
      enqueueExtraction(bench, stretch, { delayMs: MEETING_QUIET_MS, maxWaitMs: MEETING_LONGEST_WAIT_MS })
      waiting.push(await run())
    }
    const due = extractionJobs(bench).map(({ runAt }) => runAt)
    bench.clock.advance(29_999)
    const early = await run()
    bench.clock.advance(1)
    const ran = await run()

    expect(waiting).toEqual(Array.from({ length: 20 }, () => ({ done: 0, failed: 0 })))
    expect(due).toEqual([at(10)])
    expect([early, ran]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
  })
})

describe("extractionAfterCut", () => {
  test.each<[string, ProviderName[], UnitRef[]]>([
    [
      "queues the reading of each written unit",
      ["openai"],
      [
        { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:doc-1" },
        COMMENT,
        THREAD,
        { accountId: ACCOUNT, source: "slack", unitKey: `window:C-launch:${at(30)}` }
      ]
    ],
    ["queues none while no model serves the role", [], []]
  ])(
    "after the cuts of an account the core runs, %s, and none of a loaded workspace, a meeting or an item",
    async (_what, keys, queued) => {
      const bench = withItem(keys, runAccount)
      append(bench, [
        SLIPPING,
        AGREEING,
        message("m4", { createdAt: at(30), text: "Lunch is here." }),
        comment("c1", { parentId: "issue-101" }),
        document("doc-1"),
        line(0)
      ])
      append(bench, [message("m9", { text: "ENG-101 slips to Friday." })], { accountId: OTHER_ACCOUNT })

      expect(await cutQueued(bench)).toMatchObject({ failed: 0 })

      expect(extractionJobs(bench)).toEqual(queued.map((unit) => queuedJob(EXTRACT_JOB, unit)))
      expect(bench.models.openai.extractRequests).toHaveLength(0)
    }
  )

  test("queues a gone unit that holds a reading under a kind of its own, of a loaded workspace and while no model serves, and none that holds none", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)
    append(bench, [removal("absent", SLIPPING, at(20)), removal("absent", AGREEING, at(20))])
    const noModel: ExtractSeams = { ...bench.seams, extractionModel: () => null }

    await cutQueued(bench, noModel)
    extractionAfterCut({ ...noModel, random: bench.random }, { accountId: ACCOUNT, source: "slack", unitKey: "thread:m8" }, undefined)

    expect(extractionJobs(bench)).toEqual([queuedJob(EXTRACT_GONE_JOB, THREAD)])
  })

  test("takes what a comment hidden at its source gave once its cut and its job have run: believed no more, retracted and kept", async () => {
    const bench = withItem()
    const said = comment("c1", { parentId: "issue-101", text: "ENG-101 slips to Friday, the review needs another pass." })
    append(bench, [said])
    bench.models.openai.extractReply(replying(SLIPS))
    await read(bench, COMMENT)
    append(bench, [removal("absent", said, at(20))])
    // An absence erases nothing: what the comment said stays believed until its unit's job runs.
    const hidden = [readings(bench).length, believedOf(bench.db, DUE)]

    await cutQueued(bench)
    const queued = extractionJobs(bench)
    const ran = await drain(bench, extractionHandlers(bench.seams))

    expect(hidden).toEqual([1, FRIDAY_PROPOSED])
    expect(queued).toEqual([queuedJob(EXTRACT_GONE_JOB, COMMENT)])
    expect(ran).toEqual({ done: 1, failed: 0 })
    expect([readings(bench), modelClaims(bench)]).toEqual([[], []])
    expect(believedOf(bench.db, DUE)).toBe(DUE_AS_TRACKED)
    expect(retracted(bench, DUE)).toEqual(["2026-10-16"])
    expect(bench.models.openai.extractRequests).toHaveLength(1)
  })

  test("takes the note of a unit left unread for its length once its last member is deleted", async () => {
    const bench = withItem()
    const long = comment("c1", { parentId: "issue-101", text: "c".repeat(MAX_UNIT_CHARS + 1) })
    append(bench, [long])
    const left = await read(bench, COMMENT)
    append(bench, [removal("tombstone", long, at(20))])
    // The note was sent no object, so the deletion's own transaction does not reach it.
    const deleted = readings(bench).length

    await cutQueued(bench)
    const ran = await drain(bench, extractionHandlers(bench.seams))

    expect(left).toEqual({ outcome: "skipped", why: "too_long" })
    expect([deleted, ran]).toEqual([1, { done: 1, failed: 0 }])
    expect(readings(bench)).toEqual([])
    expect(bench.models.openai.extractRequests).toHaveLength(0)
  })

  test.each([
    ["the thread's reading first", [EXTRACT_JOB, EXTRACT_GONE_JOB]],
    ["the window's job first", [EXTRACT_GONE_JOB, EXTRACT_JOB]]
  ])("holds what a message read alone in its window says once after its first reply moves it to a thread, %s", async (_order, kinds) => {
    const bench = withItem(undefined, runAccount)
    append(bench, [SLIPPING])
    await cutQueued(bench)
    bench.models.openai.extractReply(replying(SLIPS))
    await drain(bench, extractionHandlers(bench.seams))
    const alone = [readings(bench), modelClaims(bench)]
    append(bench, [AGREEING])
    await cutQueued(bench)
    const queued = extractionJobs(bench)
    bench.models.openai.extractReply(replying(SLIPS))

    const ran: RunSummary[] = []
    for (const kind of kinds) ran.push(await runJobsOf(bench, kind))

    const inThread = readingOf(SLIPPING, AGREEING)
    expect(alone).toMatchObject([[{ unitKey: WINDOW.unitKey, kept: 1 }], [{ objectId: "m1", derivationId: readingOf(SLIPPING) }]])
    expect(queued).toEqual([queuedJob(EXTRACT_JOB, THREAD), queuedJob(EXTRACT_GONE_JOB, WINDOW)])
    expect(ran).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(readings(bench)).toMatchObject([{ derivationId: inThread, unitKey: THREAD.unitKey, kept: 1 }])
    expect(modelClaims(bench)).toEqual([
      {
        objectId: "m1",
        subjectId: ITEM_ID,
        predicate: "due_date",
        valueKey: "2026-10-16",
        valueText: "2026-10-16",
        tier: 2,
        derivationId: inThread
      }
    ])
    expect(believedOf(bench.db, DUE)).toBe(FRIDAY_PROPOSED)
  })

  test("puts nothing to a model in a gone unit's job, though one serves: a unit back in sight in another state keeps its reading for its own", async () => {
    const bench = withThread()
    await readThread(bench, SLIPS)
    // As the cut of a thread hidden for a moment would ask; by the time the job runs, the thread is back with a reply more.
    extractionAfterCut({ ...bench.seams, random: bench.random }, THREAD, undefined)
    append(bench, [CORRECTING])

    const ran = await runJobsOf(bench, EXTRACT_GONE_JOB)

    expect(ran).toEqual({ done: 1, failed: 0 })
    expect([bench.models.openai.extractRequests.length, calls(bench.db).length]).toEqual([1, 1])
    expect(readings(bench)).toMatchObject([{ derivationId: readingOf(SLIPPING, AGREEING), kept: 1 }])
    expect(believedOf(bench.db, DUE)).toBe(FRIDAY_PROPOSED)
  })
})

describe("enqueueExtractionOwed", () => {
  const RUN = "acct-run"

  /** The first chunk of a unit, a thread of the account the core runs unless the test says otherwise. */
  function firstChunk(unitKey: string, rest: Partial<ChunkRow> = {}): ChunkRow {
    return {
      accountId: RUN,
      source: "slack",
      unitKey,
      id: JSON.stringify([rest.accountId ?? RUN, rest.source ?? "slack", unitKey]),
      ordinal: 0,
      unitKind: "thread",
      title: "#launch",
      text: "made-up words",
      spans: [],
      textHash: "text-hash",
      metaHash: "meta-hash",
      url: null,
      ts: at(0),
      visibility: "public",
      derivationId: "made-up-cut",
      titleObjectId: null,
      ...rest
    }
  }

  test.each([
    [1_000, 1],
    [1_001, 2]
  ])("queues %i units owed a reading a page at a time, with a turn of the event loop after each: %i", async (owed, turns) => {
    const clock = new TurnCountingClock(START)
    const bench = openBench(clock)
    runAccount(bench.db, RUN)
    connect(bench.db, MEETINGS_ACCOUNT)
    // A unit of each other kind read for claims, a kept meeting's stretch the last of them, and threads to make up the number.
    const stretch: UnitRef = { accountId: MEETINGS_ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:0" }
    const others: [UnitRef, UnitKind][] = [
      [{ accountId: RUN, source: "linear", unitKey: "object:c1" }, "comment"],
      [{ accountId: RUN, source: "notion", unitKey: "doc:page-1" }, "document"],
      [{ accountId: RUN, source: "slack", unitKey: `window:C-launch:${at(0)}` }, "window"],
      [stretch, "meeting"]
    ]
    const threads = Array.from({ length: owed - others.length }, (_, n) => `thread:m${String(n).padStart(4, "0")}`)
    // Owed none: a loaded workspace's thread, a direct message, a thread read already, and an item's own text.
    const read: UnitRef = { accountId: RUN, source: "slack", unitKey: "thread:read" }
    bench.db.transaction(() => {
      for (const unitKey of threads) writeChunk(bench.db, firstChunk(unitKey))
      for (const [{ accountId, source, unitKey }, unitKind] of others)
        writeChunk(bench.db, firstChunk(unitKey, { accountId, source, unitKind }))
      writeChunk(bench.db, firstChunk("thread:m1", { accountId: ACCOUNT }))
      writeChunk(bench.db, firstChunk("thread:dm", { visibility: "dm" }))
      writeChunk(bench.db, firstChunk(read.unitKey))
      writeChunk(bench.db, firstChunk("object:issue-101", { source: "linear", unitKind: "issue" }))
      const note = { derivationId: "made-up-reading", ...read, model: MODEL, promptVersion: EXTRACT_PROMPT.version, proposed: 0, kept: 0 }
      insertExtractionRun(bench.db, { ...note, at: at(0) }, [])
    })

    const pass = enqueueExtractionOwed(bench)
    const firstPage = extractionJobs(bench).length
    const queued = await pass

    const owedUnits = [...threads.map((unitKey) => ({ accountId: RUN, source: "slack", unitKey })), ...others.map(([unit]) => unit)]
    expect(OWED_PAGE).toBe(1_000)
    expect([firstPage, queued, clock.turns]).toEqual([1_000, owed, turns])
    // The stretch waits its quiet minute of 60 seconds, as a line of it has it wait; the rest are due at once.
    const jobs = owedUnits.map((unit) => ({ ...queuedJob(EXTRACT_JOB, unit), runAt: unit === stretch ? at(0, 60) : at(0) }))
    expect(extractionJobs(bench)).toEqual(jobs.toSorted((a, b) => (a.key < b.key ? -1 : 1)))
  })
})

describe("servingExtractionModel", () => {
  const OPENAI_KEY = { "openai.apiKey": "made-up-openai-key" }
  const BOTH_KEYS = { ...OPENAI_KEY, "anthropic.apiKey": "made-up-anthropic-key" }

  test("names none while no key is set, and the catalog's model for the role with a key for OpenAI", () => {
    const { db } = openBench()

    expect(servingExtractionModel(db, memorySecrets(), SHIPPED_CATALOG)).toBeNull()
    expect(servingExtractionModel(db, memorySecrets(OPENAI_KEY), SHIPPED_CATALOG)).toBe("gpt-6-luna")
  })

  test("names the model the settings choose for the role where its key is set, and none where it is not", () => {
    const { db } = openBench()
    const extract = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "low" }
    writeSetting(db, "models.roles", { "answer.fast": null, "answer.deep": null, classify: null, extract })

    expect(servingExtractionModel(db, memorySecrets(BOTH_KEYS), SHIPPED_CATALOG)).toBe("claude-sonnet-5-5")
    expect(servingExtractionModel(db, memorySecrets(OPENAI_KEY), SHIPPED_CATALOG)).toBeNull()
  })

  test("reads a stored choice that no longer fits as the settings give it, with no logger to say so at every cut", () => {
    const { db } = openBench()
    writeSetting(db, "models.roles", -1)
    const logger = new MemoryLogger()
    const keys = memorySecrets(OPENAI_KEY)

    const asTheSettingsGiveIt = servingModel("extract", readSettings(db, logger), keys, SHIPPED_CATALOG)?.model

    expect(servingExtractionModel(db, keys, SHIPPED_CATALOG)).toBe("gpt-6-luna")
    expect(asTheSettingsGiveIt).toBe("gpt-6-luna")
    expect(logger.records).toEqual([{ level: "warn", scope: "store", event: "setting_invalid", fields: { key: "models.roles" } }])
    // The store, the keys and the catalog: nothing it could log with.
    expect(servingExtractionModel).toHaveLength(3)
  })

  test("reads any role it is given as it reads the extract role's: its setting, then the catalog, with nothing to log with", () => {
    const { db } = openBench()
    const extract = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "low" }
    writeSetting(db, "models.roles", { "answer.fast": null, "answer.deep": null, classify: null, extract })
    const keys = memorySecrets(BOTH_KEYS)

    expect(servingRoleModel(db, keys, SHIPPED_CATALOG, "extract")).toBe("claude-sonnet-5-5")
    expect(servingRoleModel(db, keys, SHIPPED_CATALOG, "answer.deep")).toBe("gpt-6.2-sol")
    expect(servingRoleModel(db, memorySecrets(), SHIPPED_CATALOG, "answer.deep")).toBeNull()
    expect(servingRoleModel).toHaveLength(4)
  })
})
