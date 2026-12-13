import fs from "node:fs"
import path from "node:path"
import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { DERIVE_JOB } from "../../src/ingest/derive"
import { isoTime } from "../../src/ingest/encoding"
import { EXTRACT_JOB } from "../../src/ingest/extract"
import { EXTRACTED_UNIT_KINDS } from "../../src/ingest/extractContext"
import { entityIdOf } from "../../src/ledger/ids"
import { TIERS } from "../../src/ledger/predicates"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import type { Db } from "../../src/store/index"
import { confirming, type ReplyStep, ScriptedSource, type TempHome, type TestCore, type TestCoreOptions } from "../../src/testing/index"
import { SHORTEST_SAMPLE } from "../../src/testing/memoryLogger"
import { comment, issue } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { replyText, SMALL_REPLIES, type WrittenReply } from "./smallReplies"
import { callsAfter, caughtUp, checkedAccount, clockAtStart, jobs, ownConnection, stopped, until } from "./support"

const KEY = "made-up-openai-key-0123456789"
// The model the shipped catalog names for the role, which a key for OpenAI alone serves.
const EXTRACTION_MODEL = "gpt-6-luna"
const COMMENT_TEXT = "ENG-101 slips to Friday: the quokka review needs another pass."
const QUOTE = "ENG-101 slips to Friday"
const BASIS = "The comment moves the due date of ENG-101 to the Friday after it."
// The tracker's issue, due on 2026-11-21, and a comment made on it at 09:00 UTC on Saturday 2026-10-10, whose next Friday is the 16th.
const TICKET = issue("issue-101", {
  key: "ENG-101",
  title: "Migrate billing to the new ledger service",
  fields: { status: "In Review", assignee: null, dueDate: "2026-11-21" },
  refs: { status: "s-review" },
  statusCategory: "started"
})
const SLIPPING = comment("c1", { parentId: "issue-101", text: COMMENT_TEXT })
/** What the model lists of the comment: its first line moves the due date of the item it was made on, the first item it was told of. */
const REPLY = JSON.stringify({
  claims: [
    {
      line: 1,
      quote: QUOTE,
      basis: BASIS,
      speech_act: "states",
      subject: "S1",
      new_topic: "",
      predicate: "due_date",
      value: "Friday",
      person: "",
      date_phrase: "Friday",
      date_iso: "2026-10-16",
      since_phrase: "",
      since_iso: "",
      replaces: ""
    }
  ]
})

/** A whole core over a tracker that holds the issue and the comment, with one account of it checked; with a key only when given one. */
async function coreOverTheTracker(secrets: Secrets = memorySecrets(), temp: TempHome = ownTempHome()) {
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues").yields([TICKET, SLIPPING])
  const options = { devMethods: true, clock: clockAtStart(), secrets, connectors: { ...CONNECTORS, fixture: tracker.entry } }
  const testCore = await ownTestCore(options, temp)
  await testCore.client.subscribe(["sources.changed"])
  testCore.providers.openai.extractReply([REPLY])
  return { testCore, db: ownConnection(testCore), accountId: await checkedAccount(testCore) }
}

/** The values of the item's due date that are believed now, each with how it stands. */
async function dueDates({ client }: TestCore): Promise<string[]> {
  const { facts } = await client.call("facts.get", { key: "ENG-101" })
  const due = facts.find(({ predicate }) => predicate === "due_date")
  return (due?.history ?? []).map(({ text, status }) => `${text} ${status}`).sort()
}

/** The lines the core logged of what it queued for a reading because a key or a setting changed, or because it started. */
function owedLines({ platform }: TestCore): object[] {
  return platform.logger.records.filter(({ event }) => event === "extract_owed")
}

/**
 * Catches up as `caughtUp` does, and gives each kind of job the queue held at any turn: it takes one job a turn at most, so a job
 * queued by one job and run by the next is seen, though its run deletes it.
 */
async function kindsQueuedCatchingUp(testCore: TestCore, db: Db): Promise<string[]> {
  const now = isoTime(testCore.platform.clock.now())
  const kinds = new Set<string>()
  await until(testCore, () => {
    const queued = jobs(db)
    for (const { kind } of queued) kinds.add(kind)
    return !queued.some(({ status, runAt }) => status === "running" || (status === "pending" && runAt <= now))
  })
  return [...kinds].sort()
}

describe("a core that reads what people write in an account it runs", () => {
  test("reads a comment through its background work as unprompted work, and its claim proposes the item's due date beside the tracker's", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker(memorySecrets({ "openai.apiKey": KEY }))
    const { client, platform, providers } = testCore

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)

    const sent = providers.openai.extractRequests.map(({ messages }) => JSON.stringify(messages))
    expect(sent).toEqual([expect.stringContaining(COMMENT_TEXT)])
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
    const stored = db.all<{ derivationId: string }>("SELECT derivation_id AS derivationId FROM extraction_run")
    expect(stored).toHaveLength(1)
    expect(callsAfter(db, 0).filter(({ role }) => role === "extract")).toEqual(
      stored.map(({ derivationId }) => ({ role: "extract", budget: "unprompted", purposeRef: derivationId }))
    )
    expect(jobs(db).filter(({ kind }) => kind === EXTRACT_JOB)).toEqual([])
    expect(owedLines(testCore)).toEqual([])
    // What the comment says, who wrote it and what the model listed of it reach no line of the log.
    platform.logger.assertNoContent([COMMENT_TEXT, QUOTE, BASIS, REPLY, "quokka", "slips", "Priya Raman"])
  })

  test("queues no reading and asks nothing while no key serves the role, and reads the comment once a key is set", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker()
    const { client, platform, providers } = testCore
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    const kinds = await kindsQueuedCatchingUp(testCore, db)
    const keyless = { cut: kinds.includes(DERIVE_JOB), queued: kinds.includes(EXTRACT_JOB), asked: providers.openai.extractRequests.length }
    const facts = await dueDates(testCore)

    await client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await caughtUp(testCore, db)

    // The job that cut the comment was seen waiting, so a reading it queued would have been seen too.
    expect(keyless).toEqual({ cut: true, queued: false, asked: 0 })
    expect(facts).toEqual(["2026-11-21 asserted"])
    expect(providers.openai.extractRequests.map(({ model }) => model)).toEqual([EXTRACTION_MODEL])
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
    expect(owedLines(testCore)).toEqual([{ level: "info", scope: "ingest", event: "extract_owed", fields: { units: 1 } }])
    platform.logger.assertNoContent([COMMENT_TEXT, QUOTE, BASIS, REPLY, "quokka", "slips", "Priya Raman"])
  })

  test("queues no reading when a setting changes while no key serves the role", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker()
    const { client } = testCore
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)

    await client.call("settings.set", { changes: { "cost.dailyCapUsd": 6 } })
    await caughtUp(testCore, db)

    expect(owedLines(testCore)).toEqual([])
    expect(testCore.providers.openai.extractRequests).toEqual([])
  })

  test("tells whoever listens of the item whose facts a reading in the background changed", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker()
    const { client } = testCore
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])

    await client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await caughtUp(testCore, db)

    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
    expect(told).toEqual([[entityIdOf({ accountId, source: "linear", objectId: "issue-101" })]])
  })

  test("reads, as it starts with a key, the comment a core before it stored with none, and only once", async () => {
    const temp = ownTempHome()
    const keyless = await coreOverTheTracker(memorySecrets(), temp)
    await keyless.testCore.client.call("sources.configure", { accountId: keyless.accountId, containers: ["issues"], since: null })
    await caughtUp(keyless.testCore, keyless.db)
    await stopped(keyless.testCore)

    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues")
    const keyed = memorySecrets({ "openai.apiKey": KEY })
    const testCore = await ownTestCore(
      { devMethods: true, clock: clockAtStart(), secrets: keyed, connectors: { ...CONNECTORS, fixture: tracker.entry } },
      temp
    )
    testCore.providers.openai.extractReply([REPLY])
    const db = ownConnection(testCore)
    await caughtUp(testCore, db)
    const owedAtTheStart = owedLines(testCore)
    await testCore.client.call("settings.set", { changes: { "cost.dailyCapUsd": 6 } })
    await caughtUp(testCore, db)

    expect(owedAtTheStart).toEqual([{ level: "info", scope: "ingest", event: "extract_owed", fields: { units: 1 } }])
    // A change of a setting queues what is still owed, and the comment was read in its state.
    expect(owedLines(testCore)).toEqual(owedAtTheStart)
    expect(testCore.providers.openai.extractRequests).toHaveLength(1)
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
  })
})

// The small workspace's account, named after its folder.
const SAMPLE_ACCOUNT = "fixture-small"
const TICKET_ENTITY = entityIdOf({ accountId: SAMPLE_ACCOUNT, source: "linear", objectId: "issue:ENG-101" })
const PULL_REQUEST_ENTITY = entityIdOf({
  accountId: SAMPLE_ACCOUNT,
  source: "github",
  objectId: "pull_request:tallybrook/ledger-service#214"
})
const OWNER_OF_TICKET = "Who owns ENG-101?"
const STATUS_OF_TICKET = "What is the status of ENG-101?"
const DUE_DATE_OF_TICKET = "When is ENG-101 due?"
// The lines the core composes from the ticket's own record, with the value each replaced.
const OWNER_LINE = "Theo Brandt owns ENG-101 (since 2026-10-10; was Maya Okafor)"
const STATUS_LINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
const DUE_DATE_LINE = "ENG-101 is due 2026-11-21 (since 2026-11-05; was 2026-11-14)"
// When the trackers' stretches began: the ticket's first version, a quarter of an hour before the kickoff, the merge and the review.
const TICKET_OPENED = "2026-10-01T09:30:00.000Z"
const PULL_REQUEST_MERGED = "2026-11-02T09:45:00.000Z"
const TICKET_IN_REVIEW = "2026-11-03T10:00:00.000Z"
// Words of the small workspace's own text, which no line of the log may hold.
const SAMPLE_WORDS = ["billing", "webhook", "retries", "ledger", "Maya", "Theo", "ENG-101", "launch"]
// The question both the design document and the webhook thread settle, and what each says of it, from when.
const RETRY_CAP = "What is the webhook retry cap?"
const CAP_OF_FIVE = "Webhook retries are capped at 5"
const CAP_OF_THREE = "Decision: cap webhook retries at 3"
const FIVE_WRITTEN = "2026-10-05T14:00:00.000Z"
const THREE_WRITTEN = "2026-10-28T14:30:00.000Z"
// How a decision written in a text stands on its topic.
const WRITTEN_DECISION = { status: "asserted", valueKind: "text", category: null, basis: "stated" }
const NOTHING_DROPPED = {
  not_a_line: 0,
  quote: 0,
  speech_act: 0,
  subject: 0,
  owner: 0,
  due_date: 0,
  decision_words: 0,
  status: 0,
  duplicate: 0
}

type Reading = MethodResult<"dev.extractUnit">

/**
 * A whole core with the small workspace loaded, or the copy of it a test names, a key for the scripted OpenAI, and the end of every
 * answer it tells of.
 */
async function sampleCore({
  workspace = SMALL_WORKSPACE,
  ...options
}: { workspace?: string } & Pick<TestCoreOptions, "topicsByMeaning" | "spokenInRecords"> = {}) {
  const secrets = memorySecrets({ "openai.apiKey": KEY })
  const testCore = await ownTestCore({ ...options, devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  const ended = new Set<string>()
  testCore.client.on("answer.done", ({ answerId }) => void ended.add(answerId))
  await testCore.client.subscribe(["answer.done"])
  await testCore.client.call("dev.seed", { path: workspace })
  return { ...testCore, db: ownConnection(testCore), ended }
}

type SampleCore = Awaited<ReturnType<typeof sampleCore>>

/** The one line of an answer composed from the record, as it is stored: confirmed by the record, which is its check. */
function recorded(text: string): unknown {
  return {
    n: 1,
    kind: "headline",
    text,
    citations: [1],
    screenOnly: false,
    general: false,
    meeting: false,
    state: "confirmed",
    reason: "record",
    confirmed: true
  }
}

/** Puts each unit the replies are written for to the model, answered by its own reply; what code kept of each, by the object named. */
async function readEveryUnit({ client, providers }: SampleCore, replies = SMALL_REPLIES): Promise<Map<string, Reading>> {
  const readings = new Map<string, Reading>()
  for (const written of replies) {
    providers.openai.extractReply([replyText(written)])
    const { source, objectId } = written
    readings.set(objectId, await client.call("dev.extractUnit", { accountId: SAMPLE_ACCOUNT, source, objectId }))
  }
  return readings
}

/** The lines of the answer to a question, as the core stored them once it told of its end. */
async function linesOf(testCore: SampleCore, question: string): Promise<unknown[]> {
  const { answerId } = await testCore.client.call("answer.ask", { question })
  await until(testCore, () => testCore.ended.has(answerId))
  return (await testCore.client.call("answer.get", { answerId })).lines
}

describe("the small workspace's units, each read on request and answered by a reply written by hand", () => {
  test("puts every unit of what people write and of the meeting to the model once, and each is read", async () => {
    const testCore = await sampleCore()
    const { db, providers } = testCore
    const kinds = EXTRACTED_UNIT_KINDS.map(() => "?").join(", ")
    const units = db.all(
      `SELECT source, unit_key AS unitKey FROM chunk WHERE ordinal = 0 AND visibility <> 'dm' AND unit_kind IN (${kinds}) ORDER BY 1, 2`,
      ...EXTRACTED_UNIT_KINDS
    )

    const readings = await readEveryUnit(testCore)

    expect([...readings.values()].map(({ outcome }) => outcome)).toEqual(SMALL_REPLIES.map(() => "read"))
    expect(db.all("SELECT source, unit_key AS unitKey FROM extraction_run ORDER BY 1, 2")).toEqual(units)
    expect(providers.openai.extractRequests).toHaveLength(units.length)
  })

  test("passes the webhook thread's decision with no known item and with its number, and drops its proposal and its question", async () => {
    const testCore = await sampleCore()

    const thread = (await readEveryUnit(testCore)).get("message:C01/1793196000.000000")

    expect(thread).toEqual({
      outcome: "read",
      proposed: 3,
      passed: [{ line: 5, speechAct: "decides", subject: null, predicate: "decision", value: "Cap webhook retries at 3." }],
      stored: 1,
      dropped: { ...NOTHING_DROPPED, speech_act: 2 }
    })
  })

  test("passes the design document's cap of 5 as a decision too, and stores both on one topic, 3 now and 5 before it", async () => {
    const testCore = await sampleCore()

    const design = (await readEveryUnit(testCore)).get("document:billing-migration-design")
    const { subject, facts } = await testCore.client.call("facts.get", { key: RETRY_CAP })

    expect(design).toEqual({
      outcome: "read",
      proposed: 2,
      passed: [
        { line: 5, speechAct: "decides", subject: null, predicate: "decision", value: "Dual-write runs for two weeks before cutover." },
        { line: 7, speechAct: "states", subject: null, predicate: "decision", value: "Webhook retries are capped at 5." }
      ],
      stored: 2,
      dropped: NOTHING_DROPPED
    })
    expect(subject).toMatchObject({ type: "topic", label: RETRY_CAP, source: null })
    expect(facts.map(({ predicate, current, replaced }) => ({ predicate, current, replaced }))).toEqual([
      {
        predicate: "decision",
        current: [{ ...WRITTEN_DECISION, valueKey: "number:3", text: CAP_OF_THREE, validFrom: THREE_WRITTEN, validTo: null }],
        replaced: { ...WRITTEN_DECISION, valueKey: "number:5", text: CAP_OF_FIVE, validFrom: FIVE_WRITTEN, validTo: THREE_WRITTEN }
      }
    ])
  })

  test("stores the kickoff's owner and date, the merge and the status line, which bear out the records and propose nothing", async () => {
    const testCore = await sampleCore()
    const { db } = testCore

    await readEveryUnit(testCore)

    const borneOut = db.all(
      `SELECT c.subject_id AS subjectId, c.predicate, c.value_text AS said, fc.role, f.status, f.tier, f.value_text AS held,
         f.valid_from AS heldFrom
       FROM claim c JOIN fact_claim fc ON fc.claim_id = c.id JOIN fact f ON f.id = fc.fact_id
       WHERE c.method = 'llm' AND c.predicate <> 'decision' AND f.retracted_at IS NULL ORDER BY c.object_id, c.predicate`
    )
    const tracker = { role: "corroborates", status: "asserted", tier: TIERS.tracker }
    expect(borneOut).toEqual([
      { subjectId: TICKET_ENTITY, predicate: "due_date", said: "2026-11-14", ...tracker, held: "2026-11-14", heldFrom: TICKET_OPENED },
      // An owner's claim holds the words of its quote that name the person, and the stretch the person's name now.
      { subjectId: TICKET_ENTITY, predicate: "owner", said: "Maya", ...tracker, held: "Maya Okafor", heldFrom: TICKET_OPENED },
      { subjectId: PULL_REQUEST_ENTITY, predicate: "status", said: "merged", ...tracker, held: "merged", heldFrom: PULL_REQUEST_MERGED },
      { subjectId: TICKET_ENTITY, predicate: "status", said: "In Review", ...tracker, held: "In Review", heldFrom: TICKET_IN_REVIEW }
    ])
    expect(db.all("SELECT subject_id AS subjectId, predicate FROM fact WHERE status <> 'asserted'")).toEqual([])
  })

  test("drops the hand-over and the meeting's new date by their subject, as neither names an item it is about", async () => {
    const testCore = await sampleCore()

    const readings = await readEveryUnit(testCore)

    const droppedBySubject = { outcome: "read", proposed: 1, passed: [], stored: 0, dropped: { ...NOTHING_DROPPED, subject: 1 } }
    expect(readings.get("message:C01/1791626820.000000")).toEqual(droppedBySubject)
    expect(readings.get("transcript_segment:billing-sync-2026-11-04/0")).toEqual(droppedBySubject)
  })

  test("answers who owns ENG-101, its state and when it is due with the same lines it composed before the units were read", async () => {
    const testCore = await sampleCore()
    const questions = [OWNER_OF_TICKET, STATUS_OF_TICKET, DUE_DATE_OF_TICKET]
    const before: unknown[][] = []
    for (const question of questions) before.push(await linesOf(testCore, question))

    await readEveryUnit(testCore)
    const after: unknown[][] = []
    for (const question of questions) after.push(await linesOf(testCore, question))

    expect(before).toEqual([[recorded(OWNER_LINE)], [recorded(STATUS_LINE)], [recorded(DUE_DATE_LINE)]])
    expect(after).toEqual(before)
  })

  test("writes no person's name with a claim, and nothing of the workspace's text to the log", async () => {
    const testCore = await sampleCore()

    await readEveryUnit(testCore)

    expect(testCore.db.all("SELECT alias FROM alias WHERE claim_id IS NOT NULL")).toEqual([])
    expect(SAMPLE_WORDS.filter((word) => word.length < SHORTEST_SAMPLE)).toEqual([])
    testCore.platform.logger.assertNoContent(SAMPLE_WORDS)
  })

  // Replies written by hand prove only what code does with a reply: what a model makes of these units waits for a recording.
  test.todo("reads each unit as the evaluation's recording extraction-<provider>.jsonl says, once `pnpm eval record-extraction` keeps one")
})

// The question the sample asks of the cap: the replies file the cap under the world's name for it, which is worded otherwise.
const CAP_QUESTION = "What is the cap on webhook retries?"
// What an answer model writes of the cap from the topic's record: the value now, and the one it replaced.
const CAP_LINE = "The cap on webhook retries is 3 (was 5)"
const DESIGN = "document:billing-migration-design"
const DECIDING_MESSAGE = "message:C01/1793197800.000000"
// The topic's record as the answer model reads it, oldest first: the decision written in the design, then the thread's that replaced it.
const DECISION_LABEL = "record of a decision · visibility: public"
const FIVE_REPLACED = `decision (gdrive), written 2026-10-05, replaced on 2026-10-28: ${CAP_OF_FIVE}`
const THREE_LATEST = `decision (slack), written 2026-10-28, the latest read: ${CAP_OF_THREE}`

/** The replies in the order they are written, the thread's before the design document's, and with the design document's put first. */
const ORDERS: [order: string, replies: readonly WrittenReply[]][] = [
  ["the thread first", SMALL_REPLIES],
  [
    "the design document first",
    [...SMALL_REPLIES.filter(({ objectId }) => objectId === DESIGN), ...SMALL_REPLIES.filter(({ objectId }) => objectId !== DESIGN)]
  ]
]

/** The record of a decision in the evidence a model was sent: its number, and its lines as the model reads them. */
function decisionRecordIn(request: LlmRequest | undefined, label = DECISION_LABEL): { n: number; lines: string[] } {
  const sent = (request?.messages[0]?.text ?? "").split("\n")
  const at = sent.findIndex((line) => line.endsWith(`] ${label}`))
  const number = /^\[E(\d+)\] /.exec(sent[at] ?? "")?.[1]
  if (number === undefined) throw new Error("the evidence holds no record of a decision")
  const after = sent.slice(at + 1)
  const end = after.findIndex((line) => line === "" || line === "</evidence>")
  return { n: Number(number), lines: after.slice(0, end) }
}

/** A reply that writes the cap now and the one it replaced, citing the record of a decision alone. */
function capReply(request: LlmRequest): ReplyStep[] {
  return [`${CAP_LINE} [E${decisionRecordIn(request).n}]\n`]
}

/** The answer to the cap's question as the core stored it once it told of its end, the request that sent its evidence, and its objects. */
async function capAnswer(testCore: SampleCore) {
  const { client, db, providers, platform } = testCore
  const asked = providers.openai.requests.length
  const { answerId } = await client.call("answer.ask", { question: CAP_QUESTION })
  await until(testCore, () => testCore.ended.has(answerId))
  const objects = db.all<{ objectId: string }>("SELECT object_id AS objectId FROM answer_object WHERE answer_id = ?", answerId)
  return {
    answer: await client.call("answer.get", { answerId }),
    request: providers.openai.requests[asked],
    objects: objects.map(({ objectId }) => objectId),
    timing: platform.logger.records.find(({ event, fields }) => event === "timing" && fields.answerId === answerId)?.fields
  }
}

describe("the small workspace's cap on webhook retries, changed in its chat, read from replies written by hand", () => {
  describe.each(ORDERS)("read with %s", (_order, replies) => {
    test("holds the 3 as the topic's decision since the thread wrote it, and the 5 it replaced since the design document did", async () => {
      const testCore = await sampleCore()

      await readEveryUnit(testCore, replies)
      const { subject, facts } = await testCore.client.call("facts.get", { key: RETRY_CAP })

      expect(subject).toMatchObject({ type: "topic", label: RETRY_CAP, source: null })
      expect(facts.map(({ predicate, current, replaced }) => ({ predicate, current, replaced }))).toEqual([
        {
          predicate: "decision",
          current: [{ ...WRITTEN_DECISION, valueKey: "number:3", text: CAP_OF_THREE, validFrom: THREE_WRITTEN, validTo: null }],
          replaced: { ...WRITTEN_DECISION, valueKey: "number:5", text: CAP_OF_FIVE, validFrom: FIVE_WRITTEN, validTo: THREE_WRITTEN }
        }
      ])
    })

    test("answers the cap with the 3 and the 5 it replaced, citing the topic's record alone, names both decisions' objects, and logs no word of either", async () => {
      const testCore = await sampleCore()
      await readEveryUnit(testCore, replies)
      testCore.providers.openai.reply(capReply).checkReply(confirming)

      const { answer, request, objects } = await capAnswer(testCore)

      const { n, lines } = decisionRecordIn(request)
      const cited = answer.citations.map(
        ({ chunkId }) => testCore.db.get<{ text: string }>("SELECT text FROM chunk WHERE id = ?", chunkId)?.text
      )
      expect(lines).toEqual([FIVE_REPLACED, THREE_LATEST])
      expect(answer).toMatchObject({ state: "cited", reason: null, error: null })
      expect(answer.lines).toEqual([
        {
          n: 1,
          kind: "headline",
          text: CAP_LINE,
          citations: [n],
          screenOnly: false,
          general: false,
          meeting: false,
          state: "confirmed",
          reason: "supported",
          confirmed: true
        }
      ])
      // Cited as the chunk of the thread where the 3 was written, which is what its reader opens.
      expect(answer.citations).toEqual([{ n, chunkId: expect.any(String), source: "slack" }])
      expect(cited).toEqual([expect.stringContaining(CAP_OF_THREE)])
      expect(objects).toEqual(expect.arrayContaining([DECIDING_MESSAGE, DESIGN]))
      testCore.platform.logger.assertNoContent(SAMPLE_WORDS)
    })

    test("answers who owns ENG-101, its state and when it is due with the lines it composes from the tracker's record", async () => {
      const testCore = await sampleCore()
      await readEveryUnit(testCore, replies)

      const answered: unknown[][] = []
      for (const question of [OWNER_OF_TICKET, STATUS_OF_TICKET, DUE_DATE_OF_TICKET]) answered.push(await linesOf(testCore, question))

      expect(answered).toEqual([[recorded(OWNER_LINE)], [recorded(STATUS_LINE)], [recorded(DUE_DATE_LINE)]])
    })

    test("finds the topic's facts as its claims give them when the timeline is rebuilt, writes nothing, and logs no word of the workspace", async () => {
      const testCore = await sampleCore()
      const { client } = testCore
      await readEveryUnit(testCore, replies)
      const held = await client.call("facts.get", { key: RETRY_CAP })

      const rebuilt = await client.call("facts.rebuild", {})

      // Two issues and a pull request; ten keys: the items' seven, the cap's topic, and the two topics of the dual-write's free-text
      // decisions, which the scripted verdict holds compatible.
      expect(rebuilt).toEqual({
        items: 3,
        itemsReplaced: 0,
        itemsOwed: 0,
        keysChangedByItems: 0,
        keys: 10,
        keysRewritten: 0,
        versionsRetracted: 0,
        versionsInserted: 0,
        versionsRelinked: 0,
        failed: 0
      })
      expect(await client.call("facts.get", { key: RETRY_CAP })).toEqual(held)
      testCore.platform.logger.assertNoContent(SAMPLE_WORDS)
    })
  })

  test("with no decision listed in the design document, sends the 3 alone, and shows no line that says the 5 it replaced", async () => {
    const testCore = await sampleCore()
    const noDecisionInDesign = SMALL_REPLIES.map((written) =>
      written.objectId === DESIGN
        ? { ...written, statements: written.statements.filter(({ predicate }) => predicate !== "decision") }
        : written
    )
    await readEveryUnit(testCore, noDecisionInDesign)
    // Nothing of the reply holds up, so a deeper search follows: its model answers at once that nothing is recorded.
    testCore.providers.openai.reply(capReply).reply(["NOT_RECORDED\n"]).checkReply(confirming)

    const { facts } = await testCore.client.call("facts.get", { key: RETRY_CAP })
    const { answer, request, timing } = await capAnswer(testCore)

    expect(facts.map(({ current, replaced }) => ({ current: current.map(({ text }) => text), replaced }))).toEqual([
      { current: [CAP_OF_THREE], replaced: null }
    ])
    expect(decisionRecordIn(request).lines).toEqual([THREE_LATEST])
    expect(answer).toMatchObject({ state: "not_recorded", reason: "model_said_so", lines: [], citations: [] })
    expect(timing).toMatchObject({ lines: 0, droppedNumber: 1 })
  })

  // Replies written by hand prove what code makes of a decision a model lists: what a model lists of these units waits for a recording.
  test.todo(
    "answers the cap on webhook retries 3 (was 5) on the owner's recording of extraction replayed (packages/evals/recordings/extraction-<provider>.jsonl), once the owner has made one"
  )
})

// The thread's cap asked as a question the design document's topic does not go by.
const RETRIES_ASKED = "How many times is a failed webhook retried?"

/** A verdict that says the thread's 3 replaces the design document's 5, and holds any other pair compatible. */
function capReplaced(request: LlmRequest): ReplyStep[] {
  const capPair = JSON.stringify(request.messages).includes(CAP_OF_FIVE)
  const reply = capPair
    ? { new_quote: CAP_OF_THREE, old_quote: CAP_OF_FIVE, basis: "The thread sets a new cap.", verdict: "supersedes" }
    : { new_quote: "", old_quote: "", basis: "", verdict: "compatible" }
  return [JSON.stringify(reply)]
}

describe("the small workspace's cap, the thread's decision read on a question worded otherwise than the design document's", () => {
  // The design document read first, and the thread's decision on the question its topic does not go by.
  const designFirst = ORDERS[1]?.[1] ?? []
  const reworded = designFirst.map((written) => ({
    ...written,
    statements: written.statements.map((statement) =>
      statement.quote === CAP_OF_THREE ? { ...statement, new_topic: RETRIES_ASKED } : statement
    )
  }))

  test.each([
    { how: "joins the design document's topic, found by search, where the switch is left out", options: {}, joined: true },
    { how: "founds a topic of its own, with no search, where the switch is off", options: { topicsByMeaning: false }, joined: false }
  ])("$how", async ({ options, joined }) => {
    const testCore = await sampleCore(options)
    testCore.providers.openai.verdictReplyAlways(capReplaced)

    await readEveryUnit(testCore, reworded)
    const byFive = await testCore.client.call("facts.get", { key: RETRY_CAP })
    const byThree = await testCore.client.call("facts.get", { key: RETRIES_ASKED })

    const capPairs = testCore.providers.openai.verdictRequests.filter((request) => JSON.stringify(request.messages).includes(CAP_OF_FIVE))
    const held = (facts: typeof byFive): unknown =>
      facts.facts.map(({ current, replaced }) => [current.map(({ text }) => text), replaced?.text])
    expect(capPairs).toHaveLength(joined ? 1 : 0)
    expect(byThree.subject?.id === byFive.subject?.id).toBe(joined)
    expect(held(byFive)).toEqual(joined ? [[[CAP_OF_THREE], CAP_OF_FIVE]] : [[[CAP_OF_FIVE], undefined]])
    expect(held(byThree)).toEqual(joined ? [[[CAP_OF_THREE], CAP_OF_FIVE]] : [[[CAP_OF_THREE], undefined]])
  })
})

// A line the small workspace's meeting ends with in a copy of it alone: another cap, decided aloud, which nothing written takes up.
const SAID_TWO = "cap webhook retries at 2"
const MEETING_STRETCH = "transcript_segment:billing-sync-2026-11-04/8"
const TWO_PROPOSED = `proposal (meeting), decided aloud in a meeting on 2026-11-04, not written down yet: ${SAID_TWO}`
// A record that holds words of the meeting is as private as the meeting.
const PRIVATE_DECISION_LABEL = "record of a decision · visibility: private"
/** The replies written by hand, with the meeting's last stretch deciding the cap aloud. */
const DECIDING_ALOUD: readonly WrittenReply[] = SMALL_REPLIES.map((written) =>
  written.objectId !== MEETING_STRETCH
    ? written
    : {
        ...written,
        statements: [
          {
            line: 3,
            quote: SAID_TWO,
            basis: "The meeting decides the webhook retry cap.",
            speech_act: "decides",
            subject: "new",
            new_topic: RETRY_CAP,
            predicate: "decision",
            value: "Cap webhook retries at 2.",
            person: "",
            date_phrase: "",
            date_iso: "",
            since_phrase: "",
            since_iso: "",
            replaces: ""
          }
        ]
      }
)

/** A copy of the small workspace in a folder of the test's own, named as the original so its account is too, whose meeting ends so. */
function workspaceDecidingAloud(): string {
  const folder = path.join(ownTempHome().home, "small")
  fs.cpSync(SMALL_WORKSPACE, folder, { recursive: true })
  const createdAt = "2026-11-04T15:01:20.000Z"
  const payload = {
    url: null,
    createdAt,
    authorName: "Jonas Reiter",
    meetingId: "billing-sync-2026-11-04",
    meetingTitle: "Billing sync",
    seq: 10,
    channel: "system",
    startMs: 72500,
    endMs: 76000,
    text: `One more thing: let us ${SAID_TWO} instead.`
  }
  const said = {
    source: "meeting",
    objectId: "transcript_segment:billing-sync-2026-11-04/10",
    sourceVersion: createdAt,
    via: "backfill",
    occurredAt: createdAt,
    actorRef: null,
    visibility: "private",
    kind: "transcript_segment",
    op: "upsert",
    payload
  }
  fs.appendFileSync(path.join(folder, "meetings.jsonl"), `${JSON.stringify(said)}\n`)
  return folder
}

describe("the small workspace's cap on webhook retries, decided aloud in its meeting after the thread and never written down", () => {
  test("is listed after the two decisions written, the 3 still the latest read, in the record the answer model is sent", async () => {
    const testCore = await sampleCore({ workspace: workspaceDecidingAloud() })
    await readEveryUnit(testCore, DECIDING_ALOUD)
    testCore.providers.openai.reply(["NOT_RECORDED\n"])

    const { facts } = await testCore.client.call("facts.get", { key: RETRY_CAP })
    const { request } = await capAnswer(testCore)

    expect(facts.map(({ current }) => current.map(({ text }) => text))).toEqual([[CAP_OF_THREE]])
    expect(decisionRecordIn(request, PRIVATE_DECISION_LABEL).lines).toEqual([FIVE_REPLACED, THREE_LATEST, TWO_PROPOSED])
  })

  test("leaves the record out while the cap decided aloud is open, as before, on a core started with spoken lines switched off in records", async () => {
    const testCore = await sampleCore({ workspace: workspaceDecidingAloud(), spokenInRecords: false })
    await readEveryUnit(testCore, DECIDING_ALOUD)
    testCore.providers.openai.reply(["NOT_RECORDED\n"])

    const { facts } = await testCore.client.call("facts.get", { key: RETRY_CAP })
    const { request } = await capAnswer(testCore)

    expect(facts.flatMap(({ history }) => history.filter(({ status }) => status === "proposed").map(({ text }) => text))).toEqual([
      SAID_TWO
    ])
    expect(request?.messages[0]?.text).toContain(SAID_TWO)
    expect(request?.messages[0]?.text).not.toContain("record of a decision")
  })

  test("is packed on request with the record listing it or left out, and the 5's excerpt marked or not, as each call says", async () => {
    const testCore = await sampleCore({ workspace: workspaceDecidingAloud() })
    await readEveryUnit(testCore, DECIDING_ALOUD)
    const { hits, legs } = await testCore.client.call("search.query", { query: CAP_OF_FIVE, limit: 12 })
    const asked = { hits: hits.map(({ chunkId, legs: foundBy }) => ({ chunkId, legs: foundBy })), legs }
    const packed = async (switches: { replacedDecisionMarks?: boolean; spokenInRecords?: boolean }) => {
      const { excerpts } = await testCore.client.call("dev.packEvidence", { ...asked, ...switches })
      const record = excerpts.find(({ kind }) => kind === "topic_record")
      const five = excerpts.find(({ kind, text }) => kind === "hit" && text.includes(CAP_OF_FIVE))
      return { record: record?.text.split("\n"), fiveMarks: five?.marks }
    }
    const listed = [FIVE_REPLACED, THREE_LATEST, TWO_PROPOSED]
    const marked = ` · superseded: decision on ${RETRY_CAP}, replaced on 2026-10-28`

    // One core: each call says what it packs with, and one that says nothing packs as the core was started, with both on.
    expect(await packed({})).toEqual({ record: listed, fiveMarks: marked })
    expect(await packed({ replacedDecisionMarks: true, spokenInRecords: true })).toEqual({ record: listed, fiveMarks: marked })
    expect(await packed({ spokenInRecords: false })).toEqual({ record: undefined, fiveMarks: marked })
    expect(await packed({ replacedDecisionMarks: false })).toEqual({ record: listed, fiveMarks: "" })
    expect(await packed({ replacedDecisionMarks: false, spokenInRecords: false })).toEqual({ record: undefined, fiveMarks: "" })
  })
})
