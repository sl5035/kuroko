import { EXTRACTION_DROP_REASONS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { eventIdOf } from "../../src/ingest/append"
import {
  enqueueExtraction,
  EXTRACT_JOB,
  extractionHandlers,
  EXTRACTOR_VERSION,
  extractUnit,
  type ExtractOutcome,
  type ExtractSeams
} from "../../src/ingest/extract"
import { MAX_UNIT_CHARS } from "../../src/ingest/extractContext"
import { EXTRACT_PROMPT, type ExtractedStatement } from "../../src/ingest/extractPrompt"
import { deriveFacts } from "../../src/ingest/facts"
import { drain } from "../../src/ingest/jobs"
import { entityIdOf, extractionDerivationIdOf, identityIdOf } from "../../src/ledger/ids"
import { removeTimelineStep } from "../../src/ledger/removal"
import { servingModel } from "../../src/models/config"
import { ProviderError, type ProviderName } from "../../src/models/types"
import { seededRandom } from "../../src/platform/random"
import { setAccountStatus } from "../../src/store/accounts"
import type { UnitRef } from "../../src/store/chunks"
import { insertClaim, type FactKey } from "../../src/store/claims"
import { openDatabase } from "../../src/store/database"
import { readHead, type ObjectRef } from "../../src/store/events"
import type { BudgetClass } from "../../src/store/modelCalls"
import { readIdentity, readPrincipal } from "../../src/store/people"
import { FakeClock, MemoryLogger, type ReplyStep } from "../../src/testing/index"
import { said } from "../ledger/support"
import { calls, CATALOG, openModelBench, type ModelBench } from "../models/support"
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
  message,
  OTHER_ACCOUNT,
  person,
  removal,
  START,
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

/** Opens a bench whose clock is in New York, with the bench's account and a key for OpenAI unless the test names other keys. */
function openReadingBench(keys?: ProviderName[]): ReadingBench {
  const clock = new FakeClock(START, ZONE)
  const models = openModelBench({ clock, keys })
  connect(models.db, ACCOUNT)
  const bench: Bench = { db: models.db, clock, random: seededRandom(1), logger: models.logger }
  const told: string[][] = []
  const seams: ExtractSeams = {
    ...bench,
    models: models.runner,
    extractionModel: () => servingModel("extract", models.settings, models.secrets, CATALOG)?.model ?? null,
    onFactsChanged: (subjectIds) => void told.push(subjectIds)
  }
  return { ...bench, models, seams, told }
}

/** A bench whose log holds ENG-101 with its facts read and its people, and the thread Maya opened on it with one reply. */
function withThread(keys?: ProviderName[]): ReadingBench {
  const bench = openReadingBench(keys)
  connect(bench.db, OTHER_ACCOUNT)
  append(bench, [MAYA_IN_CHAT, THEO_IN_TRACKER, ticket()])
  append(bench, [MAYA_TRACKED], { accountId: OTHER_ACCOUNT })
  deriveFacts(bench, ITEM)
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
  return extractionDerivationIdOf(
    EXTRACTOR_VERSION,
    EXTRACT_PROMPT.version,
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

/** The objects in the order `sentTo` gives them. */
function inOrder(objects: ObjectRef[]): ObjectRef[] {
  const key = ({ accountId, source, objectId }: ObjectRef): string => `${accountId}\u0000${source}\u0000${objectId}`
  return objects.toSorted((a, b) => (key(a) < key(b) ? -1 : 1))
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

  test("passes a decision and stores nothing of it, which waits for its topic", async () => {
    const bench = withThread()
    append(bench, [message("m9", { createdAt: at(30), text: "We agreed to keep 4 shards for the search index." })])
    const shards = statement({
      quote: "agreed to keep 4 shards",
      speech_act: "decides",
      subject: "new",
      new_topic: "How many shards does the search index keep?",
      predicate: "decision",
      value: "We keep 4 shards"
    })
    bench.models.openai.extractReply(replying(shards))
    const unit = { ...WINDOW, unitKey: `window:C-launch:${at(30)}` }

    const outcome = await read(bench, unit)

    expect(outcome).toMatchObject({ outcome: "read", proposed: 1, stored: 0, dropped: NONE_DROPPED })
    expect(
      outcome.outcome === "read" ? outcome.passed.map(({ predicate, subject, value }) => [predicate, subject, value.shown]) : []
    ).toEqual([["decision", { question: "How many shards does the search index keep?" }, "We keep 4 shards"]])
    expect(readings(bench)).toMatchObject([{ unitKey: unit.unitKey, proposed: 1, kept: 0 }])
    expect([modelClaims(bench), bench.told]).toEqual([[], []])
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
        fields: { accountId: ACCOUNT, unit: "thread", lines: 2, proposed: 2, passed: 1, stored: 1, dropped: 1, durationMs: 1_500 }
      },
      { level: "warn", scope: "ingest", event: "extract_unanswered", fields: { accountId: ACCOUNT, unit: "thread", why: "unreadable" } },
      { level: "info", scope: "ingest", event: "extract_left", fields: { accountId: ACCOUNT, unit: "thread", why: "too_long" } }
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
})
