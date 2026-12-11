import fs from "node:fs"
import path from "node:path"
import { type EventParams, type MethodParams, type MethodResult, NO_QUESTION_HEARD, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS } from "../../src/ingest/truncate"
import { replaceObjectClaims } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import type { Cassette } from "../../src/models/cassette"
import { ProviderError, type LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { insertAnswer, insertJob, MEETINGS_ACCOUNT, openDatabase, openStore, subjectFacts, type Db } from "../../src/store/index"
import { confirming, FakeClock, isLineCheck, MemoryLogger, type EmbedStep, type ReplyStep, type TestCore } from "../../src/testing/index"
import { issue, message, MINUTE, removal, SECOND, START } from "../ingest/support"
import { filesHolding, ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, excerptTitled, ownTestCore, recordTitled, SMALL_WORKSPACE } from "../server/support"
import { replyText, SMALL_REPLIES } from "./smallReplies"

type AnswerEventName = (typeof ANSWER_EVENTS)[number]
type Heard = { [E in AnswerEventName]: { name: E; params: EventParams<E> } }[AnswerEventName]
type Line = EventParams<"answer.line">["line"]
type Citation = EventParams<"answer.citations">["citations"][number]

/** An answer as a client that followed it saw it. */
interface Followed {
  answerId: string
  /** The events told of the answer, by name, in the order they came. */
  events: AnswerEventName[]
  lines: Line[]
  /** The sources as they were last told. */
  citations: Citation[]
  done: EventParams<"answer.done">
}

const ANSWER_EVENTS = ["answer.state", "answer.line", "answer.check", "answer.citations", "answer.done"] as const
// What a line of a recording says in the open: which kind of call it answers, and the model that was asked.
const RECORDED_CALL_SCHEMA = z.object({ kind: z.string(), model: z.string() })
// The key a line of a recording is kept under, which is the same for the same request.
const RECORDED_KEY_SCHEMA = z.object({ kind: z.string(), key: z.string() })
// An object as a workspace's question set names one, and a question of the set with where its answer stands and stood before.
const OBJECT_SCHEMA = z.object({ source: z.string(), objectId: z.string() })
const QUESTION_SCHEMA = z.object({ question: z.string(), evidence: z.array(OBJECT_SCHEMA), previousEvidence: z.array(OBJECT_SCHEMA) })
const SPANS_SCHEMA = z.array(z.object({ objectId: z.string() }))
const KEY = "made-up-openai-key-0123456789"
const SLOW_EMBEDDING_MS = 10 * SECOND
const CHUNKS = 34
const VECTOR_INDEX = "vec_text_embedding_3_small_512"
const DATABASE_FILE = path.join("db", "kuroko.db")
// A minute after one of the workspace's messages was posted, and a minute before it was deleted.
const WHILE_THE_MESSAGE_STOOD = Date.parse("2026-10-21T13:03:00.000Z")
// A minute after that message was deleted: between the two moments the workspace holds its deletion and nothing else.
const ONCE_THE_MESSAGE_WAS_DELETED = WHILE_THE_MESSAGE_STOOD + 2 * MINUTE
// After the design was written and before one of its sections was edited, which gave every section the edit's time.
const BEFORE_THE_DESIGN_WAS_EDITED = "2026-10-12T00:00:00.000Z"
const TICKET_TITLE = "ENG-101 Migrate billing to the new ledger service"
// The workspace's own question about the owner. It names no ticket, and the search by every leg brings none of its evidence.
const OWNER_QUESTION = "Who owns the billing migration now?"
// The same question with the ticket named by its key, which every search brings first. It and the next ask why as well, which
// only a model can answer: the record answers a plain question about one issue with no model.
const TICKET_OWNER_QUESTION = "Who owns ENG-101 now, and why?"
const STATUS_QUESTION = "What is the status of ENG-101, and why?"
const BUDGET_QUESTION = "What is the budget?"
// Its words are in the workspace and its answer is not: the search finds chunks, and only the model can say they do not answer.
const MIGRATION_BUDGET_QUESTION = "What is the budget for the billing migration?"
const OWNER = "Theo Brandt"
const OWNER_BEFORE = "Maya Okafor"
// Named and dated as the ticket's history writes the change: a line's names and dates have to be in an excerpt it cites.
const OWNER_HEADLINE = `${OWNER} owns the billing migration (since 2026-10-10; was ${OWNER_BEFORE})`
// What the kick-off said of the owner, in its words: the claim that the hand-over and the ticket's change replaced.
const REPLACED_OWNER_HEADLINE = "Maya is leading the billing migration"
// Where the workspace's question set says the owner's name stands now, and where the name it replaced stood.
const OWNER_EVIDENCE = evidenceOf(OWNER_QUESTION)
const STATUS_HEADLINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
const ALL_LEGS_OK = { exact: "ok", keyword: "ok", vector: "ok" }
const KEYWORD_LEGS = { exact: "ok", keyword: "ok", vector: "off" }
const NOT_EVERY_CHUNK = { exact: "ok", keyword: "ok", vector: "partial" }
// What the stand-in says each reply used: enough for the meter to have something to price.
const USED = { inputTokens: 1_000, outputTokens: 50 }
// What a line says of its check as it is told, while the check is under way, and what it says when no verdict was held to it.
const CHECKING = { state: "checking", reason: null }
const UNAVAILABLE = { state: "not_confirmed", reason: "unavailable" }
// Words of the questions, of the replies and of the workspace's own text, none of which is in an identifier or a model's name.
const CONTENT = [
  "billing",
  "budget",
  "Brandt",
  "Okafor",
  "Whitlock",
  "In Review",
  "In Progress",
  "ledger",
  "webhook",
  "ENG-101",
  "Kicking off",
  "idempotency",
  "invoice",
  "cutover",
  "the team's chat"
]

interface CoreOptions {
  /** Whether the core holds the key of the provider whose stand-in answers and embeds; it does unless told otherwise. */
  key?: boolean
  /** Null starts the core without the vector extension. */
  vecExtensionPath?: null
  /** Has the embedding model take ten seconds on the clock over the workspace's chunks, so that none has a vector until the test moves time. */
  slowEmbedding?: boolean
  /** False leaves the core without any source, as a new install is: the workspace is not loaded. */
  workspace?: boolean
  /** Has the core's model calls recorded, or answered from a recording with the stand-in left out. */
  cassette?: Cassette
}

/**
 * A whole core that has loaded the small workspace, with the scripted stand-in as its answer model and the stand-in's
 * word-hash vectors as its embeddings. `heard` is every answer event its connection was told of.
 */
async function answeringCore(options: CoreOptions = {}) {
  const { key = true, vecExtensionPath, slowEmbedding = false, workspace = true, cassette } = options
  const secrets = memorySecrets(key ? { "openai.apiKey": KEY } : {})
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets, vecExtensionPath, cassette })
  const heard: Heard[] = []
  for (const name of ANSWER_EVENTS) testCore.client.on(name, (params) => void heard.push({ name, params } as Heard))
  await testCore.client.subscribe([...ANSWER_EVENTS])
  if (slowEmbedding) testCore.providers.openai.embedReply([{ pauseMs: SLOW_EMBEDDING_MS }])
  if (workspace) await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const core = { ...testCore, llm: testCore.providers.openai, heard }
  if (workspace && key && vecExtensionPath !== null && !slowEmbedding) await untilEmbedded(core)
  return core
}

type AnsweringCore = Awaited<ReturnType<typeof answeringCore>>

/**
 * Lets the core's background work go on, a job each time its clock lets it, until `done` says so. The clock moves `restMs` at
 * each look, which is none unless a meeting's rest is in the way: that rest follows each job taken while a meeting is live.
 */
async function until({ platform }: TestCore, done: () => boolean | Promise<boolean>, restMs = 0): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (await done()) return
    platform.clock.advance(restMs)
    await eventLoopTurn()
  }
  throw new Error("what the test waits for did not come about")
}

/** Lets the embedding worker go on until every chunk of the workspace has its vector. */
function untilEmbedded(core: TestCore): Promise<void> {
  return until(core, async () => (await core.client.call("health", {})).vectors.embedded === CHUNKS)
}

/** Lets the background work go on until every chunk of the workspace waits for a vector of the model in use, and none has one. */
function untilEveryChunkWaits(core: TestCore): Promise<void> {
  return until(core, async () => {
    const { vectors } = await core.client.call("health", {})
    return vectors.embedded === 0 && vectors.waiting === CHUNKS
  })
}

/** The label lines of the excerpts each request for a reply was sent, by their numbers, in order: none for a question the sources gave nothing on. */
function sentExcerpts(core: AnsweringCore): string[][] {
  return core.llm.requests.map((request) => request.messages[0]?.text.match(/^\[E\d+\]/gm) ?? [])
}

/** Asks a question, with an image of the screen when one is given, and follows its answer to the end. */
async function ask(core: AnsweringCore, question: string, image?: MethodParams<"answer.ask">["image"]): Promise<Followed> {
  const { answerId } = await core.client.call("answer.ask", image === undefined ? { question } : { question, image })
  return followed(core, answerId)
}

/**
 * Asks a question and follows its answer to the end while the clock moves on, a tenth of a second at each turn: an answer
 * whose search waits out a time limit gets past it.
 */
async function askAsTimePasses(core: AnsweringCore, question: string): Promise<Followed> {
  const { answerId } = await core.client.call("answer.ask", { question })
  const ended = (): boolean => core.heard.some((event) => event.name === "answer.done" && event.params.answerId === answerId)
  await until(core, () => {
    if (!ended()) core.platform.clock.advance(SECOND / 10)
    return ended()
  })
  return followed(core, answerId)
}

/** What was told of an answer, once its end has been told. */
async function followed(core: AnsweringCore, answerId: string): Promise<Followed> {
  const mine = (): Heard[] => core.heard.filter((event) => event.params.answerId === answerId)
  await until(core, () => mine().some((event) => event.name === "answer.done"))
  const events = mine()
  const done = events.flatMap((event) => (event.name === "answer.done" ? [event.params] : [])).at(-1)
  if (done === undefined) throw new Error("the answer's end was not told")
  return {
    answerId,
    events: events.map((event) => event.name),
    lines: events.flatMap((event) => (event.name === "answer.line" ? [event.params.line] : [])),
    citations: events.flatMap((event) => (event.name === "answer.citations" ? [event.params.citations] : [])).at(-1) ?? [],
    done
  }
}

/** A reply that says how the ticket stands, in one line that cites the ticket, with what the reply used. */
function statusReply(request: LlmRequest) {
  return [`${STATUS_HEADLINE} [E${excerptTitled(request, TICKET_TITLE)}]\n`, { end: USED }]
}

/** What the small workspace's question set says of a question: the objects that hold its answer now, and those that held the one before. */
function evidenceOf(question: string): z.infer<typeof QUESTION_SCHEMA> {
  const questions = z.array(QUESTION_SCHEMA).parse(JSON.parse(fs.readFileSync(path.join(SMALL_WORKSPACE, "questions.json"), "utf8")))
  const asked = questions.find((candidate) => candidate.question === question)
  if (asked === undefined) throw new Error("the small workspace's question set does not ask this question")
  return asked
}

/**
 * The numbers of the excerpts cut from one of the objects, among those of the answer that read last. The core records
 * the chunks an answer reads before it asks the model, in the order of their numbers.
 */
function excerptsCutFrom(db: Db, objects: readonly z.infer<typeof OBJECT_SCHEMA>[]): number[] {
  const read = db.all<{ source: string; spansJson: string }>(
    `SELECT c.source, c.spans_json AS spansJson FROM read_audit r JOIN chunk c ON c.id = r.chunk_id
     WHERE r.purpose_ref = (SELECT purpose_ref FROM read_audit ORDER BY seq DESC LIMIT 1) ORDER BY r.seq`
  )
  return read.flatMap(({ source, spansJson }, index) => {
    const cutFrom = SPANS_SCHEMA.parse(JSON.parse(spansJson)).map((span) => span.objectId)
    return objects.some((object) => object.source === source && cutFrom.includes(object.objectId)) ? [index + 1] : []
  })
}

/**
 * The excerpts cut from the evidence of who owns the migration now and of who owned it before, by their numbers. Throws
 * when the model was sent none of either: a reply could then only cite what says nothing of the owner.
 */
function ownerExcerpts(db: Db): [number, number] {
  const [now] = excerptsCutFrom(db, OWNER_EVIDENCE.evidence)
  const [before] = excerptsCutFrom(db, OWNER_EVIDENCE.previousEvidence)
  if (now === undefined || before === undefined)
    throw new Error("the model was not sent the evidence of the owner now and of the owner before")
  return [now, before]
}

/** A reply that names the migration's owner in the changed-value form, citing the evidence of the owner now and of the owner before. */
function ownerReply(db: Db, headline: string = OWNER_HEADLINE) {
  return () => {
    const [now, before] = ownerExcerpts(db)
    return [`${headline} [E${now}][E${before}]\n`, { end: USED }]
  }
}

/** A reply that names the migration's owner in the changed-value form, citing the ticket's record alone, with what the reply used. */
function recordReply(request: LlmRequest) {
  return [`${OWNER_HEADLINE} [E${recordTitled(request, TICKET_TITLE)}]\n`, { end: USED }]
}

/** The stages a client was told an answer went through, in order. */
function stagesOf(core: AnsweringCore, answerId: string): string[] {
  return core.heard.flatMap((event) => (event.name === "answer.state" && event.params.answerId === answerId ? [event.params.state] : []))
}

/** How many calls each role of the answer models made, as the meter keeps them. */
function answerCalls(core: AnsweringCore): unknown[] {
  return ownConnection(core).all("SELECT role, count(*) AS calls FROM model_call WHERE role <> 'embed' GROUP BY role ORDER BY role")
}

/** The first request the stand-in was sent. */
function firstRequest({ llm }: AnsweringCore): LlmRequest {
  const [request] = llm.requests
  if (request === undefined) throw new Error("the stand-in was sent no request")
  return request
}

/** The id of the one segment a line's check was sent whose text holds these words. */
function segmentHolding(request: LlmRequest, words: string): string {
  const ids = (request.cachedContext ?? "").split("\n").flatMap((line) => {
    const id = /^\[(E\d+\.\d+)\] /.exec(line)?.[1]
    return id !== undefined && line.includes(words) ? [id] : []
  })
  const [id] = ids
  if (id === undefined || ids.length > 1) throw new Error(`the check was sent ${ids.length} segments that hold the words looked for`)
  return id
}

/** A connection of the test's own to a core's database, opened the way the core opens its own. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** An event that named the stored answers which changed, with what the store held of each as the event arrived. */
interface ChangeHeard {
  answerIds: string[]
  /** What each named answer said in the store by then: null for one whose lines are erased, undefined for one that is gone. */
  texts: (string | null | undefined)[]
}

/**
 * Has a core's connection hear which stored answers changed, and returns what it hears. What the store holds is read as
 * each event arrives, through a connection of the test's own, which sees only what is stored.
 */
async function hearingChanges(core: TestCore): Promise<ChangeHeard[]> {
  const db = ownConnection(core)
  const heard: ChangeHeard[] = []
  core.client.on("answers.changed", ({ answerIds }) => {
    const texts = answerIds.map((id) => db.get<{ text: string | null }>("SELECT text FROM answer WHERE id = ?", id)?.text)
    heard.push({ answerIds, texts })
  })
  await core.client.subscribe(["answers.changed"])
  return heard
}

/** How many of the index's vectors belong to a chunk the index no longer keeps a vector of, in its two tables. */
function vectorsOfNoChunk(db: Db): number[] {
  return [VECTOR_INDEX, `${VECTOR_INDEX}_full`].map(
    (table) =>
      db.get<{ vectors: number }>(
        `SELECT count(*) AS vectors FROM ${table} WHERE rowid NOT IN (SELECT chunk_rowid FROM chunk_embedding WHERE index_name = ?)`,
        VECTOR_INDEX
      )?.vectors ?? -1
  )
}

/**
 * A run of the bytes of each whole vector that belongs to a chunk the index no longer keeps a vector of. Most numbers of a
 * word-hash vector are zero: the run goes from the first that is not to the second, and is short enough to lie whole in a page.
 */
function bytesOfVectorsOfNoChunk(db: Db): Buffer[] {
  const left = db.all<{ embedding: Uint8Array }>(
    `SELECT embedding FROM ${VECTOR_INDEX}_full WHERE rowid NOT IN (SELECT chunk_rowid FROM chunk_embedding WHERE index_name = ?)`,
    VECTOR_INDEX
  )
  return left.map(({ embedding }) => {
    const bytes = Uint8Array.from(embedding)
    const numbers = new Float32Array(bytes.buffer)
    const [first = 0, second = first] = [...numbers.keys()].filter((position) => numbers[position] !== 0)
    return Buffer.from(bytes.subarray(first * 4, (second + 1) * 4))
  })
}

/** A workspace folder of the test's own that holds one ticket and nothing else, for a core to load beside what it holds. */
function laterTicket(): string {
  const folder = path.join(ownTempHome().home, "later")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "tracker.jsonl"), `${JSON.stringify(issue("issue-900"))}\n`)
  return folder
}

/** How many texts the stand-in was asked to embed as what the sources say, over all its requests. */
function documentsEmbedded({ providers }: TestCore): number {
  return providers.openai.embedRequests.flatMap((request) => (request.purpose === "document" ? request.texts : [])).length
}

describe("a core that holds a key and has loaded the small workspace", () => {
  test("has written a vector for every chunk, and says so", async () => {
    const core = await answeringCore()

    const health = await core.client.call("health", {})
    const texts = core.llm.embedRequests.flatMap((request) => (request.purpose === "document" ? request.texts : []))

    expect(health).toMatchObject({
      status: "ok",
      vectorSearch: true,
      models: { answer: true, embedding: true },
      vectors: { embedded: CHUNKS, waiting: 0 },
      jobs: { pending: 1, running: 0, failed: 0 }
    })
    expect(texts).toHaveLength(CHUNKS)
    const db = ownConnection(core)
    expect(db.all("SELECT name, model, dimensions FROM vector_index")).toEqual([
      { name: "vec_text_embedding_3_small_512", model: "text-embedding-3-small", dimensions: 512 }
    ])
    // The one job that waits is none of the embedding's: the workspace holds a deletion, and the log file is emptied of it later.
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
  })

  test("searches by meaning as well as by key and word, names the legs that found each hit, and says that every leg took part", async () => {
    const core = await answeringCore()

    const found = await core.client.call("search.query", { query: "Is the cap on webhook retries still what the design says?" })

    expect(found.legs).toEqual(ALL_LEGS_OK)
    expect(found.hits.length).toBeGreaterThan(3)
    expect(found.hits.filter((hit) => hit.legs.includes("vector")).length).toBeGreaterThan(3)
    expect(found.hits.some((hit) => hit.legs.includes("keyword") && hit.legs.includes("vector"))).toBe(true)
    expect(found.hits.every((hit) => hit.snippet !== "")).toBe(true)
    expect(core.llm.embedRequests.at(-1)).toMatchObject({
      purpose: "query",
      texts: ["Is the cap on webhook retries still what the design says?"]
    })
  })

  test("says of a search and of an answer that search by meaning could not reach every chunk, while a chunk that was cut later waits for its vector", async () => {
    const core = await answeringCore()
    const later = laterTicket()
    const embedCalls = core.llm.embedRequests.length
    // Refused for what was asked: the ticket's chunk waits for its vector until the queue is taken from again.
    core.llm.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])
    await core.client.call("dev.seed", { path: later })
    await until(core, () => core.llm.embedRequests.length === embedCalls + 1)
    core.llm.reply(ownerReply(ownConnection(core)))

    const found = await core.client.call("search.query", { query: TICKET_OWNER_QUESTION })
    const answer = await ask(core, TICKET_OWNER_QUESTION)
    core.platform.clock.advance(30 * SECOND)
    await until(core, async () => (await core.client.call("health", {})).vectors.waiting === 0)
    const whole = await core.client.call("search.query", { query: TICKET_OWNER_QUESTION })

    expect(found.legs).toEqual(NOT_EVERY_CHUNK)
    expect(found.hits.filter((hit) => hit.legs.includes("vector")).length).toBeGreaterThan(3)
    expect(answer.done).toMatchObject({ outcome: "cited", legs: NOT_EVERY_CHUNK })
    expect(whole.legs).toEqual(ALL_LEGS_OK)
  })

  test("says the same while the chunks that no queue holds are still to be looked for, as while a run that failed waits for its next try", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    const whole = await core.client.call("search.query", { query: OWNER_QUESTION })
    const inAMinute = new Date(core.platform.clock.now() + 60 * SECOND).toISOString()
    const now = new Date(core.platform.clock.now()).toISOString()

    insertJob(db, { id: "a-later-try", kind: "embed-backlog", key: "embed-backlog", payload: {}, runAt: inAMinute, at: now })
    const pending = await core.client.call("search.query", { query: OWNER_QUESTION })
    core.platform.clock.advance(60 * SECOND)
    await until(core, async () => (await core.client.call("health", {})).jobs.pending === 0)
    const lookedFor = await core.client.call("search.query", { query: OWNER_QUESTION })

    expect([whole.legs, pending.legs, lookedFor.legs]).toEqual([ALL_LEGS_OK, NOT_EVERY_CHUNK, ALL_LEGS_OK])
    expect(pending.hits).toEqual(whole.hits)
  })

  test("answers a question the workspace holds the answer to with lines whose every citation leads to a chunk and, through it, to the stored event of an object's current version", async () => {
    const core = await answeringCore()
    core.llm.reply((request) => {
      const ticket = excerptTitled(request, TICKET_TITLE)
      const other = ticket === 1 ? 2 : 1
      return [`${STATUS_HEADLINE} [E${ticket}]\n`, `- more on it is in the team's chat [E${other}]\n`, { end: USED }]
    })

    const answer = await ask(core, STATUS_QUESTION)

    const db = ownConnection(core)
    const stored = db.all<{ n: number; chunkId: string; objectId: string; eventSeq: number }>(
      "SELECT n, chunk_id AS chunkId, object_id AS objectId, event_seq AS eventSeq FROM answer_citation WHERE answer_id = ? ORDER BY n",
      answer.answerId
    )
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.events).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.citations",
      "answer.line",
      "answer.state",
      "answer.check",
      "answer.check",
      "answer.done"
    ])
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: STATUS_HEADLINE,
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      },
      {
        n: 2,
        kind: "bullet",
        text: "more on it is in the team's chat",
        citations: [2],
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      }
    ])
    expect(answer.citations.map((citation) => citation.n)).toEqual([1, 2])
    expect(answer.citations[0]).toMatchObject({ source: "linear", title: TICKET_TITLE, url: "https://linear.example/issue/ENG-101" })
    expect(stored.map(({ n, chunkId }) => ({ n, chunkId }))).toEqual(answer.citations.map(({ n, chunkId }) => ({ n, chunkId })))
    for (const citation of stored) {
      const opened = await core.client.call("search.open", { chunkId: citation.chunkId })
      const event = db.get<{ objectId: string; op: string; held: number }>(
        "SELECT object_id AS objectId, op, payload_json IS NOT NULL AS held FROM source_event WHERE seq = ?",
        citation.eventSeq
      )
      const head = db.get<{ latestSeq: number }>(
        "SELECT latest_seq AS latestSeq FROM object_head WHERE source = ? AND object_id = ?",
        opened.source,
        citation.objectId
      )
      // The chunk is there, the version it was cut from is in the log with its content, and it is the object's newest.
      expect(opened.spans[0]).toMatchObject({ objectId: citation.objectId, current: true })
      expect(event).toEqual({ objectId: citation.objectId, op: "upsert", held: 1 })
      expect(head).toEqual({ latestSeq: citation.eventSeq })
    }
    expect(stored[0]?.objectId).toBe("issue:ENG-101")
  })

  test("shows who owns the billing migration now, asked by its ticket's key, in the changed-value form: each name the line holds is in an excerpt it cites, so it passes its checks", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    core.llm.reply(ownerReply(db))

    const answer = await ask(core, TICKET_OWNER_QUESTION)

    const cited = ownerExcerpts(db)
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: OWNER_HEADLINE,
        citations: cited,
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      }
    ])
    expect(answer.citations.map((citation) => citation.n)).toEqual([...cited].sort((a, b) => a - b))
    expect(answer.events).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.state",
      "answer.check",
      "answer.done"
    ])
  })

  // What the search brings and what no check can see are held here as they are: the test fails on the day either changes.
  test("asked who owns the billing migration in the workspace's own words, is sent the kick-off's claim, and last the ticket's record, since the kick-off names its key: a reply that repeats the kick-off's claim still passes the checks in code", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    core.llm.reply(() => [
      `${REPLACED_OWNER_HEADLINE} [E${excerptsCutFrom(db, OWNER_EVIDENCE.previousEvidence).join("][E")}]\n`,
      { end: USED }
    ])

    const answer = await ask(core, OWNER_QUESTION)

    const kickOff = excerptsCutFrom(db, OWNER_EVIDENCE.previousEvidence)
    const labels = (firstRequest(core).messages[0]?.text ?? "").split("\n").filter((line) => /^\[E\d+\] /.test(line))
    expect(kickOff).toHaveLength(1)
    expect(excerptsCutFrom(db, OWNER_EVIDENCE.evidence)).toEqual([8])
    expect(labels[7]).toBe(`[E8] source: linear · record of the issue: ${TICKET_TITLE} · visibility: public`)
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: REPLACED_OWNER_HEADLINE,
        citations: kickOff,
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      }
    ])
  })

  test("asked who owns the billing migration in the workspace's own words, is sent the ticket's record because the kick-off names its key, and shows a reply that cites it with the owner now and the one before as cited", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    core.llm.reply(recordReply).checkReply(confirming)

    const answer = await ask(core, OWNER_QUESTION)

    const sent = (firstRequest(core).messages[0]?.text ?? "").split("\n")
    const label = `[E8] source: linear · record of the issue: ${TICKET_TITLE} · visibility: public`
    // What the record is cited as: the last chunk of the ticket's own text.
    const ticket = db.get<{ id: string }>("SELECT id FROM chunk WHERE title = ? ORDER BY ordinal DESC", TICKET_TITLE)
    const head = db.get<{ latestSeq: number }>(
      "SELECT latest_seq AS latestSeq FROM object_head WHERE source = ? AND object_id = ?",
      "linear",
      "issue:ENG-101"
    )
    const stored = db.all(
      "SELECT n, chunk_id AS chunkId, object_id AS objectId, event_seq AS eventSeq FROM answer_citation WHERE answer_id = ?",
      answer.answerId
    )
    const line = { n: 1, kind: "headline", text: OWNER_HEADLINE, citations: [8], screenOnly: false, general: false, meeting: false }
    expect(sent.slice(sent.indexOf(label), sent.indexOf("</evidence>"))).toEqual([
      label,
      "owner: Maya Okafor, from when it was made until 2026-10-10",
      "owner: Theo Brandt, from 2026-10-10, holds today",
      "status: Todo, from when it was made until 2026-10-12",
      "status: In Progress, from 2026-10-12 until 2026-11-03",
      "status: In Review, from 2026-11-03, holds today",
      "due date: 2026-11-14, from when it was made until 2026-11-05",
      "due date: 2026-11-21, from 2026-11-05, holds today"
    ])
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.lines).toEqual([{ ...line, ...CHECKING, confirmed: false }])
    expect(core.heard.flatMap((event) => (event.name === "answer.check" ? [event.params] : []))).toEqual([
      { answerId: answer.answerId, n: 1, state: "confirmed", reason: "supported" }
    ])
    expect(answer.citations).toEqual([
      {
        n: 8,
        chunkId: ticket?.id,
        source: "linear",
        title: TICKET_TITLE,
        url: "https://linear.example/issue/ENG-101",
        ts: "2026-11-05T09:10:00.000Z",
        visibility: "public"
      }
    ])
    expect(stored).toEqual([{ n: 8, chunkId: ticket?.id, objectId: "issue:ENG-101", eventSeq: head?.latestSeq }])
  })

  test("keeps nothing of what an answer said that was sent the ticket's record once the ticket is deleted at its source", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await answeringCore({ workspace: false })
    await core.client.call("dev.seed", { path: workspace })
    await untilEmbedded(core)
    core.llm.reply(recordReply)
    const answer = await ask(core, OWNER_QUESTION)
    const changes = await hearingChanges(core)
    const deleted = removal("tombstone", issue("issue:ENG-101"), "2026-11-06T00:00:00.000Z")

    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deleted)}\n`)
    await core.client.call("dev.seed", { path: workspace })
    const after = await core.client.call("answer.get", { answerId: answer.answerId })

    expect(answer.lines.map(({ text, citations }) => ({ text, citations }))).toEqual([{ text: OWNER_HEADLINE, citations: [8] }])
    expect(after).toMatchObject({ state: "cited", question: OWNER_QUESTION, lines: [] })
    expect(after.citations).toEqual(answer.citations.map(({ n, chunkId, source }) => ({ n, chunkId, source })))
    expect(changes).toEqual([{ answerIds: [answer.answerId], texts: [null] }])
  })

  test("lets the checker find the kick-off's claim replaced by the ticket's record", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    const kickOff = (): number[] => excerptsCutFrom(db, OWNER_EVIDENCE.previousEvidence)
    core.llm
      .reply(() => [`${REPLACED_OWNER_HEADLINE} [E${kickOff().join("][E")}]\n`, { end: USED }])
      // The kick-off was posted on 2026-10-01, and the record holds the owner from 2026-10-10, a change the tracker recorded.
      .checkReply((request) => {
        const support = [segmentHolding(request, "Kicking off the billing migration")]
        const against = [segmentHolding(request, "owner: Theo Brandt, from 2026-10-10, holds today")]
        return [JSON.stringify({ support, against, verdict: "SUPERSEDED" })]
      })

    const answer = await ask(core, OWNER_QUESTION)

    const line = {
      n: 1,
      kind: "headline",
      text: REPLACED_OWNER_HEADLINE,
      citations: kickOff(),
      screenOnly: false,
      general: false,
      meeting: false
    }
    const replaced = { state: "not_confirmed", reason: "superseded" }
    expect(answer.lines).toEqual([{ ...line, ...CHECKING, confirmed: false }])
    expect(core.heard.flatMap((event) => (event.name === "answer.check" ? [event.params] : []))).toEqual([
      { answerId: answer.answerId, n: 1, ...replaced }
    ])
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect((await core.client.call("answer.get", { answerId: answer.answerId })).lines).toEqual([
      { ...line, ...replaced, confirmed: false }
    ])
  })

  test("searches a question that names the key and more, and sends the ticket's chunk first and its record last", async () => {
    const core = await answeringCore()
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])

    // The whole app's question holds more than asking words, so code cannot tell that the record is all it asks: it is searched.
    await ask(core, "Who owns ENG-101, the billing migration?")

    const request = firstRequest(core)
    const labels = (request.messages[0]?.text ?? "").split("\n").filter((line) => /^\[E\d+\] /.test(line))
    expect(ownConnection(core).all("SELECT role FROM model_call WHERE role <> 'embed'")).toEqual([{ role: "answer.fast" }])
    expect([excerptTitled(request, TICKET_TITLE), recordTitled(request, TICKET_TITLE)]).toEqual([1, labels.length])
  })

  test("drops the same reply with the wrong name in it, and the answer ends as not recorded: nothing the reply said was supported", async () => {
    const core = await answeringCore()
    core.llm.reply(ownerReply(ownConnection(core), OWNER_HEADLINE.replace(OWNER, "Sam Whitlock")))
    // Nothing of the reply held up, so a deeper search follows: its model answers at once that nothing is recorded.
    core.llm.reply(["NOT_RECORDED\n"])

    const answer = await ask(core, TICKET_OWNER_QUESTION)

    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(answer.events).toEqual(["answer.state", "answer.state", "answer.state", "answer.state", "answer.done"])
    expect(stagesOf(core, answer.answerId)).toEqual(["retrieving", "generating", "following_up", "generating"])
    expect(core.llm.requests).toHaveLength(2)
    expect(answerCalls(core)).toEqual([
      { role: "answer.deep", calls: 1 },
      { role: "answer.fast", calls: 1 }
    ])
    expect(await core.client.call("answer.get", { answerId: answer.answerId })).toMatchObject({
      state: "not_recorded",
      reason: "model_said_so",
      lines: [],
      citations: [],
      trail: []
    })
    expect(core.platform.logger.records.find((record) => record.event === "timing")?.fields).toMatchObject({ lines: 0, droppedName: 1 })
  })

  test("drops the same reply with a date that no excerpt it cites holds, though the ticket holds its year, its month and its day in other dates", async () => {
    const core = await answeringCore()
    core.llm.reply(ownerReply(ownConnection(core), OWNER_HEADLINE.replace("2026-10-10", "2026-10-11")))
    // Nothing of the reply held up, so a deeper search follows: its model answers at once that nothing is recorded.
    core.llm.reply(["NOT_RECORDED\n"])

    const answer = await ask(core, TICKET_OWNER_QUESTION)

    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(stagesOf(core, answer.answerId)).toEqual(["retrieving", "generating", "following_up", "generating"])
    expect(answerCalls(core)).toEqual([
      { role: "answer.deep", calls: 1 },
      { role: "answer.fast", calls: 1 }
    ])
    expect(answer.lines).toEqual([])
    expect(core.platform.logger.records.find((record) => record.event === "timing")?.fields).toMatchObject({ lines: 0, droppedNumber: 1 })
  })

  test("stops an answer that is being worked out when asked to, which ends it as cancelled with the lines it had shown", async () => {
    const core = await answeringCore()
    core.llm.reply((request) => [...statusReply(request).slice(0, 1), { pauseMs: 60 * SECOND }])
    const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, () => core.heard.some((event) => event.name === "answer.line"))

    const cancelled = await core.client.call("answer.cancel", { answerId })
    const answer = await followed(core, answerId)
    const again = await core.client.call("answer.cancel", { answerId })

    expect([cancelled, again]).toEqual([{ cancelled: true }, { cancelled: false }])
    expect(answer.done).toMatchObject({ outcome: "cancelled" })
    expect(await core.client.call("answer.get", { answerId })).toMatchObject({
      state: "cancelled",
      lines: [{ kind: "headline", text: STATUS_HEADLINE, citations: [1] }],
      citations: [{ n: 1, source: "linear" }]
    })
  })

  test("keeps what the user made of an answer, and hands the stored answer back with it", async () => {
    const core = await answeringCore()
    core.llm.reply(statusReply)
    const answer = await ask(core, STATUS_QUESTION)

    const before = await core.client.call("answer.get", { answerId: answer.answerId })
    await core.client.call("answer.feedback", { answerId: answer.answerId, verdict: "wrong" })
    await core.client.call("answer.feedback", { answerId: answer.answerId, verdict: "right" })

    const stored: MethodResult<"answer.get"> = {
      answerId: answer.answerId,
      askedAt: "2026-11-07T00:00:00.000Z",
      question: STATUS_QUESTION,
      state: "cited",
      reason: null,
      error: null,
      // A line is told while it is checked and read back as what the check came to: the stand-in finds nothing stated.
      lines: answer.lines.map((line) => ({ ...line, state: "not_confirmed", reason: "not_stated" })),
      citations: answer.citations.map(({ n, chunkId, source }) => ({ n, chunkId, source })),
      timings: answer.done.timings,
      verdict: null,
      trail: []
    }
    expect(before).toEqual(stored)
    expect(await core.client.call("answer.get", { answerId: answer.answerId })).toEqual({ ...stored, verdict: "right" })
    await expect(core.client.call("answer.feedback", { answerId: "wombat-value", verdict: "right" })).rejects.toMatchObject({
      code: "not_found"
    })
    await expect(core.client.call("answer.get", { answerId: "wombat-value" })).rejects.toMatchObject({ code: "not_found" })
  })

  test("keeps nothing of what an answer said once the ticket it cites is deleted at its source, and hands the answer back with no line", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await answeringCore({ workspace: false })
    await core.client.call("dev.seed", { path: workspace })
    await untilEmbedded(core)
    core.llm.reply(statusReply)
    const answer = await ask(core, STATUS_QUESTION)
    const deleted = removal("tombstone", issue("issue:ENG-101"), "2026-11-06T00:00:00.000Z")
    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deleted)}\n`)

    await core.client.call("dev.seed", { path: workspace })
    const after = await core.client.call("answer.get", { answerId: answer.answerId })

    expect(answer.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
    expect(after).toMatchObject({ state: "cited", question: STATUS_QUESTION, lines: [], verdict: null })
    expect(after.citations).toEqual(answer.citations.map(({ n, chunkId, source }) => ({ n, chunkId, source })))
    expect(ownConnection(core).all("SELECT text FROM answer")).toEqual([{ text: null }])
  })

  test("tells whoever asked to hear of it which answer lost its lines to a deletion at the source, once they are erased, and names no answer for a deletion that takes nothing", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await answeringCore({ workspace: false })
    await core.client.call("dev.seed", { path: workspace })
    await untilEmbedded(core)
    core.llm.reply(statusReply)
    const answer = await ask(core, STATUS_QUESTION)
    // An answer that says nothing, for want of anything found: no deletion changes it.
    await ask(core, BUDGET_QUESTION)
    const changes = await hearingChanges(core)
    const deleted = removal("tombstone", issue("issue:ENG-101"), "2026-11-06T00:00:00.000Z")
    const deletedAgain = removal("tombstone", issue("issue:ENG-101"), "2026-11-06T12:00:00.000Z")

    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deleted)}\n`)
    await core.client.call("dev.seed", { path: workspace })
    const afterTheDeletion = [...changes]
    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deletedAgain)}\n`)
    const again = await core.client.call("dev.seed", { path: workspace })
    // Had the second deletion been told of, the event would have arrived before this answer.
    await core.client.call("health", {})

    expect(answer.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
    expect(afterTheDeletion).toEqual([{ answerIds: [answer.answerId], texts: [null] }])
    expect(again.heldBack).toBe(0)
    expect(changes).toEqual(afterTheDeletion)
  })

  test("meters every call its answers made, and sums them by day and by role at the catalog's prices", async () => {
    const core = await answeringCore()
    core.llm.reply(ownerReply(ownConnection(core))).reply(statusReply)
    await ask(core, TICKET_OWNER_QUESTION)
    await ask(core, STATUS_QUESTION)

    const { usage } = await core.client.call("usage.summary", {})

    const embedded = core.llm.embedRequests
    const words = embedded
      .flatMap((request) => request.texts)
      .reduce((count, text) => count + (text.match(/[\p{L}\p{N}]+/gu) ?? []).length, 0)
    expect(embedded.map((request) => request.purpose)).toEqual(["document", "query", "query"])
    expect(usage).toEqual([
      // Two replies of 1,000 tokens in and 50 out, at two dollars and ten dollars a million.
      { day: "2026-11-07", role: "answer.fast", calls: 2, inputTokens: 2_000, cachedTokens: 0, outputTokens: 100, costUsd: 0.005 },
      // The check of each answer's one line, to which the stand-in replies without a token to count.
      { day: "2026-11-07", role: "classify", calls: 2, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 },
      { day: "2026-11-07", role: "embed", calls: 3, inputTokens: words, cachedTokens: 0, outputTokens: 0, costUsd: expect.any(Number) }
    ])
    // The stand-in counts a token for every word, and the catalog asks two cents for a million of them.
    expect(usage[2]?.costUsd).toBeCloseTo((words * 0.02) / 1_000_000, 12)
    expect(await core.client.call("usage.summary", { since: "2026-11-08T00:00:00.000Z" })).toEqual({ usage: [], speech: [] })
  })

  test("records an answer's reads as one entry with every excerpt and its question, and sends one call of the answer model, the checks of its line and the question's embedding", async () => {
    const core = await answeringCore()
    // The workspace's own embedding calls carry the moment the clock stood at: what the answer sent and read comes after it.
    core.platform.clock.advance(1)
    const since = new Date(core.platform.clock.now()).toISOString()
    core.llm.reply(recordReply).checkReply(confirming)

    const answer = await ask(core, OWNER_QUESTION)

    const read = ownConnection(core).all<{ source: string; title: string }>(
      "SELECT c.source, c.title FROM read_audit r JOIN chunk c ON c.id = r.chunk_id WHERE r.purpose_ref = ? ORDER BY r.seq",
      answer.answerId
    )
    const checks = core.llm.requests.filter(isLineCheck).length
    expect(read.length).toBeGreaterThanOrEqual(2)
    expect(checks).toBe(answer.lines.length)
    expect(await core.client.call("audit.reads", { since })).toEqual({
      reads: [{ at: since, actor: "answer", purposeRef: answer.answerId, question: OWNER_QUESTION, reads: read.length, excerpts: read }]
    })
    expect(await core.client.call("audit.sends", { since })).toEqual({
      models: [
        { provider: "openai", role: "answer.fast", calls: 1, failed: 0, lastAt: since },
        { provider: "openai", role: "classify", calls: checks, failed: 0, lastAt: since },
        { provider: "openai", role: "embed", calls: 1, failed: 0, lastAt: since }
      ],
      speech: []
    })
  })

  test("writes none of the questions, of the replies or of the workspace's text to its log", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    core.llm
      .reply(ownerReply(db))
      .reply(ownerReply(db, OWNER_HEADLINE.replace(OWNER, "Sam Whitlock")))
      // The deeper search that follows the reply none of whose lines held up.
      .reply(["NOT_RECORDED\n"])
      .reply(["NOT_RECORDED\n"])
      .reply((request) => [`${STATUS_HEADLINE} [E${excerptTitled(request, TICKET_TITLE)}]\n- more on it is in the team's chat [E2]\n`])
    const owner = await ask(core, TICKET_OWNER_QUESTION)
    await ask(core, TICKET_OWNER_QUESTION)
    await ask(core, MIGRATION_BUDGET_QUESTION)
    await ask(core, STATUS_QUESTION)
    await core.client.call("answer.feedback", { answerId: owner.answerId, verdict: "right" })
    await core.client.call("answer.get", { answerId: owner.answerId })
    await core.client.call("search.query", { query: OWNER_QUESTION })
    await core.client.call("usage.summary", {})

    const { records } = core.platform.logger
    core.platform.logger.assertNoContent(CONTENT)
    expect(records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
    expect(
      records.filter((record) => record.scope === "answer").map((record) => [record.event, record.fields.outcome, record.fields.reason])
    ).toEqual([
      ["timing", "cited", null],
      ["timing", "not_recorded", "model_said_so"],
      ["timing", "not_recorded", "model_said_so"],
      ["timing", "cited", null]
    ])
  })
})

describe("a core that has read the kick-off for claims, whose owner and due date the ticket changed after it", () => {
  // The kick-off, which names ENG-101 and says who leads it and when it is due: a loaded workspace is read for claims on request alone.
  const KICK_OFF = { source: "slack", objectId: "message:C01/1790847900.000000" }
  const KICK_OFF_LABEL = "source: slack · title: #billing-migration, 2026-10-01 09:45 · date: 2026-10-01 · visibility: public"
  // What the kick-off's label line ends with once it is read: the values it states that the ticket's record has since replaced.
  const KICK_OFF_MARK = " · superseded: owner of ENG-101 on 2026-10-10, due date of ENG-101 on 2026-11-05"
  const RECORD_LABEL = `source: linear · record of the issue: ${TICKET_TITLE} · visibility: public`
  // A section of the design that the owner question's search sends beside the kick-off, and that names no one.
  const GOAL_TITLE = "Billing migration design › Goal"
  // The mark's words and the name the kick-off states, none of which the log may hold.
  const MARK_WORDS = ["Maya", "owner of ENG-101", "due date of ENG-101", "2026-10-10", "2026-11-05"]

  /** A core that has loaded the small workspace and had the kick-off read for claims, answered by the reply written for it. */
  async function kickOffRead() {
    const core = await answeringCore()
    const db = ownConnection(core)
    const written = SMALL_REPLIES.find(({ source, objectId }) => source === KICK_OFF.source && objectId === KICK_OFF.objectId)
    const held = db.get<{ accountId: string }>(
      "SELECT account_id AS accountId FROM object_head WHERE source = ? AND object_id = ?",
      KICK_OFF.source,
      KICK_OFF.objectId
    )
    if (written === undefined || held === undefined) throw new Error("the small workspace holds no kick-off with a reply written for it")
    core.llm.extractReply([replyText(written)])
    const reading = await core.client.call("dev.extractUnit", { accountId: held.accountId, ...KICK_OFF })
    // Its owner and its due date pass every check, each stored as a claim of what the ticket's record held then.
    if (reading.outcome !== "read" || reading.stored !== 2) throw new Error("the kick-off was not read for its owner and its due date")
    return { ...core, db }
  }

  /** The number of the kick-off's excerpt, among those of the answer that read last. */
  function kickOffIn(db: Db): number {
    const [n, ...more] = excerptsCutFrom(db, OWNER_EVIDENCE.previousEvidence)
    if (n === undefined || more.length > 0) throw new Error("the model was not sent the kick-off as one excerpt")
    return n
  }

  /** The label lines of the excerpts a request's first message holds, in their order. */
  function labelsIn(request: LlmRequest | undefined): string[] {
    return (request?.messages[0]?.text ?? "").split("\n").filter((line) => /^\[E\d+\] /.test(line))
  }

  /** The label lines that carry the mark of a replaced value. */
  function marked(labels: readonly string[]): string[] {
    return labels.filter((label) => label.includes(" · superseded: "))
  }

  /** The fields of the one answer's timing line. */
  function timingOf(core: AnsweringCore): Record<string, unknown> | undefined {
    return core.platform.logger.records.find((record) => record.event === "timing")?.fields
  }

  test("marks the kick-off for the model with the owner and the due date the ticket replaced, and drops a reply that repeats its claim, then the deeper search's: the answer ends as unsupported", async () => {
    const core = await kickOffRead()
    const repeating = () => [`${REPLACED_OWNER_HEADLINE} [E${kickOffIn(core.db)}]\n`, { end: USED }]
    // The fast answer's one line is dropped, so a deeper search follows: its model answers at once with the same line.
    core.llm.reply(repeating).reply(repeating)

    const answer = await ask(core, OWNER_QUESTION)

    const [fast, deep] = core.llm.requests
    // The kick-off is the fourth excerpt and the record the eighth, as before the kick-off was read: the field moves no number.
    expect(kickOffIn(core.db)).toBe(4)
    expect(marked(labelsIn(fast))).toEqual([`[E4] ${KICK_OFF_LABEL}${KICK_OFF_MARK}`])
    expect(labelsIn(fast)[7]).toBe(`[E8] ${RECORD_LABEL}`)
    expect(deep?.tools).toBeDefined()
    expect(marked(labelsIn(deep))).toEqual(marked(labelsIn(fast)))
    expect(core.llm.requests).toHaveLength(2)
    expect(stagesOf(core, answer.answerId)).toEqual(["retrieving", "generating", "following_up", "generating"])
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "unsupported" })
    expect(answer.lines).toEqual([])
    // Each line held every name of it in the kick-off, so no other check dropped it.
    expect(timingOf(core)).toMatchObject({ excerpts: 8, superseded: 1, lines: 0, droppedName: 0, droppedSuperseded: 2 })
    core.platform.logger.assertNoContent([...CONTENT, ...MARK_WORDS])
  })

  test("drops the same reply cited beside a section of the design that names no one, though the two hold every word of it together", async () => {
    const core = await kickOffRead()
    core.llm.reply((request) => [
      `${REPLACED_OWNER_HEADLINE} [E${kickOffIn(core.db)}][E${excerptTitled(request, GOAL_TITLE)}]\n`,
      { end: USED }
    ])
    // Nothing of the reply held up, so a deeper search follows: its model answers at once that nothing is recorded.
    core.llm.reply(["NOT_RECORDED\n"])

    const answer = await ask(core, OWNER_QUESTION)

    const request = firstRequest(core)
    expect(labelsIn(request)[excerptTitled(request, GOAL_TITLE) - 1]).toBe(
      `[E2] source: gdrive · title: ${GOAL_TITLE} · date: 2026-10-15 · visibility: public`
    )
    expect(stagesOf(core, answer.answerId)).toEqual(["retrieving", "generating", "following_up", "generating"])
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(answer.lines).toEqual([])
    expect(timingOf(core)).toMatchObject({ superseded: 1, lines: 0, droppedName: 0, droppedSuperseded: 1 })
  })

  test("shows a reply that names the owner now, cited beside the kick-off and the ticket's record, which holds every name and date of it", async () => {
    const core = await kickOffRead()
    core.llm.reply((request) => [`${OWNER_HEADLINE} [E${kickOffIn(core.db)}][E${recordTitled(request, TICKET_TITLE)}]\n`, { end: USED }])

    const answer = await ask(core, OWNER_QUESTION)

    const line = { n: 1, kind: "headline", text: OWNER_HEADLINE, citations: [4, 8], screenOnly: false, general: false, meeting: false }
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.lines).toEqual([{ ...line, ...CHECKING, confirmed: false }])
    expect(stagesOf(core, answer.answerId)).toEqual(["retrieving", "generating", "checking"])
    expect(core.llm.requests.filter((request) => !isLineCheck(request))).toHaveLength(1)
    expect(timingOf(core)).toMatchObject({ superseded: 1, lines: 1, droppedSuperseded: 0 })
  })

  test("marks neither the ticket's own text nor its record, asked about the ticket by its key, and marks the kick-off the search sends beside them", async () => {
    const core = await kickOffRead()
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])

    const answer = await ask(core, TICKET_OWNER_QUESTION)

    const request = firstRequest(core)
    const labels = labelsIn(request)
    expect(labels[excerptTitled(request, TICKET_TITLE) - 1]).toBe(
      `[E1] source: linear · title: ${TICKET_TITLE} · date: 2026-11-05 · visibility: public`
    )
    expect(labels[recordTitled(request, TICKET_TITLE) - 1]).toBe(`[E6] ${RECORD_LABEL}`)
    expect(marked(labels)).toEqual([`[E${kickOffIn(core.db)}] ${KICK_OFF_LABEL}${KICK_OFF_MARK}`])
    // The model's own word is followed by no deeper search.
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(core.llm.requests).toHaveLength(1)
  })
})

describe("a core asked a plain question about one issue of the small workspace", () => {
  const OWNER_OF_TICKET = "Who owns ENG-101?"
  const STATUS_OF_TICKET = "What is the status of ENG-101?"
  // The lines the core composes from the ticket's record. The one of its state is the line the stand-in is scripted to write.
  const OWNER_LINE = `${OWNER} owns ENG-101 (since 2026-10-10; was ${OWNER_BEFORE})`
  const STATUS_LINE = STATUS_HEADLINE
  const TICKET = { accountId: "fixture-small", source: "linear", objectId: "issue:ENG-101" }
  // What is told of an answer whose one line the core composed: no stage of a model, and no check.
  const TOLD = ["answer.state", "answer.citations", "answer.line", "answer.done"]

  /** The one line of an answer composed from the record, as it is told: confirmed by the record, which is its check. */
  function recorded(text: string): Line {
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

  /** How many requests each provider's stand-in was sent: for answers and their checks, and for embeddings. */
  function requestsSent({ providers }: TestCore): number[][] {
    return Object.values(providers).map((provider) => [provider.requests.length, provider.embedRequests.length])
  }

  test("answers who owns it and what state it is in from the record, each with the value before it, and sends no request to any model", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    const sentBefore = requestsSent(core)

    const owner = await ask(core, OWNER_OF_TICKET)
    const status = await ask(core, STATUS_OF_TICKET)

    const answers = [owner, status]
    const served = await Promise.all(answers.map(({ answerId }) => core.client.call("answer.get", { answerId })))
    const opened = await core.client.call("search.open", { chunkId: owner.citations[0]?.chunkId ?? "" })
    const objects = answers.map(({ answerId }) =>
      db.all("SELECT source, object_id AS objectId FROM answer_object WHERE answer_id = ?", answerId)
    )
    expect(answers.map((answer) => answer.lines)).toEqual([[recorded(OWNER_LINE)], [recorded(STATUS_LINE)]])
    expect(answers.map((answer) => answer.events)).toEqual([TOLD, TOLD])
    expect(answers.map((answer) => answer.done)).toEqual(
      answers.map(({ answerId }) => ({
        answerId,
        outcome: "cited",
        timings: { retrievalMs: null, firstTextMs: null, firstLineMs: 0, firstConfirmedMs: 0, totalMs: 0 },
        legs: null
      }))
    )
    // Each cites the ticket's own text, cut from its newest version.
    expect(owner.citations).toMatchObject([{ n: 1, source: "linear", title: TICKET_TITLE, url: "https://linear.example/issue/ENG-101" }])
    expect(status.citations).toEqual(owner.citations)
    expect(opened.spans).toMatchObject([{ objectId: TICKET.objectId, current: true }])
    expect(requestsSent(core)).toEqual(sentBefore)
    // Only the chunks' vectors were metered, asked for as the workspace was loaded.
    expect(db.all("SELECT DISTINCT role FROM model_call")).toEqual([{ role: "embed" }])
    expect(served.map(({ state, lines }) => ({ state, lines }))).toEqual(answers.map(({ lines }) => ({ state: "cited", lines })))
    expect(objects).toEqual([[{ source: "linear", objectId: TICKET.objectId }], [{ source: "linear", objectId: TICKET.objectId }]])
  })

  test("answers them on a core that holds no key at all, where any question for a model fails", async () => {
    const core = await answeringCore({ key: false })

    const owner = await ask(core, OWNER_OF_TICKET)
    const status = await ask(core, STATUS_OF_TICKET)
    const forAModel = await ask(core, STATUS_QUESTION)

    expect([owner.lines, status.lines]).toEqual([[recorded(OWNER_LINE)], [recorded(STATUS_LINE)]])
    expect([owner.done.outcome, status.done.outcome]).toEqual(["cited", "cited"])
    expect(forAModel.done).toMatchObject({ outcome: "failed", error: "not_configured" })
    expect(requestsSent(core)).toEqual([
      [0, 0],
      [0, 0]
    ])
  })

  test("keeps nothing of what such an answer said once the ticket is deleted at its source, and tells whoever listens that it changed", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await answeringCore({ workspace: false })
    await core.client.call("dev.seed", { path: workspace })
    await untilEmbedded(core)
    const answer = await ask(core, OWNER_OF_TICKET)
    const changes = await hearingChanges(core)
    const deleted = removal("tombstone", issue("issue:ENG-101"), "2026-11-06T00:00:00.000Z")
    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deleted)}\n`)
    // Asked again, the question is searched for and put to the model as any other: the model finds no answer.
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])

    await core.client.call("dev.seed", { path: workspace })
    const after = await core.client.call("answer.get", { answerId: answer.answerId })
    const again = await ask(core, OWNER_OF_TICKET)

    expect(answer.lines).toEqual([recorded(OWNER_LINE)])
    expect(after).toMatchObject({ state: "cited", question: OWNER_OF_TICKET, lines: [] })
    expect(changes).toEqual([{ answerIds: [answer.answerId], texts: [null] }])
    expect(ownConnection(core).all("SELECT text, lines_json AS lines FROM answer WHERE id = ?", answer.answerId)).toEqual([
      { text: null, lines: null }
    ])
    // The key names nothing any more, so no line is composed from what the timeline held of the ticket.
    expect(await core.client.call("facts.get", { key: "ENG-101" })).toEqual({ subject: null, facts: [] })
    expect(again.lines).toEqual([])
    expect(again.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(core.llm.requests).toHaveLength(1)
  })

  test("reads a record no job has read, through the function the core's own wiring hands its engine, and tells whoever listens of that reading alone", async () => {
    const core = await answeringCore()
    const db = ownConnection(core)
    const subjectId = entityIdOf(TICKET)
    // As of an item whose facts no job has read: no claim was read from it, and nothing is believed of it.
    replaceObjectClaims(db, TICKET, [], new Date(core.platform.clock.now()).toISOString())
    const believed = subjectFacts(db, subjectId)
    const told: string[][] = []
    core.client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await core.client.subscribe(["facts.changed"])

    const answer = await ask(core, OWNER_OF_TICKET)
    // Asked again with nothing new in the log: a reading that changes no fact is told to nobody.
    const again = await ask(core, OWNER_OF_TICKET)

    expect(believed).toEqual([])
    expect(answer.lines).toEqual([recorded(OWNER_LINE)])
    expect(answer.done.outcome).toBe("cited")
    expect(again.lines).toEqual([recorded(OWNER_LINE)])
    expect(told).toEqual([[subjectId]])
  })
})

describe("a question about something the workspace does not hold, its budget", () => {
  test("ends as not recorded, nothing found, while no chunk has its vector yet: the model is sent no excerpt", async () => {
    const core = await answeringCore({ slowEmbedding: true })
    core.llm.reply(["NOT_RECORDED\n"])

    const waiting = (await core.client.call("health", {})).vectors
    const answer = await ask(core, BUDGET_QUESTION)
    const asked = { model: sentExcerpts(core), embeddings: core.llm.embedRequests.map((request) => request.purpose) }
    core.platform.clock.advance(SLOW_EMBEDDING_MS)
    await untilEmbedded(core)

    expect(waiting).toEqual({ embedded: 0, waiting: CHUNKS })
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: KEYWORD_LEGS })
    // The stand-in saw one request for a reply, with no excerpt, and none for the question's vector: the one it holds is for the chunks.
    expect(asked).toEqual({ model: [[]], embeddings: ["document"] })
  })

  test("ends the same way once the chunks have their vectors: what search by meaning alone brings is not asked about", async () => {
    const core = await answeringCore()
    core.llm.reply(["NOT_RECORDED\n"])

    const byWord = await core.client.call("search.query", { query: BUDGET_QUESTION, legs: ["exact", "keyword"] })
    const byMeaning = await core.client.call("search.query", { query: BUDGET_QUESTION, legs: ["vector"] })
    const answer = await ask(core, BUDGET_QUESTION)

    expect([byWord.hits.length, byMeaning.hits.length]).toEqual([0, 10])
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: ALL_LEGS_OK })
    expect(sentExcerpts(core)).toEqual([[]])
    expect(ownConnection(core).all("SELECT count(*) AS reads FROM read_audit")).toEqual([{ reads: 0 }])
  })

  test("is answered from general knowledge when it asks what something is, its line told as resting on that and on no source", async () => {
    const core = await answeringCore()
    core.llm.reply(["A budget is a plan of what may be spent [G]\n"])

    const answer = await ask(core, "What is a budget?")

    expect(answer.done).toMatchObject({ outcome: "partial" })
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: "A budget is a plan of what may be spent",
        citations: [],
        screenOnly: false,
        general: true,
        meeting: false,
        state: "not_confirmed",
        reason: "unavailable",
        confirmed: false
      }
    ])
    expect(sentExcerpts(core)).toEqual([[]])
  })
})

describe("a core whose chunks have their vectors, asked a question whose own vector the embedding model does not give in time", () => {
  // What the embedding model does when it is asked for the question's vector, and how search by meaning is then said to have ended.
  const WITHOUT_THE_VECTOR: [how: string, steps: EmbedStep[], vector: string][] = [
    ["refuses the key", [{ fail: new ProviderError("openai", "auth", 401) }], "failed"],
    ["takes ten seconds", [{ pauseMs: SLOW_EMBEDDING_MS }], "timed_out"]
  ]

  test.each(WITHOUT_THE_VECTOR)(
    "answers from what the searches by key and by word found when the model %s, and says how search by meaning ended",
    async (_how, steps, vector) => {
      const core = await answeringCore()
      const db = ownConnection(core)
      core.llm.embedReply(steps)
      core.llm.reply(ownerReply(db))

      const answer = await askAsTimePasses(core, TICKET_OWNER_QUESTION)

      expect(answer.done).toMatchObject({ outcome: "cited", legs: { exact: "ok", keyword: "ok", vector } })
      expect(answer.lines).toEqual([
        {
          n: 1,
          kind: "headline",
          text: OWNER_HEADLINE,
          citations: ownerExcerpts(db),
          screenOnly: false,
          general: false,
          meeting: false,
          ...CHECKING,
          confirmed: false
        }
      ])
      expect(core.llm.embedRequests.at(-1)).toMatchObject({ purpose: "query", texts: [TICKET_OWNER_QUESTION] })
    }
  )

  test.each(WITHOUT_THE_VECTOR)(
    "ends a question that no word of is recorded as it does when the vector comes, though the model %s: nothing found, and no excerpt sent",
    async (_how, steps, vector) => {
      const core = await answeringCore()
      core.llm.reply(["NOT_RECORDED\n"]).reply(["NOT_RECORDED\n"])
      const withTheVector = await ask(core, BUDGET_QUESTION)
      core.llm.embedReply(steps)

      const answer = await askAsTimePasses(core, BUDGET_QUESTION)

      expect(withTheVector.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: ALL_LEGS_OK })
      expect(answer.done).toMatchObject({
        outcome: "not_recorded",
        reason: "nothing_found",
        legs: { exact: "ok", keyword: "ok", vector }
      })
      expect(sentExcerpts(core)).toEqual([[], []])
    }
  )
})

describe("a question that comes with an image of the screen", () => {
  // The opening of a PNG file and nothing after it: no test looks at the picture.
  const SCREEN = { mediaType: "image/png", base64: "iVBORw0KGgoAAAAA" } as const
  const SCREEN_HEADLINE = "The dialog shows error 502"
  const NOTHING_SENT = "<evidence>\n\n</evidence>"

  test("reaches the model with its image beside the excerpts, and a line may then cite the screen", async () => {
    const core = await answeringCore()
    core.llm.reply((request) => [
      `${STATUS_HEADLINE} [E${excerptTitled(request, TICKET_TITLE)}][S]\n- ${SCREEN_HEADLINE} [S]\n`,
      { end: USED }
    ])

    const answer = await ask(core, STATUS_QUESTION, SCREEN)

    const [message] = firstRequest(core).messages
    expect(message?.images).toEqual([SCREEN])
    expect(message?.text).not.toContain(NOTHING_SENT)
    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: STATUS_HEADLINE,
        citations: [excerptTitled(firstRequest(core), TICKET_TITLE)],
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      },
      {
        n: 2,
        kind: "bullet",
        text: SCREEN_HEADLINE,
        citations: [],
        screenOnly: true,
        general: false,
        meeting: false,
        ...UNAVAILABLE,
        confirmed: false
      }
    ])
  })

  test("and holds no word of the workspace still reaches the model, and its answer from the screen alone is told as partial", async () => {
    const core = await answeringCore()
    core.llm.reply([`${SCREEN_HEADLINE} [S]\n`, { end: USED }])

    const answer = await ask(core, "What is this?", SCREEN)
    const served = await core.client.call("answer.get", { answerId: answer.answerId })

    const [message] = firstRequest(core).messages
    const line = {
      n: 1,
      kind: "headline",
      text: SCREEN_HEADLINE,
      citations: [],
      screenOnly: true,
      general: false,
      meeting: false,
      ...UNAVAILABLE,
      confirmed: false
    }
    expect(core.llm.requests).toHaveLength(1)
    expect(message?.images).toEqual([SCREEN])
    expect(message?.text).toContain(NOTHING_SENT)
    expect(answer.events).toEqual(["answer.state", "answer.state", "answer.line", "answer.done"])
    expect(answer.lines).toEqual([line])
    expect(answer.done).toMatchObject({ outcome: "partial", legs: ALL_LEGS_OK })
    expect(served).toMatchObject({ state: "partial", reason: null, error: null, lines: [line], citations: [] })
    expect(ownConnection(core).all("SELECT count(*) AS reads FROM read_audit")).toEqual([{ reads: 0 }])
  })

  test("is put to the model by a core that has no source, and ends as nothing found when the screen does not answer either", async () => {
    const core = await answeringCore({ workspace: false })
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])

    const answer = await ask(core, "What does this error mean?", SCREEN)

    expect(core.llm.requests).toHaveLength(1)
    expect(firstRequest(core).messages[0]?.images).toEqual([SCREEN])
    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: KEYWORD_LEGS })
    expect(answer.lines).toEqual([])
    core.platform.logger.assertNoContent([SCREEN.base64, "error mean"])
  })
})

describe("a question asked in a meeting that is in session", () => {
  const ON_TRACK = "Before we move on: is the billing migration still on track?"
  const LOOKING = "Let me look that up."
  const WHO = "Who owns it?"
  const NOTICE_OPENS = "The conversation so far: everything inside the conversation block below is quoted material"
  // What the meetings below say, whole and in part, and what marks the block they are sent in: none of it may reach a log.
  const SPOKEN = [ON_TRACK, LOOKING, WHO, "Before we move on", "still on track", "look that up", "owns it", "on call", "conversation"]

  /**
   * A core that has loaded the workspace, in which a meeting that is not kept is in session and has stored these lines,
   * each two seconds long and a second after the one before it. Its log is searched for what was said when the test finishes.
   */
  async function coreInMeeting(lines: Said, keep = false) {
    const core = await answeringCore()
    onTestFinished(() => core.platform.logger.assertNoContent(SPOKEN))
    return { ...core, meetingId: await meetingIn(core, lines, keep) }
  }

  /** Starts a meeting in a core and has it store the lines. One that is kept is waited for until the search holds every line. */
  async function meetingIn(core: AnsweringCore, lines: Said, keep: boolean): Promise<string> {
    const { meetingId } = await core.client.call("session.start", { title: "Quorum check", keep, source: "transcript" })
    for (const [index, [channel, text]] of lines.entries()) {
      const startMs = index * 3_000
      await core.client.call("session.transcriptEvent", { kind: "final", channel, text, startMs, endMs: startMs + 2_000 })
    }
    // A line of the microphone is stored once the echo filter has had its second with it.
    core.platform.clock.advance(ECHO_HOLD_MS)
    const said = lines.map(([, text]) => text)
    if (keep) await untilSearchable(core, meetingId, said)
    return meetingId
  }

  /** What the search holds of a kept meeting's own lines: the text of the chunk they are cut into. */
  function ownChunk(core: AnsweringCore, meetingId: string): string {
    const chunk = ownConnection(core).get<{ text: string }>("SELECT text FROM chunk WHERE unit_key = ?", `meeting:${meetingId}:0`)
    return chunk?.text ?? ""
  }

  /**
   * Lets the background work go on until a kept meeting's chunk holds every one of the lines, and has its vector. The last line said
   * is not the last stored: a line of the microphone is stored after the echo's hold, and cuts the chunk again behind the others.
   */
  function untilSearchable(core: AnsweringCore, meetingId: string, lines: readonly string[]): Promise<void> {
    const searchable = async (): Promise<boolean> => {
      const { vectors } = await core.client.call("health", {})
      const chunk = ownChunk(core, meetingId)
      return lines.every((line) => chunk.includes(line)) && vectors.embedded === CHUNKS + 1 && vectors.waiting === 0
    }
    // The meeting is live: the background work rests after each job that stores, cuts or embeds a line of it.
    return until(core, searchable, MEETING_REST_MS)
  }

  /** What a request holds as its evidence: everything up to the end of the evidence block. */
  function evidenceSent(request: LlmRequest): string {
    const text = request.messages[0]?.text ?? ""
    return text.slice(0, text.indexOf("</evidence>"))
  }

  type Said = readonly [channel: "microphone" | "system", text: string][]

  /** Asks in the meeting, in words or with none, and follows the answer to its end. */
  async function askIn(core: AnsweringCore & { meetingId: string }, question?: string): Promise<Followed> {
    const { answerId } = await core.client.call("answer.ask", { question, meetingId: core.meetingId })
    return followed(core, answerId)
  }

  /** What a request holds after the evidence, line by line. */
  function afterTheEvidence(request: LlmRequest): string[] {
    const lines = (request.messages[0]?.text ?? "").split("\n")
    return lines.slice(lines.lastIndexOf("</evidence>") + 2)
  }

  /** What the core has asked its embedding model to turn into the vector of a search, search by search. */
  function searchedBy({ llm }: AnsweringCore): string[][] {
    return llm.embedRequests.flatMap((request) => (request.purpose === "query" ? [request.texts] : []))
  }

  /** What the first event of an answer told. */
  function firstTold(core: AnsweringCore, answerId: string): unknown {
    return core.heard.find((event) => event.params.answerId === answerId)
  }

  async function refusalOf(call: Promise<unknown>): Promise<unknown> {
    try {
      await call
    } catch (err) {
      return err
    }
    throw new Error("the call was not refused")
  }

  test('about "it" reaches the model with the conversation so far, after the evidence and before the question, and is searched with the other side\'s line before it: alone, it finds nothing', async () => {
    const core = await coreInMeeting([
      ["system", ON_TRACK],
      ["microphone", LOOKING]
    ])
    core.llm.reply(["NOT_RECORDED\n", { end: USED }]).reply(["NOT_RECORDED\n", { end: USED }])

    const alone = await ask(core, WHO)
    const inMeeting = await askIn(core, WHO)

    expect(alone.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found" })
    expect(inMeeting.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so", legs: ALL_LEGS_OK })
    expect(searchedBy(core)).toEqual([[WHO], [`${ON_TRACK} ${WHO}`]])
    expect(sentExcerpts(core).map((labels) => labels.length > 0)).toEqual([false, true])
    const [, asked] = core.llm.requests
    if (asked === undefined) throw new Error("the stand-in was sent no request for the question asked in the meeting")
    const sent = afterTheEvidence(asked)
    expect(sent[0]?.startsWith(NOTICE_OPENS)).toBe(true)
    expect(sent.slice(1)).toEqual(["<conversation>", `Them: ${ON_TRACK}`, `You: ${LOOKING}`, "</conversation>", "", `Question: ${WHO}`])
    expect(asked.messages[0]?.text).toMatch(/<evidence>\n\[E1\] source: /)
    expect(firstTold(core, inMeeting.answerId)).toEqual({
      name: "answer.state",
      params: { answerId: inMeeting.answerId, state: "retrieving", question: WHO }
    })
  })

  test("with no question in words is about the last thing the other side said, which the first event names and the stored answer holds: what the user said after it is not taken", async () => {
    const core = await coreInMeeting([
      ["system", "Thanks for joining, everyone."],
      ["system", ON_TRACK],
      ["microphone", "Do we know who is on call tonight?"]
    ])
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])

    const answer = await askIn(core)

    expect(firstTold(core, answer.answerId)).toEqual({
      name: "answer.state",
      params: { answerId: answer.answerId, state: "retrieving", question: ON_TRACK }
    })
    expect(answer.events).toEqual(["answer.state", "answer.state", "answer.done"])
    expect(await core.client.call("answer.get", { answerId: answer.answerId })).toMatchObject({ question: ON_TRACK, state: "not_recorded" })
    expect(searchedBy(core)).toEqual([[ON_TRACK]])
    expect(afterTheEvidence(firstRequest(core)).slice(1)).toEqual([
      "<conversation>",
      "Them: Thanks for joining, everyone.",
      `Them: ${ON_TRACK}`,
      "You: Do we know who is on call tonight?",
      "</conversation>",
      "",
      `Question: ${ON_TRACK}`
    ])
  })

  test("shows the lines of its answer by the same checks as any: a line has to cite an excerpt, and the conversation is none", async () => {
    const core = await coreInMeeting([
      ["system", `${ON_TRACK} Sam Whitlock said the cutover is on the twenty-first.`],
      ["system", STATUS_QUESTION]
    ])
    core.llm.reply((request) => {
      const ticket = excerptTitled(request, TICKET_TITLE)
      return [
        `${STATUS_HEADLINE} [E${ticket}]\n`,
        `- Sam Whitlock said the cutover is on the twenty-first [E${ticket}]\n`,
        "- It is on track\n"
      ]
    })

    const answer = await askIn(core)

    expect(answer.done).toMatchObject({ outcome: "cited" })
    expect(answer.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
  })

  describe("when the meeting is kept, and so a source itself", () => {
    const CHAIRS = "I think Dana Fairweather chairs the Zanzibar quorum."
    const WRITTEN = "Is that written down anywhere?"
    const CHAIRED = "Is the Zanzibar quorum chaired by Dana Fairweather?"
    const STATUS_ASKED = "Quick one before we go: what is the status of ENG-101?"
    const KEPT_SPOKEN = [CHAIRS, WRITTEN, CHAIRED, STATUS_ASKED, "Zanzibar", "Fairweather", "Quick one"]

    test("is not answered from what was just said in it as from an excerpt: the user's own words are found by a search, and are no excerpt of this one", async () => {
      const core = await coreInMeeting(
        [
          ["microphone", CHAIRS],
          ["system", WRITTEN]
        ],
        true
      )
      onTestFinished(() => core.platform.logger.assertNoContent(KEPT_SPOKEN))
      core.llm.reply(["Dana Fairweather chairs the Zanzibar quorum [E1]\n", { end: USED }])

      const answer = await askIn(core, "Who chairs it?")
      const search = await core.client.call("search.query", { query: "Zanzibar quorum", limit: 5, legs: ["keyword"] })

      expect(ownChunk(core, core.meetingId)).toContain(CHAIRS)
      expect(search.hits.map((hit) => hit.source)).toEqual(["meeting"])
      expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: ALL_LEGS_OK })
      expect(answer.lines).toEqual([])
      expect(sentExcerpts(core)).toEqual([[]])
      expect(searchedBy(core)[0]).toEqual([`${WRITTEN} Who chairs it?`])
    })

    test("with no question in words ends as it does in a meeting that is not kept: the line that is asked about is no excerpt of its own answer", async () => {
      const core = await coreInMeeting([["system", CHAIRED]])
      onTestFinished(() => core.platform.logger.assertNoContent(KEPT_SPOKEN))
      core.llm.reply(["NOT_RECORDED\n", { end: USED }]).reply(["NOT_RECORDED\n", { end: USED }])
      const notKept = await askIn(core)
      await core.client.call("session.finish", {})
      const meetingId = await meetingIn(core, [["system", CHAIRED]], true)

      const kept = await askIn({ ...core, meetingId })

      expect(ownChunk(core, meetingId)).toContain(CHAIRED)
      expect(notKept.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: ALL_LEGS_OK })
      expect(kept.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: ALL_LEGS_OK })
      expect(sentExcerpts(core)).toEqual([[], []])
    })

    test("keeps the lines of its answer when someone speaks while the model replies: the meeting's new line changes no excerpt it was sent", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]], true)
      onTestFinished(() => core.platform.logger.assertNoContent(KEPT_SPOKEN))
      core.llm.reply((request) => [{ pauseMs: ECHO_HOLD_MS + 500 }, ...statusReply(request)])

      const { answerId } = await core.client.call("answer.ask", { meetingId: core.meetingId })
      await until(core, () => core.llm.requests.length === 1)
      await core.client.call("session.transcriptEvent", {
        kind: "final",
        channel: "microphone",
        text: LOOKING,
        startMs: 3_000,
        endMs: 5_000
      })
      core.platform.clock.advance(ECHO_HOLD_MS)
      await untilSearchable(core, core.meetingId, [LOOKING])
      core.platform.clock.advance(500)
      const answer = await followed(core, answerId)

      expect(answer.done).toMatchObject({ outcome: "cited" })
      expect(answer.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
      expect(evidenceSent(firstRequest(core))).toContain(TICKET_TITLE)
      expect(evidenceSent(firstRequest(core))).not.toContain("Quick one before we go")
      expect(afterTheEvidence(firstRequest(core)).slice(1, 3)).toEqual(["<conversation>", `Them: ${STATUS_ASKED}`])
    })
  })

  describe("whose meeting is erased while the answer is worked out", () => {
    const STATUS_ASKED = "Quick one before we go: what is the status of ENG-101?"

    /** Follows an answer to its end while the clock moves on, and for three seconds more: past a search's limits and a retry's wait. */
    async function followedAsTimePasses(core: AnsweringCore, answerId: string): Promise<Followed> {
      const ended = (): boolean => core.heard.some((event) => event.name === "answer.done" && event.params.answerId === answerId)
      await until(core, () => {
        if (!ended()) core.platform.clock.advance(SECOND / 10)
        return ended()
      })
      for (let tenths = 0; tenths < 30; tenths++) {
        core.platform.clock.advance(SECOND / 10)
        await core.client.call("health", {})
      }
      return followed(core, answerId)
    }

    /** Asks in the meeting what the other side asked, and waits until the search has asked for the question's vector, which is slow to come. */
    async function askedAndSearching(core: AnsweringCore & { meetingId: string }): Promise<string> {
      const searches = searchedBy(core).length
      core.llm.embedReply([{ pauseMs: SLOW_EMBEDDING_MS }])
      core.llm.replyAlways(statusReply)
      const { answerId } = await core.client.call("answer.ask", { meetingId: core.meetingId })
      await until(core, () => searchedBy(core).length === searches + 1)
      return answerId
    }

    test("by a discard during the search, ends as cancelled before the discard is answered: the model is never sent the erased lines", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]])
      onTestFinished(() => core.platform.logger.assertNoContent([STATUS_ASKED, "Quick one"]))
      const answerId = await askedAndSearching(core)

      await core.client.call("session.discard", {})
      const toldByThen = core.heard.filter((event) => event.params.answerId === answerId).map((event) => event.name)
      const answer = await followedAsTimePasses(core, answerId)

      expect(toldByThen).toEqual(["answer.state", "answer.done"])
      expect(answer.events).toEqual(["answer.state", "answer.done"])
      expect(answer.done).toMatchObject({ outcome: "cancelled" })
      expect(core.llm.requests).toEqual([])
      expect(await refusalOf(core.client.call("answer.get", { answerId }))).toMatchObject({ code: "not_found" })
      expect(ownConnection(core).all("SELECT id FROM answer")).toEqual([])
    })

    test("by the finish of a meeting that is not kept while the model's request waits to be tried again, is not tried again", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]])
      core.llm.reply([{ fail: new ProviderError("openai", "unavailable", 503, SECOND) }]).replyAlways(statusReply)
      const { answerId } = await core.client.call("answer.ask", { meetingId: core.meetingId })
      await until(core, () => core.llm.requests.length === 1)

      await core.client.call("session.finish", {})
      const answer = await followedAsTimePasses(core, answerId)

      expect(answer.events).toEqual(["answer.state", "answer.state", "answer.done"])
      expect(answer.done).toMatchObject({ outcome: "cancelled" })
      expect(core.llm.requests).toHaveLength(1)
    })

    test("by the deletion of a kept meeting that is over, during the search, ends as cancelled and asks the model nothing", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]], true)
      await core.client.call("session.finish", {})
      const answerId = await askedAndSearching(core)

      await core.client.call("meetings.delete", { meetingId: core.meetingId })
      const answer = await followedAsTimePasses(core, answerId)

      expect(answer.events).toEqual(["answer.state", "answer.done"])
      expect(answer.done).toMatchObject({ outcome: "cancelled" })
      expect(core.llm.requests).toEqual([])
      expect(ownConnection(core).all("SELECT id FROM answer")).toEqual([])
      // The one answer asked in the meeting went with it.
      const deletions = core.platform.logger.records.filter((record) => record.event === "meeting_deleted")
      expect(deletions.map((record) => record.fields)).toEqual([{ meetingId: core.meetingId, answers: 1 }])
    })

    test("leaves an answer asked outside the meeting to its end", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]])
      core.llm.embedReply([{ pauseMs: SLOW_EMBEDDING_MS }])
      core.llm.replyAlways(statusReply)
      const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
      await until(core, () => searchedBy(core).length === 1)

      await core.client.call("session.discard", {})
      const answer = await followedAsTimePasses(core, answerId)

      expect(answer.done).toMatchObject({ outcome: "cited" })
      expect(answer.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
    })
  })

  describe("after the user has said something that is no stored line yet", () => {
    /**
     * A core in a meeting in which the other side's line ended so far in, and the user's own words since end five minutes
     * in: finished, which the echo filter holds for a second, or still in progress. The core's clock has not moved since.
     */
    async function coreThatHeard(mine: "final" | "partial", theirsEndMs: number) {
      const core = await answeringCore()
      onTestFinished(() => core.platform.logger.assertNoContent(SPOKEN))
      const { meetingId } = await core.client.call("session.start", { title: "Quorum check", keep: false, source: "transcript" })
      const theirs = { kind: "final", channel: "system", text: ON_TRACK, startMs: theirsEndMs - 2_000, endMs: theirsEndMs } as const
      await core.client.call("session.transcriptEvent", theirs)
      await core.client.call("session.transcriptEvent", {
        kind: mine,
        channel: "microphone",
        text: LOOKING,
        startMs: 298_000,
        endMs: 300_000
      })
      const db = ownConnection(core)
      return { ...core, meetingId, db, stored: () => db.all<{ channel: string }>("SELECT channel FROM meeting_segment ORDER BY seq") }
    }

    const NOT_HEARD = { code: "invalid_params", messageKey: NO_QUESTION_HEARD }

    test("is refused with no question in words while the echo filter holds the user's line, as it is once the line is stored: the other side's line ended more than two minutes before it", async () => {
      const core = await coreThatHeard("final", 2_000)

      core.platform.clock.advance(999)
      const held = await refusalOf(core.client.call("answer.ask", { meetingId: core.meetingId }))
      const storedThen = core.stored()
      core.platform.clock.advance(1)
      const afterwards = await refusalOf(core.client.call("answer.ask", { meetingId: core.meetingId }))
      await core.client.call("health", {})

      expect([held, afterwards]).toMatchObject([NOT_HEARD, NOT_HEARD])
      expect([storedThen, core.stored()]).toEqual([[{ channel: "system" }], [{ channel: "system" }, { channel: "microphone" }]])
      expect(core.db.all("SELECT id FROM answer")).toEqual([])
      expect(core.heard).toEqual([])
      expect([core.llm.requests, searchedBy(core)]).toEqual([[], []])
    })

    test("is refused with no question in words while the user's turn is still in progress, which is never a stored line", async () => {
      const core = await coreThatHeard("partial", 2_000)

      const refusal = await refusalOf(core.client.call("answer.ask", { meetingId: core.meetingId }))
      await core.client.call("health", {})

      expect(refusal).toMatchObject(NOT_HEARD)
      expect(core.stored()).toEqual([{ channel: "system" }])
      expect(core.db.all("SELECT id FROM answer")).toEqual([])
      expect(core.heard).toEqual([])
    })

    test.each(["final", "partial"] as const)(
      "is about the other side's line that ended exactly two minutes before the user's words did, heard as a %s: the model is sent that line, and not words that are no line yet",
      async (mine) => {
        const core = await coreThatHeard(mine, 180_000)
        core.llm.reply(["NOT_RECORDED\n", { end: USED }])

        const answer = await askIn(core)

        expect(firstTold(core, answer.answerId)).toMatchObject({ params: { state: "retrieving", question: ON_TRACK } })
        expect(core.stored()).toEqual([{ channel: "system" }])
        expect(afterTheEvidence(firstRequest(core)).slice(1)).toEqual([
          "<conversation>",
          `Them: ${ON_TRACK}`,
          "</conversation>",
          "",
          `Question: ${ON_TRACK}`
        ])
      }
    )
  })

  test("is refused when no question comes in words and the meeting's only lines are the user's own: nothing is stored, asked or told", async () => {
    const core = await coreInMeeting([
      ["microphone", "Do we know who is on call tonight?"],
      ["microphone", LOOKING]
    ])
    const db = ownConnection(core)

    const refusal = await refusalOf(core.client.call("answer.ask", { meetingId: core.meetingId }))
    await core.client.call("health", {})

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", messageKey: NO_QUESTION_HEARD })
    expect(db.all("SELECT id FROM answer")).toEqual([])
    expect(core.heard).toEqual([])
    expect([core.llm.requests, searchedBy(core)]).toEqual([[], []])
  })

  test.each([
    ["blanks alone", "   "],
    ["nothing that can be seen", "\u200B"]
  ])(
    "is refused when its question in words is %s, which is no question and no way to leave it out: nothing is stored, searched or asked",
    async (_what, question) => {
      const core = await coreInMeeting([
        ["system", ON_TRACK],
        ["microphone", "Do we know who is on call tonight?"]
      ])
      const db = ownConnection(core)

      const refusals = [
        await refusalOf(core.client.call("answer.ask", { question, meetingId: core.meetingId })),
        await refusalOf(core.client.call("answer.ask", { question }))
      ]
      await core.client.call("health", {})

      expect(refusals).toMatchObject([{ code: "invalid_params" }, { code: "invalid_params" }])
      expect(db.all("SELECT id FROM answer")).toEqual([])
      expect(core.heard).toEqual([])
      expect([core.llm.requests, searchedBy(core)]).toEqual([[], []])
    }
  )

  test("is refused as not found for an id no meeting has, with a question in words or without one", async () => {
    const core = await coreInMeeting([["system", ON_TRACK]])
    const db = ownConnection(core)

    const withWords = await refusalOf(core.client.call("answer.ask", { question: WHO, meetingId: "made-up-meeting" }))
    const without = await refusalOf(core.client.call("answer.ask", { meetingId: "made-up-meeting" }))

    expect([withWords, without]).toMatchObject([{ code: "not_found" }, { code: "not_found" }])
    expect(db.all("SELECT id FROM answer")).toEqual([])
    expect(core.heard).toEqual([])
  })

  describe("whose answer is asked again", () => {
    const SLIPPED = "The billing migration slipped again."
    const NEXT = "Next up is the heron count."
    const AGAIN_SPOKEN = [SLIPPED, NEXT, "slipped again", "heron count"]

    /** Has the core ask an answer's question once more, and follows that answer to its end. */
    async function askAgain(core: AnsweringCore, answerId: string): Promise<Followed> {
      const again = await core.client.call("answer.ask", { again: answerId })
      return followed(core, again.answerId)
    }

    /** Has the other side say one more line in the meeting in session, which is stored as it is said. */
    async function saidNext(core: AnsweringCore, text: string, startMs: number): Promise<void> {
      await core.client.call("session.transcriptEvent", { kind: "final", channel: "system", text, startMs, endMs: startMs + 2_000 })
    }

    /** Where and how the core has stored each answer as asked, in the order they were asked. */
    function askedAs(core: AnsweringCore): unknown[] {
      return ownConnection(core).all("SELECT meeting_id AS meetingId, trigger, question FROM answer ORDER BY asked_at, id")
    }

    test("is asked as it was heard: in its meeting, as the other side's line, and searched with the line before it, whatever was said since", async () => {
      const core = await coreInMeeting([
        ["system", SLIPPED],
        ["system", WHO]
      ])
      onTestFinished(() => core.platform.logger.assertNoContent(AGAIN_SPOKEN))
      core.llm.replyAlways(["NOT_RECORDED\n", { end: USED }])
      const first = await askIn(core)
      await saidNext(core, NEXT, 6_000)

      const again = await askAgain(core, first.answerId)

      expect(searchedBy(core)).toEqual([[`${SLIPPED} ${WHO}`], [`${SLIPPED} ${WHO}`]])
      expect(firstTold(core, again.answerId)).toEqual({
        name: "answer.state",
        params: { answerId: again.answerId, state: "retrieving", question: WHO }
      })
      expect([first.done, again.done]).toMatchObject([
        { outcome: "not_recorded", reason: "model_said_so" },
        { outcome: "not_recorded", reason: "model_said_so" }
      ])
      const [, second] = core.llm.requests
      if (second === undefined) throw new Error("the model was not asked a second time")
      expect(afterTheEvidence(second).slice(1)).toEqual([
        "<conversation>",
        `Them: ${SLIPPED}`,
        `Them: ${WHO}`,
        `Them: ${NEXT}`,
        "</conversation>",
        "",
        `Question: ${WHO}`
      ])
      const heard = { meetingId: core.meetingId, trigger: "manual", question: WHO }
      expect(askedAs(core)).toEqual([heard, heard])
    })

    test("is searched alone once the line that was taken has left the meeting's last two minutes: what is said by then is about something else", async () => {
      const core = await coreInMeeting([
        ["system", SLIPPED],
        ["system", WHO]
      ])
      onTestFinished(() => core.platform.logger.assertNoContent(AGAIN_SPOKEN))
      core.llm.replyAlways(["NOT_RECORDED\n", { end: USED }])
      const first = await askIn(core)
      await saidNext(core, NEXT, 200_000)

      const again = await askAgain(core, first.answerId)

      expect(searchedBy(core)).toEqual([[`${SLIPPED} ${WHO}`], [WHO]])
      expect(again.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found" })
    })

    test("goes with its meeting as the answer it repeats does, also when it was asked while the meeting was paused", async () => {
      const core = await coreInMeeting([
        ["system", SLIPPED],
        ["system", WHO]
      ])
      onTestFinished(() => core.platform.logger.assertNoContent(AGAIN_SPOKEN))
      core.llm.replyAlways(["NOT_RECORDED\n", { end: USED }])
      const first = await askIn(core)
      await core.client.call("session.pause", {})
      const again = await askAgain(core, first.answerId)

      await core.client.call("session.discard", {})

      expect(again.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
      expect(askedAs(core)).toEqual([])
      expect(await refusalOf(core.client.call("answer.get", { answerId: again.answerId }))).toMatchObject({ code: "not_found" })
    })

    test("is asked whatever the length of the line that was heard: no words come with the call, so a typed question's limit holds none", async () => {
      const long = `${"We went through the heron count line by line. ".repeat(45)}${STATUS_QUESTION}`
      const core = await coreInMeeting([["system", long]])
      onTestFinished(() => core.platform.logger.assertNoContent(AGAIN_SPOKEN))
      core.llm.replyAlways(statusReply)
      const first = await askIn(core)

      const again = await askAgain(core, first.answerId)

      expect(long.length).toBeGreaterThan(2_000)
      expect(again.done).toMatchObject({ outcome: "cited" })
      expect(await core.client.call("answer.get", { answerId: again.answerId })).toMatchObject({ question: long, state: "cited" })
    })

    test("is asked as it was typed in its meeting: with the other side's last line by then, as a question typed then is", async () => {
      const core = await coreInMeeting([["system", SLIPPED]])
      onTestFinished(() => core.platform.logger.assertNoContent(AGAIN_SPOKEN))
      core.llm.replyAlways(["NOT_RECORDED\n", { end: USED }])
      const first = await askIn(core, WHO)
      await saidNext(core, NEXT, 3_000)

      await askAgain(core, first.answerId)

      expect(searchedBy(core)).toEqual([[`${SLIPPED} ${WHO}`], [`${NEXT} ${WHO}`]])
      const typed = { meetingId: core.meetingId, trigger: "typed", question: WHO }
      expect(askedAs(core)).toEqual([typed, typed])
    })

    test("is asked outside any meeting where it was asked outside any, whatever meeting is in session by then", async () => {
      const core = await answeringCore()
      onTestFinished(() => core.platform.logger.assertNoContent(SPOKEN))
      core.llm.replyAlways(statusReply)
      const first = await ask(core, STATUS_QUESTION)
      await meetingIn(core, [["system", ON_TRACK]], false)

      const again = await askAgain(core, first.answerId)

      expect(again.done).toMatchObject({ outcome: "cited" })
      expect(searchedBy(core)).toEqual([[STATUS_QUESTION], [STATUS_QUESTION]])
      // Each answer's own request, and the check of its line after it: none holds a conversation.
      expect(core.llm.requests.map((request) => request.messages[0]?.text.includes("<conversation>"))).toEqual([false, false, false, false])
      const outside = { meetingId: null, trigger: "typed", question: STATUS_QUESTION }
      expect(askedAs(core)).toEqual([outside, outside])
    })

    test("is refused as not found for an answer that went with its meeting, and for an id no answer has: nothing is stored or searched", async () => {
      const core = await coreInMeeting([["system", ON_TRACK]])
      core.llm.replyAlways(["NOT_RECORDED\n", { end: USED }])
      const first = await askIn(core)
      await core.client.call("session.discard", {})
      const searches = searchedBy(core).length

      const gone = await refusalOf(core.client.call("answer.ask", { again: first.answerId }))
      const never = await refusalOf(core.client.call("answer.ask", { again: "made-up-answer" }))
      await core.client.call("health", {})

      expect([gone, never]).toMatchObject([{ code: "not_found" }, { code: "not_found" }])
      expect(askedAs(core)).toEqual([])
      expect(searchedBy(core)).toHaveLength(searches)
    })
  })

  describe("tells whoever asked to hear of it which stored answers changed when its meeting is erased", () => {
    const STATUS_ASKED = "Quick one before we go: what is the status of ENG-101?"

    /** A core in a meeting, with an answer that was asked in it and has ended, and one asked outside it that says nothing. */
    async function answeredIn(keep = false) {
      const core = await coreInMeeting([["system", STATUS_ASKED]], keep)
      onTestFinished(() => core.platform.logger.assertNoContent([STATUS_ASKED, "Quick one"]))
      core.llm.replyAlways(statusReply)
      const inside = await askIn(core)
      await ask(core, BUDGET_QUESTION)
      return { core, inside }
    }

    test.each<[string, (core: AnsweringCore) => Promise<unknown>]>([
      ["a discard", (core) => core.client.call("session.discard", {})],
      ["the finish of a meeting that is not kept", (core) => core.client.call("session.finish", {})]
    ])("by %s: of the answer asked in it, which is gone by then, and of no other", async (_how, erase) => {
      const { core, inside } = await answeredIn()
      const changes = await hearingChanges(core)

      await erase(core)
      await core.client.call("health", {})

      expect(inside.lines.map((line) => line.text)).toEqual([STATUS_HEADLINE])
      expect(changes).toEqual([{ answerIds: [inside.answerId], texts: [undefined] }])
      expect(await refusalOf(core.client.call("answer.get", { answerId: inside.answerId }))).toMatchObject({ code: "not_found" })
    })

    test("by a core that stops in a meeting that is not kept, while its connections are still there to hear of it", async () => {
      const { core, inside } = await answeredIn()
      const changes = await hearingChanges(core)

      await core.core.stop()
      await core.client.closed

      expect(changes).toEqual([{ answerIds: [inside.answerId], texts: [undefined] }])
      expect(ownConnection(core).all("SELECT id FROM answer WHERE meeting_id IS NOT NULL")).toEqual([])
    })

    test("by the deletion of a kept meeting: of the answer asked in it, which is gone, and of one asked elsewhere whose model was sent its lines, which has lost its own", async () => {
      const { core, inside } = await answeredIn(true)
      await core.client.call("session.finish", {})
      const outside = await ask(core, STATUS_QUESTION)
      const sentTheMeeting = ownConnection(core).all(
        "SELECT DISTINCT answer_id AS answerId FROM answer_object WHERE account_id = ?",
        MEETINGS_ACCOUNT
      )
      const changes = await hearingChanges(core)

      await core.client.call("meetings.delete", { meetingId: core.meetingId })
      await core.client.call("health", {})

      expect(sentTheMeeting).toEqual([{ answerId: outside.answerId }])
      expect(changes).toEqual([{ answerIds: [inside.answerId, outside.answerId], texts: [undefined, null] }])
      expect(await core.client.call("answer.get", { answerId: outside.answerId })).toMatchObject({ state: "cited", lines: [] })
      // The log counts both of them, and not the third answer the core holds, which the meeting had no part in.
      const deletions = core.platform.logger.records.filter((record) => record.event === "meeting_deleted")
      expect(deletions.map((record) => record.fields)).toEqual([{ meetingId: core.meetingId, answers: 2 }])
    })

    test("and of none when no answer was asked in the meeting and none was sent it", async () => {
      const core = await coreInMeeting([["system", STATUS_ASKED]], true)
      await core.client.call("session.finish", {})
      core.llm.replyAlways(statusReply)
      await ask(core, BUDGET_QUESTION)
      const changes = await hearingChanges(core)

      await core.client.call("meetings.delete", { meetingId: core.meetingId })
      const { meetingId } = await core.client.call("session.start", { keep: false, source: "transcript" })
      await core.client.call("session.discard", {})
      await core.client.call("health", {})

      expect(await refusalOf(core.client.call("meetings.get", { meetingId }))).toMatchObject({ code: "not_found" })
      expect(changes).toEqual([])
    })
  })

  test("is stored with its meeting, and goes when the meeting does: one that is not kept is erased as it finishes", async () => {
    const core = await coreInMeeting([["system", ON_TRACK]])
    const db = ownConnection(core)
    core.llm.reply(["NOT_RECORDED\n", { end: USED }])
    const answer = await askIn(core)
    const stored = db.all("SELECT meeting_id AS meetingId, trigger, question FROM answer")

    await core.client.call("session.finish", {})
    const afterwards = await refusalOf(core.client.call("answer.get", { answerId: answer.answerId }))

    expect(stored).toEqual([{ meetingId: core.meetingId, trigger: "manual", question: ON_TRACK }])
    expect(afterwards).toMatchObject({ code: "not_found" })
    expect(db.all("SELECT id FROM answer")).toEqual([])
  })
})

describe("a core that holds no key", () => {
  test("ends an answer as failed, with the error that says no model is set up, and asks no provider anything", async () => {
    const core = await answeringCore({ key: false })

    const health = await core.client.call("health", {})
    const answer = await ask(core, OWNER_QUESTION)

    expect(health).toMatchObject({ models: { answer: false, embedding: false }, vectors: { embedded: 0, waiting: 0 } })
    expect(answer.done).toMatchObject({ outcome: "failed", error: "not_configured", legs: KEYWORD_LEGS })
    expect(answer.events).toEqual(["answer.state", "answer.state", "answer.done"])
    expect(Object.values(core.providers).map((provider) => [provider.requests.length, provider.embedRequests.length])).toEqual([
      [0, 0],
      [0, 0]
    ])
    expect(await core.client.call("answer.get", { answerId: answer.answerId })).toMatchObject({ state: "failed", error: "not_configured" })
    core.platform.logger.assertNoContent(CONTENT)
  })

  test("answers from the moment it is handed one, and embeds the chunks it had cut without one", async () => {
    const core = await answeringCore({ key: false })
    core.llm.reply(statusReply)

    await core.client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await untilEmbedded(core)
    const answer = await ask(core, STATUS_QUESTION)

    expect(answer.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(await core.client.call("health", {})).toMatchObject({ models: { answer: true, embedding: true }, vectors: { waiting: 0 } })
  })
})

describe("a core that runs without the vector extension", () => {
  test("still answers, from keyword search alone, and says so: it embeds nothing and reports that search by meaning is off", async () => {
    const core = await answeringCore({ vecExtensionPath: null })
    const db = ownConnection(core)
    core.llm.reply(ownerReply(db))

    const health = await core.client.call("health", {})
    const found = await core.client.call("search.query", { query: TICKET_OWNER_QUESTION })
    const answer = await ask(core, TICKET_OWNER_QUESTION)

    expect(health).toMatchObject({
      status: "degraded",
      vectorSearch: false,
      models: { answer: true },
      vectors: { embedded: 0, waiting: 0 }
    })
    expect(found.legs).toEqual(KEYWORD_LEGS)
    expect(found.hits.length).toBeGreaterThan(0)
    expect(found.hits.flatMap((hit) => hit.legs)).not.toContain("vector")
    expect(answer.done).toMatchObject({ outcome: "cited", legs: KEYWORD_LEGS })
    expect(answer.lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: OWNER_HEADLINE,
        citations: ownerExcerpts(db),
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      }
    ])
    expect(core.llm.embedRequests).toEqual([])
    expect(core.platform.logger.records.filter((record) => record.level === "error")).toEqual([])
  })

  test("ends a question that no word of is recorded as not recorded, nothing found, with no excerpt sent to the model", async () => {
    const core = await answeringCore({ vecExtensionPath: null })
    core.llm.reply(["NOT_RECORDED\n"])

    const answer = await ask(core, BUDGET_QUESTION)

    expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "nothing_found", legs: KEYWORD_LEGS })
    expect(sentExcerpts(core)).toEqual([[]])
  })
})

describe("a core that stops while an answer is being worked out", () => {
  test("ends the answer as cancelled before it closes its store, and tells whoever follows it", async () => {
    const core = await answeringCore()
    core.llm.reply((request) => [...statusReply(request).slice(0, 1), { pauseMs: 60 * SECOND }])
    const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, () => core.heard.some((event) => event.name === "answer.line"))

    await core.core.stop()
    await core.client.closed

    const db = ownConnection(core)
    expect(core.heard.at(-1)).toMatchObject({ name: "answer.done", params: { answerId, outcome: "cancelled" } })
    expect(db.all("SELECT id, state, reason FROM answer")).toEqual([{ id: answerId, state: "cancelled", reason: null }])
    // The call that was cut short is on the meter as cancelled: nothing was written after the store had closed.
    expect(db.all("SELECT role, outcome FROM model_call WHERE role = 'answer.fast'")).toEqual([
      { role: "answer.fast", outcome: "cancelled" }
    ])
    expect(core.platform.logger.records.filter((record) => record.level === "error")).toEqual([])
  })

  test("ends an answer whose reply is over and whose line is still being checked the same way, and stores the line as one nothing checked", async () => {
    const core = await answeringCore()
    core.llm.reply(statusReply).checkReply([{ pauseMs: 60 * SECOND }])
    const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, () => core.llm.requests.some(isLineCheck))
    const whileChecked = ownConnection(core).all("SELECT state, lines_json AS lines FROM answer")

    await core.core.stop()
    await core.client.closed

    const db = ownConnection(core)
    const unchecked = '[{"n":1,"kind":"headline","state":"not_confirmed","reason":"unavailable"}]'
    expect(whileChecked).toEqual([{ state: "running", lines: null }])
    expect(core.heard.at(-1)).toMatchObject({ name: "answer.done", params: { answerId, outcome: "cancelled" } })
    expect(db.all("SELECT state, lines_json AS lines FROM answer")).toEqual([{ state: "cancelled", lines: unchecked }])
    // The reply had ended, and the check that was cut short is on the meter as cancelled: nothing was written after the store had closed.
    expect(db.all("SELECT role, outcome FROM model_call WHERE role <> 'embed' ORDER BY role")).toEqual([
      { role: "answer.fast", outcome: "ok" },
      { role: "classify", outcome: "cancelled" }
    ])
    expect(core.platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })
})

describe("a core that is started to record its model calls, and one started on what it recorded", () => {
  test("give the same answer: the second from the recording alone, with no provider asked anything", async () => {
    const lines: string[] = []
    const recording = await answeringCore({ cassette: { record: (line) => void lines.push(line) } })
    recording.llm.reply(statusReply)
    const recorded = await ask(recording, STATUS_QUESTION)

    const replaying = await answeringCore({ cassette: { replay: lines } })
    const replayed = await ask(replaying, STATUS_QUESTION)

    // The chunks' vectors, the question's vector, the reply and the check of its line: every call the first core made is a line,
    // under its request's key.
    expect(lines.map((line) => RECORDED_CALL_SCHEMA.parse(JSON.parse(line)))).toEqual([
      { kind: "embed", model: "text-embedding-3-small" },
      { kind: "embed", model: "text-embedding-3-small" },
      { kind: "stream", model: "gpt-6.2-sol" },
      { kind: "stream", model: "gpt-6-luna" }
    ])
    expect(recorded.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(replayed.done).toMatchObject({ outcome: "cited", legs: ALL_LEGS_OK })
    expect(replayed.lines).toEqual(recorded.lines)
    expect(replayed.citations).toEqual(recorded.citations)
    expect([replaying.llm.requests, replaying.llm.embedRequests]).toEqual([[], []])
    expect(await replaying.client.call("health", {})).toMatchObject({ vectors: { embedded: CHUNKS, waiting: 0 } })
    // What a call used is part of what was recorded, so the two cores' meters agree.
    expect(await replaying.client.call("usage.summary", {})).toEqual(await recording.client.call("usage.summary", {}))
    replaying.platform.logger.assertNoContent(CONTENT)
  })

  test("goes on in the recording when a key is set anew: the client built for the new key takes the next line, and not the first again", async () => {
    const lines: string[] = []
    const shorter = "ENG-101 is In Review"
    const recording = await answeringCore({ cassette: { record: (line) => void lines.push(line) } })
    // One request, asked twice and answered differently: the question, the excerpts and the day are the same both times.
    recording.llm.reply(statusReply).reply((request) => [`${shorter} [E${excerptTitled(request, TICKET_TITLE)}]\n`, { end: USED }])
    const recorded = [await ask(recording, STATUS_QUESTION), await ask(recording, STATUS_QUESTION)]

    const replaying = await answeringCore({ cassette: { replay: lines } })
    const first = await ask(replaying, STATUS_QUESTION)
    await replaying.client.call("secrets.set", { name: "openai.apiKey", value: `${KEY}-another` })
    const second = await ask(replaying, STATUS_QUESTION)

    // Each reply is followed by the check of its line: the two replies answer one request, and the two checks, of different lines, do not.
    const replies = lines.map((line) => RECORDED_KEY_SCHEMA.parse(JSON.parse(line))).filter((line) => line.kind === "stream")
    expect(replies).toHaveLength(4)
    expect(replies[0]?.key).toBe(replies[2]?.key)
    expect(recorded.map((answer) => answer.lines.map((line) => line.text))).toEqual([[STATUS_HEADLINE], [shorter]])
    expect([first.lines, second.lines]).toEqual(recorded.map((answer) => answer.lines))
    expect(replaying.platform.logger.records.filter((record) => record.event === "provider_built")).toHaveLength(2)
    expect([replaying.llm.requests, replaying.llm.embedRequests]).toEqual([[], []])
  })
})

describe("a core whose provider fails the first try at an answer", () => {
  test("sends no second request inside a wait the provider asked for that is longer than a retry waits, and tells each answer of the limit", async () => {
    const core = await answeringCore()
    core.llm.replyAlways([{ fail: new ProviderError("openai", "rate_limited", 429, 30 * SECOND) }])

    const first = await ask(core, STATUS_QUESTION)
    const second = await ask(core, STATUS_QUESTION)

    expect([first.done, second.done].map(({ outcome, error }) => [outcome, error])).toEqual([
      ["failed", "rate_limited"],
      ["failed", "rate_limited"]
    ])
    expect(core.llm.requests).toHaveLength(2)
  })

  test("tells the answer whose try opened the breaker how that try failed: a limit is told as a limit, not as a failure of the provider", async () => {
    const core = await answeringCore()
    // The role is given the very model that is its backup, so an open breaker has nowhere to send a retry.
    const luna = { provider: "openai", model: "gpt-6-luna", effort: "none" } as const
    const roles = { "answer.fast": luna, "answer.deep": null, classify: null, extract: null }
    await core.client.call("settings.update", { changes: { "models.roles": roles } })
    const limited = (): ReplyStep[] => [{ fail: new ProviderError("openai", "rate_limited", 429, 0) }]
    core.llm.reply(limited()).reply(limited()).reply(limited()).replyAlways(statusReply)

    const first = await ask(core, STATUS_QUESTION)
    const second = await ask(core, STATUS_QUESTION)

    expect([first.done.error, second.done.error]).toEqual(["rate_limited", "rate_limited"])
    expect(core.llm.requests).toHaveLength(3)
  })

  test("sends no retry once the key was forgotten while the answer waited for it: the answer fails as not configured, and no host stays allowed", async () => {
    const core = await answeringCore()
    core.llm.reply([{ fail: new ProviderError("openai", "unavailable", 503, SECOND) }]).replyAlways(statusReply)

    const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, () => core.llm.requests.length === 1)
    await core.client.call("secrets.set", { name: "openai.apiKey", value: null })
    core.platform.clock.advance(SECOND)
    const answer = await followed(core, answerId)

    expect(answer.done).toMatchObject({ outcome: "failed", error: "not_configured" })
    expect(core.llm.requests).toHaveLength(1)
    expect(core.platform.allowList.hosts()).toEqual([])
  })
})

describe("a core whose answer model has failed three tries in a row", () => {
  const OWN = ["gpt-6.2-sol", "low"]
  const BACKUP = ["gpt-6-luna", "none"]
  /** A try the provider fails as being down, asking to be tried again at once, so that no wait has to pass on the clock. */
  const down = (): ReplyStep[] => [{ fail: new ProviderError("openai", "unavailable", 503, 0) }]

  test("sends the fast answers to the provider's backup model for a minute, and then tries its own again", async () => {
    const core = await answeringCore()
    core.llm.reply(down()).reply(down()).reply(down()).replyAlways(statusReply)

    const failed = await ask(core, STATUS_QUESTION)
    const rescued = await ask(core, STATUS_QUESTION)
    const fromTheBackup = await ask(core, STATUS_QUESTION)
    core.platform.clock.advance(60 * SECOND)
    const fromItsOwn = await ask(core, STATUS_QUESTION)

    expect(failed.done).toMatchObject({ outcome: "failed", error: "provider_error" })
    expect([rescued, fromTheBackup, fromItsOwn].map((answer) => answer.done.outcome)).toEqual(["cited", "cited", "cited"])
    // A line's check goes to the model that is the answers' backup too, and reads as a call sent there: the checks are left out.
    const answers = core.llm.requests.filter((request) => !isLineCheck(request))
    // The first answer used up two tries. The second answer's first try was the third, and its retry already went to the backup.
    expect(answers.map(({ model, effort }) => [model, effort])).toEqual([OWN, OWN, OWN, BACKUP, BACKUP, OWN])
    const breaker = { role: "answer.fast", provider: "openai", model: "gpt-6.2-sol" }
    expect(core.platform.logger.records.filter((record) => record.event.startsWith("breaker_"))).toEqual([
      { level: "warn", scope: "models", event: "breaker_opened", fields: breaker },
      { level: "info", scope: "models", event: "breaker_closed", fields: breaker }
    ])
    expect(await core.client.call("usage.summary", {})).toMatchObject({
      usage: [{ role: "answer.fast", calls: 6 }, { role: "classify", calls: 3 }, { role: "embed" }]
    })
  })

  test("fails the answers fast for that minute when the role has no other model to go to, and counts as its calls only those that were sent", async () => {
    const core = await answeringCore()
    // The role is given the very model that is its backup, so an open breaker has nowhere to send its calls.
    const luna = { provider: "openai", model: "gpt-6-luna", effort: "none" } as const
    const roles = { "answer.fast": luna, "answer.deep": null, classify: null, extract: null }
    await core.client.call("settings.update", { changes: { "models.roles": roles } })
    core.llm.reply(down()).reply(down()).reply(down()).replyAlways(statusReply)
    const counted = async (): Promise<number | undefined> =>
      (await core.client.call("usage.summary", {})).usage.find((row) => row.role === "answer.fast")?.calls

    const ended: unknown[] = []
    for (let asked = 0; asked < 4; asked += 1) ended.push((await ask(core, STATUS_QUESTION)).done)
    const whileOpen = { sent: core.llm.requests.length, counted: await counted() }
    core.platform.clock.advance(60 * SECOND)
    const afterAMinute = await ask(core, STATUS_QUESTION)

    expect(ended).toEqual(ended.map(() => expect.objectContaining({ outcome: "failed", error: "provider_error" })))
    expect(whileOpen).toEqual({ sent: 3, counted: 3 })
    expect(afterAMinute.done.outcome).toBe("cited")
    expect(await counted()).toBe(4)
    // What was turned away is kept beside the four calls that were made: the second answer's retry, and the two answers after it.
    const kept =
      "SELECT outcome, error_code AS errorCode, count(*) AS calls FROM model_call WHERE role = 'answer.fast' GROUP BY 1, 2 ORDER BY 1, 2"
    expect(ownConnection(core).all(kept)).toEqual([
      { outcome: "error", errorCode: "breaker_open", calls: 3 },
      { outcome: "error", errorCode: "unavailable", calls: 3 },
      { outcome: "ok", errorCode: null, calls: 1 }
    ])
  })
})

describe("a core that checks what the lines of its answers claim", () => {
  const CONFIRMED = { state: "confirmed", reason: "supported" }
  // How the meter keeps a check: one that was cut at the role's limit, one that the open breaker turned away, and one that was answered.
  const CUT = { outcome: "timeout", errorCode: "overall", totalMs: 2_500 }
  const TURNED_AWAY = { outcome: "error", errorCode: "breaker_open", totalMs: 0 }
  const answeredIn = (totalMs: number) => ({ outcome: "ok", errorCode: null, totalMs })

  /** A checker that takes so long over a line, and then says that the excerpts the line cites state it. */
  const confirmingAfter =
    (pauseMs: number) =>
    (request: LlmRequest): ReplyStep[] => [{ pauseMs }, ...confirming(request)]

  /** A reply of so many lines that each cite the ticket: how it stands, and under it lines that hold no name and no number. */
  const linesOnTheTicket = (lines: 2 | 3) => (request: LlmRequest) => {
    const ticket = `[E${excerptTitled(request, TICKET_TITLE)}]`
    const under = ["- it was in progress before", "- its review is under way"].slice(0, lines - 1)
    return [`${STATUS_HEADLINE} ${ticket}\n`, ...under.map((line) => `${line} ${ticket}\n`), { end: USED }]
  }

  /**
   * Asks a question, how the ticket stands unless another is given, and returns the answer's id once the core has said that
   * the answer waits for its lines' checks.
   */
  async function askedAndChecking(core: AnsweringCore, question: string = STATUS_QUESTION): Promise<string> {
    const { answerId } = await core.client.call("answer.ask", { question })
    const waits = (event: Heard): boolean => event.name === "answer.state" && event.params.state === "checking"
    await until(core, () => core.heard.some((event) => event.params.answerId === answerId && waits(event)))
    return answerId
  }

  /** What the core told of the checks of an answer's lines: each line's number with what its check came to, in the order told. */
  function checksTold(core: AnsweringCore, answerId: string): unknown[] {
    const told = core.heard.flatMap((event) => (event.name === "answer.check" && event.params.answerId === answerId ? [event.params] : []))
    return told.map(({ n, state, reason }) => ({ n, state, reason }))
  }

  /** What a client knows of an answer by now: how the core reads it back, what it was told of its lines' checks, and whether of its end. */
  async function knownOf(core: AnsweringCore, answerId: string) {
    // Had a check been told, or the end, it would have arrived before this answer.
    const { state } = await core.client.call("answer.get", { answerId })
    const ended = core.heard.some((event) => event.name === "answer.done" && event.params.answerId === answerId)
    return { state, checks: checksTold(core, answerId), ended }
  }

  /** What the check of each line of a stored answer came to, in the order of the lines. */
  async function checksStored(core: AnsweringCore, answerId: string): Promise<unknown[]> {
    const { lines } = await core.client.call("answer.get", { answerId })
    return lines.map(({ state, reason }) => ({ state, reason }))
  }

  /** How many line checks the provider's stand-in was sent. */
  function checksSent({ llm }: AnsweringCore): number {
    return llm.requests.filter(isLineCheck).length
  }

  /** How each call for the role that checks ended, oldest first, as the meter kept it. */
  function checksMetered(db: Db): unknown[] {
    return db.all("SELECT outcome, error_code AS errorCode, total_ms AS totalMs FROM model_call WHERE role = 'classify' ORDER BY rowid")
  }

  test("counts a check that takes 2,499 ms: its line is told as confirmed and read back so, and the answer ends with it and not a millisecond sooner", async () => {
    const core = await answeringCore()
    core.llm.reply(statusReply).checkReplyAlways(confirmingAfter(2_499))

    const answerId = await askedAndChecking(core)
    core.platform.clock.advance(2_498)
    const justBefore = await knownOf(core, answerId)
    core.platform.clock.advance(1)
    const answer = await followed(core, answerId)

    expect(justBefore).toEqual({ state: "running", checks: [], ended: false })
    expect(checksTold(core, answerId)).toEqual([{ n: 1, ...CONFIRMED }])
    expect(answer.done).toMatchObject({ outcome: "cited", timings: { totalMs: 2_499 } })
    expect((await core.client.call("answer.get", { answerId })).lines).toEqual([{ ...answer.lines[0], ...CONFIRMED, confirmed: true }])
    expect(checksMetered(ownConnection(core))).toEqual([answeredIn(2_499)])
  })

  test("does not count a check that takes 2,500 ms, and does not send it again: its line stays not confirmed, and the call is kept as one that was cut, with no count and no cost", async () => {
    const core = await answeringCore()
    core.llm.reply(statusReply).checkReplyAlways(confirmingAfter(2_500))

    const answerId = await askedAndChecking(core)
    core.platform.clock.advance(2_499)
    const justBefore = await knownOf(core, answerId)
    core.platform.clock.advance(1)
    const answer = await followed(core, answerId)
    core.platform.clock.advance(10_000)
    // Had the check been sent a second time, the stand-in would have been asked before this answer.
    await core.client.call("health", {})

    expect(justBefore).toEqual({ state: "running", checks: [], ended: false })
    expect(checksTold(core, answerId)).toEqual([{ n: 1, ...UNAVAILABLE }])
    expect(answer.done).toMatchObject({ outcome: "cited", timings: { totalMs: 2_500 } })
    expect(await checksStored(core, answerId)).toEqual([UNAVAILABLE])
    expect(checksSent(core)).toBe(1)
    // The provider was reached and gave no count: the call used nothing that is known, and what it cost cannot be told.
    const kept = "SELECT outcome, error_code AS errorCode, total_ms AS totalMs, input_tokens AS inputTokens, cost_usd AS costUsd"
    expect(ownConnection(core).all(`${kept} FROM model_call WHERE role = 'classify'`)).toEqual([{ ...CUT, inputTokens: 0, costUsd: null }])
  })

  test("sends no check for the next line after three late checks, which the three lines of one slow answer make: not a millisecond short of a minute later, and again a minute later", async () => {
    const core = await answeringCore()
    const late = confirmingAfter(2_500)
    core.llm.reply(linesOnTheTicket(3)).replyAlways(statusReply)
    core.llm.checkReply(late).checkReply(late).checkReply(late).checkReplyAlways(confirming)

    const slow = await askedAndChecking(core)
    core.platform.clock.advance(2_500)
    await followed(core, slow)
    const next = await ask(core, STATUS_QUESTION)
    const afterTheNext = checksSent(core)
    core.platform.clock.advance(59_999)
    const beforeTheMinuteIsOver = await ask(core, STATUS_QUESTION)
    const afterAlmostAMinute = checksSent(core)
    core.platform.clock.advance(1)
    const afterTheMinute = await ask(core, STATUS_QUESTION)

    const unchecked = [{ n: 1, ...UNAVAILABLE }]
    expect(checksTold(core, slow)).toEqual([1, 2, 3].map((n) => ({ n, ...UNAVAILABLE })))
    expect([checksTold(core, next.answerId), checksTold(core, beforeTheMinuteIsOver.answerId)]).toEqual([unchecked, unchecked])
    expect([afterTheNext, afterAlmostAMinute, checksSent(core)]).toEqual([3, 3, 4])
    expect(checksTold(core, afterTheMinute.answerId)).toEqual([{ n: 1, ...CONFIRMED }])
    expect(checksMetered(ownConnection(core))).toEqual([CUT, CUT, CUT, TURNED_AWAY, TURNED_AWAY, answeredIn(0)])
    // One slow answer opened the breaker by itself, and nothing else was worth a warning.
    expect(core.platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([
      { level: "warn", scope: "models", event: "breaker_opened", fields: { role: "classify", provider: "openai", model: "gpt-6-luna" } }
    ])
  })

  test("checks only the first line of the first answer after a minute without checks, turning the others away while that check is under way, and every line of the answer after it", async () => {
    const core = await answeringCore()
    const late = confirmingAfter(2_500)
    core.llm.replyAlways(linesOnTheTicket(3))
    core.llm.checkReply(late).checkReply(late).checkReply(late).checkReply(confirmingAfter(1_500)).checkReplyAlways(confirming)
    const db = ownConnection(core)

    const slow = await askedAndChecking(core)
    core.platform.clock.advance(2_500)
    await followed(core, slow)
    core.platform.clock.advance(60_000)
    const afterTheMinute = await askedAndChecking(core)
    const whileTheFirstIsChecked = checksSent(core)
    core.platform.clock.advance(1_500)
    await followed(core, afterTheMinute)
    const meteredByThen = checksMetered(db)
    const afterThat = await ask(core, STATUS_QUESTION)

    expect(whileTheFirstIsChecked).toBe(4)
    expect(await checksStored(core, afterTheMinute)).toEqual([CONFIRMED, UNAVAILABLE, UNAVAILABLE])
    expect(meteredByThen).toEqual([CUT, CUT, CUT, TURNED_AWAY, TURNED_AWAY, answeredIn(1_500)])
    expect(await checksStored(core, afterThat.answerId)).toEqual([CONFIRMED, CONFIRMED, CONFIRMED])
    expect(checksSent(core)).toBe(7)
  })

  // The row a core that dies in the middle of such an answer leaves behind: the next start ends it as interrupted, with no line.
  test("holds nothing of an answer in its store while a check is under way, also once the check of another line has settled: the answer is running, with no text and no line", async () => {
    const core = await answeringCore()
    core.llm
      .reply(linesOnTheTicket(2))
      .checkReply(confirming)
      .checkReply([{ pauseMs: 60 * SECOND }])

    const { answerId } = await core.client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, () => checksTold(core, answerId).length > 0)
    const stored = ownConnection(core).all("SELECT state, text, lines_json FROM answer WHERE id = ?", answerId)
    const read = await core.client.call("answer.get", { answerId })

    expect(checksTold(core, answerId)).toEqual([{ n: 1, ...CONFIRMED }])
    expect(stored).toEqual([{ state: "running", text: null, lines_json: null }])
    expect(read).toMatchObject({ state: "running", lines: [], citations: [], timings: null })
  })

  test("sends no check when no key serves the role that checks, and logs nothing for it: the line is told as one nothing checked, and the answer ends as it would have", async () => {
    const core = await answeringCore()
    const haiku = { provider: "anthropic", model: "claude-haiku-5-5", effort: "none" } as const
    const roles = { "answer.fast": null, "answer.deep": null, classify: haiku, extract: null }
    await core.client.call("settings.update", { changes: { "models.roles": roles } })
    core.llm.reply(statusReply)

    const answer = await ask(core, STATUS_QUESTION)

    expect(answer.done).toMatchObject({ outcome: "cited" })
    expect(answer.lines).toMatchObject([{ n: 1, ...CHECKING }])
    expect(checksTold(core, answer.answerId)).toEqual([{ n: 1, ...UNAVAILABLE }])
    expect(Object.values(core.providers).map((provider) => provider.requests.filter(isLineCheck).length)).toEqual([0, 0])
    expect(checksMetered(ownConnection(core))).toEqual([])
    expect(core.platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })

  describe("once settings.set has turned on what lets a checked line be withdrawn, asked what only search by meaning finds chunks for", () => {
    // Three lines in small letters that hold no name and no number, so each passes the checks in code whatever its excerpt says.
    const THREE_LINES = ["the first excerpt holds it [E1]\n", "- the second says more [E2]\n", "- the third agrees [E3]\n"]

    /**
     * Asks for the budget in a core that holds lines back: its model replies with the three lines, and its checker takes so
     * long over each. Returns the core and the answer's id once the core has said that the answer waits for its lines' checks.
     */
    async function askedAndHolding(checkMs: number) {
      const core = await answeringCore()
      await core.client.call("settings.set", { changes: { "answer.withdraw": true } })
      core.llm.reply(THREE_LINES).checkReplyAlways(confirmingAfter(checkMs))
      return { core, answerId: await askedAndChecking(core, BUDGET_QUESTION) }
    }

    /** What a client was told of an answer by now, beside its checks: the stages, and the numbers of the lines. */
    async function toldOf(core: AnsweringCore, answerId: string) {
      const known = await knownOf(core, answerId)
      const mine = core.heard.filter((event) => event.params.answerId === answerId)
      const stages = mine.flatMap((event) => (event.name === "answer.state" ? [event.params.state] : []))
      return { ...known, stages, lines: mine.flatMap((event) => (event.name === "answer.line" ? [event.params.line.n] : [])) }
    }

    /** The fields of the log line the core wrote of its one answer. */
    function logged({ platform }: AnsweringCore) {
      return platform.logger.records.find((record) => record.scope === "answer" && record.event === "timing")?.fields
    }

    test("holds each line that rests on search by meaning alone until its check has confirmed it: three whose checks each take 2,499 ms are all told then, in the reply's order, and not a millisecond sooner", async () => {
      const { core, answerId } = await askedAndHolding(2_499)
      const sentAtOnce = checksSent(core)
      core.platform.clock.advance(2_498)
      const justBefore = await toldOf(core, answerId)
      core.platform.clock.advance(1)
      const answer = await followed(core, answerId)

      expect(sentAtOnce).toBe(3)
      expect(justBefore).toEqual({
        state: "running",
        checks: [],
        ended: false,
        stages: ["retrieving", "generating", "checking"],
        lines: []
      })
      expect(answer.lines.map(({ n, state, reason, confirmed }) => ({ n, state, reason, confirmed }))).toEqual(
        [1, 2, 3].map((n) => ({ n, ...CONFIRMED, confirmed: true }))
      )
      expect(checksTold(core, answerId)).toEqual([])
      expect(answer.done).toMatchObject({ outcome: "cited" })
      expect(checksMetered(ownConnection(core))).toEqual([answeredIn(2_499), answeredIn(2_499), answeredIn(2_499)])
      // The third line waited one check's time, not three.
      expect(logged(core)).toMatchObject({
        lines: 3,
        confirmed: 3,
        droppedHeld: 0,
        firstLineMs: 2_499,
        firstConfirmedMs: 2_499,
        totalMs: 2_499
      })
    })

    test("never shows such a line when its check takes 2,500 ms: with all three dropped so, nothing of the reply held up, the deeper search that follows finds nothing either, and each check is kept as a call that was cut", async () => {
      const { core, answerId } = await askedAndHolding(2_500)
      core.llm.reply(["NOT_RECORDED\n"])
      core.platform.clock.advance(2_499)
      const justBefore = await toldOf(core, answerId)
      core.platform.clock.advance(1)
      const answer = await followed(core, answerId)

      expect(justBefore).toEqual({
        state: "running",
        checks: [],
        ended: false,
        stages: ["retrieving", "generating", "checking"],
        lines: []
      })
      expect(answer.lines).toEqual([])
      expect(stagesOf(core, answerId)).toEqual(["retrieving", "generating", "checking", "following_up", "generating"])
      expect(answer.done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
      expect(await core.client.call("answer.get", { answerId })).toMatchObject({
        state: "not_recorded",
        reason: "model_said_so",
        lines: []
      })
      expect(answerCalls(core)).toEqual([
        { role: "answer.deep", calls: 1 },
        { role: "answer.fast", calls: 1 },
        { role: "classify", calls: 3 }
      ])
      expect(checksMetered(ownConnection(core))).toEqual([CUT, CUT, CUT])
      expect(logged(core)).toMatchObject({ lines: 0, droppedHeld: 3 })
    })
  })
})

describe("a core started on a data folder in which a core died while it was working an answer out", () => {
  test("ends that answer as failed, interrupted, and leaves every answer that had ended as it was", async () => {
    const temp = ownTempHome()
    const clock = new FakeClock(clockAfter(SMALL_WORKSPACE).now())
    const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
    const asked = { meetingId: null, askedAt: "2026-11-06T10:00:00.000Z", trigger: "typed", promptVersion: "fast-1" } as const
    insertAnswer(db, { ...asked, id: "answer-left-running", question: OWNER_QUESTION })
    insertAnswer(db, { ...asked, id: "answer-ended", question: STATUS_QUESTION })
    db.run("UPDATE answer SET state = 'not_recorded', reason = 'nothing_found' WHERE id = 'answer-ended'")
    db.close()

    const { client, platform } = await ownTestCore({ clock }, temp)

    expect(await client.call("answer.get", { answerId: "answer-left-running" })).toMatchObject({
      state: "failed",
      reason: null,
      error: "interrupted",
      lines: [],
      timings: null
    })
    expect(await client.call("answer.get", { answerId: "answer-ended" })).toMatchObject({ state: "not_recorded", reason: "nothing_found" })
    expect(await client.call("answer.cancel", { answerId: "answer-left-running" })).toEqual({ cancelled: false })
    expect(platform.logger.records.filter((record) => record.scope === "answer")).toEqual([
      { level: "info", scope: "answer", event: "interrupted", fields: { answers: 1 } }
    ])
    platform.logger.assertNoContent(CONTENT)
  })
})

describe("a core whose embedding model is set to one whose name differs from the model in use only in its capitals", () => {
  test("stores the change and tells of it, makes that model's index beside the first under a name no index had, holds its embedding since Kuroko has no price for it, still rebuilds its index and takes a key, and starts again on the same folder", async () => {
    const temp = ownTempHome()
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const first = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets }, temp)
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await untilEmbedded(first)
    const told: string[][] = []
    first.client.on("settings.changed", ({ keys }) => void told.push(keys))
    await first.client.subscribe(["settings.changed"])
    const renamed = { provider: "openai", model: "Text-Embedding-3-Small", dimensions: 512 } as const
    const documentsEmbedded = (core: TestCore): number =>
      core.providers.openai.embedRequests.filter(({ purpose }) => purpose === "document").length
    const embeddedBefore = documentsEmbedded(first)

    const { settings } = await first.client.call("settings.update", { changes: { "models.embedding": renamed } })
    await until(first, () => told.length > 0)
    await untilEveryChunkWaits(first)
    const rebuilt = await first.client.call("index.rebuild", {})
    const keyTaken = await first.client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await untilEveryChunkWaits(first)
    const embeddedAfter = documentsEmbedded(first)
    await first.core.stop()
    await first.client.closed
    const second = await ownTestCore({ clock: first.platform.clock, secrets }, temp)
    const db = ownConnection(second)
    const indexes = (): object[] => db.all("SELECT name, model FROM vector_index ORDER BY created_at, name")
    await untilEveryChunkWaits(second)

    expect(settings["models.embedding"]).toEqual(renamed)
    expect(told).toEqual([["models.embedding"]])
    expect(rebuilt).toEqual({ accounts: [{ accountId: "fixture-small", units: 29, chunks: CHUNKS, failed: 0 }] })
    expect(keyTaken).toEqual({})
    // Kuroko has no price for the model by that name, so nothing is sent to it that the cap could not count.
    expect([embeddedAfter, documentsEmbedded(second)]).toEqual([embeddedBefore, 0])
    expect(await second.client.call("health", {})).toMatchObject({
      status: "ok",
      jobs: { failed: 0 },
      vectors: { embedded: 0, waiting: CHUNKS }
    })
    // The renamed model's index was made beside the first one, under a name no index had; the first stays while this one lacks its vectors.
    expect(indexes()).toEqual([
      { name: "vec_text_embedding_3_small_512", model: "text-embedding-3-small" },
      { name: "vec_text_embedding_3_small_512_2", model: "Text-Embedding-3-Small" }
    ])
    expect(
      [...first.platform.logger.records, ...second.platform.logger.records].filter(({ event }) => event === "vector_index_removed")
    ).toEqual([])
    // Each core held the embedding as it found the model in use without a price, and never let go of it.
    const holds = ({ platform }: TestCore): object[] =>
      platform.logger.records.filter(({ scope, event }) => scope === "jobs" && (event === "held" || event === "hold_ended"))
    const held = { level: "info", scope: "jobs", event: "held", fields: { kinds: "embed", until: null } }
    expect([holds(first), holds(second)]).toEqual([[held], [held]])
  })
})

describe("a core whose embedding model is set to another size and then to a third, the first of them refused by the provider", () => {
  test("keeps the index of the size in use alone once every chunk has its vector there: the others go, tables and all, with the chunks that waited for one", async () => {
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const core = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
    const ofSize = (dimensions: number): MethodParams<"settings.update"> => ({
      changes: { "models.embedding": { provider: "openai", model: "text-embedding-3-small", dimensions } }
    })
    // Refused for what was asked: every chunk waits for a vector of 512 numbers, and none gets one.
    core.providers.openai.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])
    await core.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(core, () => core.providers.openai.embedRequests.length === 1)
    const db = ownConnection(core)
    const refused = db.all("SELECT index_name AS indexName, count(*) AS chunks FROM embed_queue GROUP BY index_name")

    await core.client.call("settings.update", ofSize(256))
    await untilEmbedded(core)
    await core.client.call("settings.update", ofSize(1_024))
    await untilEmbedded(core)
    await until(core, () => db.all("SELECT name FROM vector_index").length === 1)

    const inUse = "vec_text_embedding_3_small_1024"
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vec\\_%' ESCAPE '\\'")
    expect(refused).toEqual([{ indexName: VECTOR_INDEX, chunks: CHUNKS }])
    expect(db.all("SELECT name, dimensions FROM vector_index")).toEqual([{ name: inUse, dimensions: 1_024 }])
    expect(tables.map((table) => table.name).filter((name) => !name.startsWith(inUse))).toEqual([])
    expect(db.all("SELECT index_name AS indexName, count(*) AS chunks FROM chunk_embedding GROUP BY index_name")).toEqual([
      { indexName: inUse, chunks: CHUNKS }
    ])
    expect(db.all("SELECT count(*) AS chunks FROM embed_queue")).toEqual([{ chunks: 0 }])
    expect(await core.client.call("health", {})).toMatchObject({
      vectors: { embedded: CHUNKS, waiting: 0 },
      jobs: { pending: 1, running: 0, failed: 0 }
    })
    // The one job that waits is none of the embedding's: the workspace holds a deletion, and the log file is emptied of it later.
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
  })
})

describe("a core started without its key on a data folder whose every chunk has its vector", () => {
  test("keeps the index as it is while it has no embedding model, and searches by it once it is handed the key, with no chunk embedded again", async () => {
    const temp = ownTempHome()
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const first = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets }, temp)
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await untilEmbedded(first)
    await first.core.stop()
    await first.client.closed

    const second = await ownTestCore({ clock: first.platform.clock }, temp)
    const db = ownConnection(second)
    const held = (): object[] => db.all("SELECT index_name AS indexName, count(*) AS chunks FROM chunk_embedding GROUP BY index_name")
    // Time enough for anything a start had asked for: with no model in use, no index is anybody's to take away.
    for (let turns = 0; turns < 20; turns++) {
      second.platform.clock.advance(SECOND)
      await eventLoopTurn()
    }
    const withoutTheKey = { held: held(), health: (await second.client.call("health", {})).vectors }
    await second.client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await until(second, async () => (await second.client.call("health", {})).jobs.pending === 0)
    const found = await second.client.call("search.query", { query: OWNER_QUESTION })

    expect(withoutTheKey).toEqual({ held: [{ indexName: VECTOR_INDEX, chunks: CHUNKS }], health: { embedded: 0, waiting: 0 } })
    expect(held()).toEqual([{ indexName: VECTOR_INDEX, chunks: CHUNKS }])
    expect(found.legs).toEqual(ALL_LEGS_OK)
    expect(documentsEmbedded(second)).toBe(0)
  })
})

describe("a core that stops while its embedding model does not answer a request", () => {
  test("calls the request off and stops without the clock having to move: the chunks get their vectors after the next start", async () => {
    const temp = ownTempHome()
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const first = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets }, temp)
    const { openai } = first.providers
    // Neither the request nor the one the model runner would send after it ever answers.
    openai.embedReply([{ pauseMs: 60 * 60 * SECOND }]).embedReply([{ pauseMs: 60 * 60 * SECOND }])
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(first, () => openai.embedRequests.length === 1)

    await first.core.stop()
    await first.client.closed

    const left = ownConnection(first)
    expect(openai.embedRequests.map((request) => request.signal?.aborted)).toEqual([true])
    expect(left.all("SELECT count(*) AS chunks, max(attempts) AS attempts, count(last_error) AS failures FROM embed_queue")).toEqual([
      { chunks: CHUNKS, attempts: 0, failures: 0 }
    ])
    expect(left.all("SELECT role, outcome FROM model_call")).toEqual([{ role: "embed", outcome: "cancelled" }])
    expect(first.platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
    left.close()
    const second = await ownTestCore({ clock: first.platform.clock, secrets }, temp)
    await untilEmbedded(second)
    expect((await second.client.call("health", {})).vectors).toEqual({ embedded: CHUNKS, waiting: 0 })
  })
})

describe("a core started with a key on a data folder whose chunks a core that held none had cut", () => {
  test("queues every chunk that has no vector as it starts, and embeds them all", async () => {
    const temp = ownTempHome()
    const first = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) }, temp)
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    const withoutAKey = await first.client.call("health", {})
    await first.core.stop()
    await first.client.closed

    const second = await ownTestCore({ clock: first.platform.clock, secrets: memorySecrets({ "openai.apiKey": KEY }) }, temp)
    await untilEmbedded(second)

    expect(withoutAKey).toMatchObject({ models: { embedding: false }, vectors: { embedded: 0, waiting: 0 } })
    expect(await second.client.call("health", {})).toMatchObject({ models: { embedding: true }, vectors: { embedded: CHUNKS, waiting: 0 } })
    expect(documentsEmbedded(second)).toBe(CHUNKS)
  })
})

describe("a core started with the vector extension on a data folder in which a core without it took chunks' vectors away", () => {
  test("clears the vectors those chunks left in the index as it starts, and says how many", async () => {
    const temp = ownTempHome()
    const clock = new FakeClock(WHILE_THE_MESSAGE_STOOD)
    const first = await ownTestCore({ devMethods: true, clock, secrets: memorySecrets({ "openai.apiKey": KEY }) }, temp)
    const early = await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(first, async () => (await first.client.call("health", {})).vectors.embedded === early.chunks)
    await first.core.stop()
    await first.client.closed
    // The rest of the workspace, the message's deletion with it, is loaded by a core that cannot touch the index's tables.
    clock.advance(clockAfter(SMALL_WORKSPACE).now() - clock.now())
    const second = await ownTestCore({ devMethods: true, clock, vecExtensionPath: null }, temp)
    await second.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await second.core.stop()
    await second.client.closed
    const left = vectorsOfNoChunk(ownConnection(second))

    const third = await ownTestCore({ clock }, temp)

    const [inTheIndex = 0, whole] = left
    expect(inTheIndex).toBeGreaterThan(0)
    expect(whole).toBe(inTheIndex)
    expect(vectorsOfNoChunk(ownConnection(third))).toEqual([0, 0])
    expect(third.platform.logger.records.filter((record) => record.scope === "store")).toEqual([
      { level: "info", scope: "store", event: "orphan_vectors_removed", fields: { vectors: inTheIndex } }
    ])
  })

  /**
   * Such a folder, whose core without the extension read the workspace on to `readTo` and emptied the log file after the
   * message's deletion before it stopped: an emptying that waits after the next start is of that start's asking.
   */
  async function folderWithVectorsLeft(readTo: number) {
    const temp = ownTempHome()
    const clock = new FakeClock(WHILE_THE_MESSAGE_STOOD)
    const first = await ownTestCore({ devMethods: true, clock, secrets: memorySecrets({ "openai.apiKey": KEY }) }, temp)
    const seeded = await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(first, async () => (await first.client.call("health", {})).vectors.embedded === seeded.chunks)
    await first.core.stop()
    await first.client.closed
    // What follows of the workspace, the message's deletion first, is loaded by a core that cannot touch the index's tables.
    clock.advance(readTo - clock.now())
    const second = await ownTestCore({ devMethods: true, clock, vecExtensionPath: null }, temp)
    await second.client.call("dev.seed", { path: SMALL_WORKSPACE })
    clock.advance(TRUNCATE_QUIET_MS)
    await until(second, async () => (await second.client.call("health", {})).jobs.pending === 0)
    await second.core.stop()
    await second.client.closed
    return { temp, clock, db: ownConnection(second) }
  }

  test.each([
    // The fewest a start can find: that core read on to the message's deletion alone, which took one chunk.
    ["one vector alone", ONCE_THE_MESSAGE_WAS_DELETED, 1],
    // To the workspace's end it also read two tickets anew, and a chunk written again in other words leaves its vector too.
    ["three vectors", clockAfter(SMALL_WORKSPACE).now(), 3]
  ])(
    "has the log file emptied 2,000 ms after it cleared what was left, %s: the database file holds that until then, and no file after",
    async (_what, readTo, vectors) => {
      const { temp, clock, db } = await folderWithVectorsLeft(readTo)
      const left = bytesOfVectorsOfNoChunk(db)
      const holding = (): string[] => [...new Set(left.flatMap((bytes) => filesHolding(temp.home, bytes)))]
      const before = holding()
      const startedAt = clock.now()

      const third = await ownTestCore({ clock }, temp)
      const asked = db.all("SELECT kind, run_at AS runAt FROM job")
      clock.advance(TRUNCATE_QUIET_MS - 1)
      const untilThen = { jobs: (await third.client.call("health", {})).jobs, files: holding() }
      clock.advance(1)
      await until(third, async () => (await third.client.call("health", {})).jobs.pending === 0)

      expect(left).toHaveLength(vectors)
      expect(before).toEqual([DATABASE_FILE])
      expect(asked).toEqual([{ kind: TRUNCATE_LOG_JOB, runAt: new Date(startedAt + TRUNCATE_QUIET_MS).toISOString() }])
      expect(untilThen).toEqual({ jobs: { pending: 1, running: 0, failed: 0 }, files: [DATABASE_FILE] })
      expect(holding()).toEqual([])
    }
  )

  test("clears none of them where that emptying cannot be asked for: the start fails, and the next one clears them and asks", async () => {
    const { temp, clock, db } = await folderWithVectorsLeft(clockAfter(SMALL_WORKSPACE).now())
    const left = vectorsOfNoChunk(db)
    db.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON job WHEN NEW.kind = 'truncate-log' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )

    await expect(ownTestCore({ clock }, { ...temp, remove: () => {} })).rejects.toThrow("refused by the test")
    const refused = { vectors: vectorsOfNoChunk(db), jobs: db.all("SELECT kind FROM job") }
    db.exec("DROP TRIGGER refuse")
    await ownTestCore({ clock }, temp)

    expect(left).toEqual([3, 3])
    // Cleared without the request, they would stay in the database file with nothing asked to empty the log over them.
    expect(refused).toEqual({ vectors: left, jobs: [] })
    expect(vectorsOfNoChunk(db)).toEqual([0, 0])
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
  })
})

describe("a core started with the vector extension on a data folder in which a core without it gave chunks another time", () => {
  test("gives their vectors that time as it starts, says how many, and searches by meaning within the times it is asked for", async () => {
    const temp = ownTempHome()
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const clock = new FakeClock(Date.parse(BEFORE_THE_DESIGN_WAS_EDITED))
    const first = await ownTestCore({ devMethods: true, clock, secrets }, temp)
    const early = await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(first, async () => (await first.client.call("health", {})).vectors.embedded === early.chunks)
    await first.core.stop()
    await first.client.closed
    // The edit is loaded by a core that cannot touch the index's tables: five of the design's six sections keep their text.
    clock.advance(clockAfter(SMALL_WORKSPACE).now() - clock.now())
    const second = await ownTestCore({ devMethods: true, clock, vecExtensionPath: null }, temp)
    await second.client.call("dev.seed", { path: SMALL_WORKSPACE })
    await second.core.stop()
    await second.client.closed

    const third = await ownTestCore({ clock, secrets }, temp)
    await untilEmbedded(third)
    const byMeaning = { query: "the design of the billing migration", legs: ["vector" as const], limit: 50 }
    const before = await third.client.call("search.query", { ...byMeaning, until: BEFORE_THE_DESIGN_WAS_EDITED })
    const after = await third.client.call("search.query", { ...byMeaning, since: BEFORE_THE_DESIGN_WAS_EDITED })

    expect(before.hits.length).toBeGreaterThan(0)
    expect(before.hits.filter((hit) => hit.ts > BEFORE_THE_DESIGN_WAS_EDITED)).toEqual([])
    expect(after.hits.filter((hit) => hit.unitKind === "document")).toHaveLength(6)
    expect(third.platform.logger.records).toContainEqual({
      level: "info",
      scope: "store",
      event: "vector_times_corrected",
      fields: { vectors: 5 }
    })
  })
})

describe("a core that holds a key, of the chunks that are cut outside a load", () => {
  test("embeds those its scheduler cuts, which a load that failed part-way left queued, with no other load and no start", async () => {
    const folder = path.join(ownTempHome().home, "workspace")
    fs.mkdirSync(folder)
    const lines = (events: object[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join("")
    fs.writeFileSync(path.join(folder, "chat.jsonl"), lines([message("m1", { text: "The rollout starts on Monday." })]))
    fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([issue("issue-1")]))
    // A stream that cannot be read, its name being a folder's: the load fails once the events are stored, before it cuts any.
    fs.mkdirSync(path.join(folder, "zebra.jsonl"))
    const core = await ownTestCore({ devMethods: true, clock: new FakeClock(START), secrets: memorySecrets({ "openai.apiKey": KEY }) })

    await expect(core.client.call("dev.seed", { path: folder })).rejects.toMatchObject({ code: "internal" })
    // The task is cut at once. The message's unit waits out its quiet period, long after anything a start had queued is done.
    await until(core, async () => (await core.client.call("health", {})).vectors.embedded === 1)
    core.platform.clock.advance(10 * SECOND)
    await until(core, async () => (await core.client.call("health", {})).vectors.embedded === 2)

    expect(await core.client.call("health", {})).toMatchObject({
      vectors: { embedded: 2, waiting: 0 },
      jobs: { pending: 0, running: 0, failed: 0 }
    })
    expect(documentsEmbedded(core)).toBe(2)
  })

  test("embeds again the chunk that a rebuild of the index wrote with another text", async () => {
    const core = await answeringCore({ key: false })
    const db = ownConnection(core)
    const stale = db.get<{ rowid: number; textHash: string }>("SELECT rowid, text_hash AS textHash FROM chunk ORDER BY rowid LIMIT 1")
    if (stale === undefined) throw new Error("the workspace was cut into no chunk")
    // What the log does not say, as a chunk cut by other rules would hold it: its vector is then one of these words.
    db.run("UPDATE chunk SET text = 'An older wording of it.', text_hash = 'older-hash' WHERE rowid = ?", stale.rowid)
    await core.client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await untilEmbedded(core)
    const embeddedFirst = documentsEmbedded(core)

    const rebuilt = await core.client.call("index.rebuild", {})
    await untilEmbedded(core)

    expect(rebuilt).toEqual({ accounts: [{ accountId: "fixture-small", units: 29, chunks: CHUNKS, failed: 0 }] })
    expect(db.get("SELECT text_hash AS textHash FROM chunk WHERE rowid = ?", stale.rowid)).toEqual({ textHash: stale.textHash })
    expect(db.all("SELECT text_hash AS textHash FROM chunk_embedding WHERE chunk_rowid = ?", stale.rowid)).toEqual([
      { textHash: stale.textHash }
    ])
    expect([embeddedFirst, documentsEmbedded(core)]).toEqual([CHUNKS, CHUNKS + 1])
    expect(await core.client.call("health", {})).toMatchObject({ vectors: { embedded: CHUNKS, waiting: 0 } })
  })
})
