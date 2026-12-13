import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { derivationHandlers } from "../../src/ingest/derive"
import { drain } from "../../src/ingest/jobs"
import {
  FIRST_OUTPUT_TOKENS,
  LONG_OUTPUT_TOKENS,
  NOTE_BATCH_SIZE,
  NOTE_INSTRUCTIONS,
  NOTE_JOB,
  NOTE_SCHEMA,
  NOTE_VERSION,
  noteHandlers,
  noteRequest,
  notesMayWait,
  notesOf,
  queueReadingsOwed,
  readingDue,
  readNoteReply,
  STRETCH_QUIET_MS,
  type NoteSeams
} from "../../src/ingest/notes"
import { ProviderError } from "../../src/models/types"
import { seededRandom } from "../../src/platform/random"
import { insertManagedAccount, setAccountStatus } from "../../src/store/accounts"
import { writeChunk, type ChunkRow } from "../../src/store/chunks"
import type { Db } from "../../src/store/database"
import { openJob } from "../../src/store/jobs"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import { countReadings, queueUnitReadings, readReading, writeReading } from "../../src/store/notes"
import type { ScriptedReply } from "../../src/testing/index"
import { chunkOf, rowidOf } from "../index/support"
import { calls, openModelBench, START as MODEL_START, type ModelBenchOptions } from "../models/support"
import { ACCOUNT, append, at, connect, line, message, openBench, START, TurnCountingClock, type Bench } from "./support"

// An account the core runs itself, whose chunks are read.
const RUN = "acct-run"
const MODEL = "made-up-quoll-mini"
const KEYS = chunkOf("keys are rotated every quarter", { accountId: RUN, unitKind: "thread" })
const LUNCH = chunkOf("lunch is pizza on friday", { accountId: RUN, unitKind: "thread" })
const STATEMENTS = [
  { says: "Signing keys are rotated every quarter.", answers: "How often are signing keys rotated?" },
  { says: "Ines rotates the signing keys.", answers: "Who rotates the signing keys?" }
]
const SETTLES = JSON.stringify({ statements: STATEMENTS })
const NOTHING = JSON.stringify({ statements: [] })

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** A model bench with an account the core runs, and the seams of the reading over it; its model is `model` unless null is given. */
function openReadingBench(options: ModelBenchOptions & { model?: string | null } = {}) {
  const bench = openModelBench(options)
  insertManagedAccount(bench.db, { id: RUN, source: "fixture", label: "A made-up team", config: {}, status: "connected", createdAt: at(0) })
  const model = options.model === undefined ? MODEL : options.model
  const seams: NoteSeams = {
    db: bench.db,
    clock: bench.clock,
    random: seededRandom(1),
    logger: bench.logger,
    models: bench.runner,
    readingModel: () => model
  }
  return { ...bench, seams }
}

/** Stores chunks and queues each to be read, as their cut would. */
function waiting(seams: Pick<NoteSeams, "db" | "clock">, chunks: ChunkRow[]): void {
  for (const chunk of chunks) {
    writeChunk(seams.db, chunk)
    queueUnitReadings(seams.db, chunk, readingDue(seams.clock), { loadedWorkspaces: false })
  }
}

/** One run of the reading's job. */
async function readOnce(seams: NoteSeams): Promise<void> {
  const handler = noteHandlers(seams)[NOTE_JOB]
  if (handler === undefined) throw new Error("no handler reads chunks")
  await handler({}, undefined)
}

/** Replies to each reading by the chunk's first word: the reply named for it, or one that settles nothing. */
function byFirstWord(replies: Record<string, string>): ScriptedReply {
  return (request) => [replies[request.messages[0]?.text.split("\n")[0] ?? ""] ?? NOTHING]
}

/** The ids of the chunks in the queue, the longest due first. */
function queue(db: Db): string[] {
  return db
    .all<{ id: string }>("SELECT c.id FROM note_queue q JOIN chunk c ON c.rowid = q.chunk_rowid ORDER BY q.due_at, q.chunk_rowid")
    .map((chunk) => chunk.id)
}

describe("the request a chunk is read with", () => {
  test("is the instructions, then the chunk's title and text, under the strict schema, with room for 600 tokens, unasked", () => {
    const request = noteRequest({ title: "#launch", text: "Maya: the rollout starts on Monday." }, FIRST_OUTPUT_TOKENS)

    expect(request).toEqual({
      system: NOTE_INSTRUCTIONS,
      messages: [{ role: "user", text: "#launch\nMaya: the rollout starts on Monday." }],
      maxOutputTokens: 600,
      jsonSchema: NOTE_SCHEMA,
      budget: "unprompted",
      signal: undefined
    })
    expect(NOTE_SCHEMA.name).toBe("indexed_excerpt")
    expect(NOTE_VERSION).toBe("find-1")
  })

  test("asked again with room for 4,000 tokens, is given the time a long reply takes", () => {
    const request = noteRequest({ title: "#launch", text: "Maya: the rollout starts on Monday." }, LONG_OUTPUT_TOKENS)

    expect(LONG_OUTPUT_TOKENS).toBe(4_000)
    expect(request).toMatchObject({ maxOutputTokens: 4_000, longReply: true })
    expect(noteRequest({ title: "", text: "" }, FIRST_OUTPUT_TOKENS)).not.toHaveProperty("longReply")
  })
})

describe("readNoteReply", () => {
  test("gives the statements of a reply in their order", () => {
    expect(readNoteReply(SETTLES)).toEqual(STATEMENTS)
    expect(readNoteReply(NOTHING)).toEqual([])
  })

  test.each([
    ["no JSON", "The keys rotate every quarter."],
    ["JSON cut off", '{"statements": [{"says": "Signing keys'],
    ["no list of statements", '{"claims": []}'],
    ["a statement with no sentence", '{"statements": [{"answers": "How often?"}]}'],
    ["a sentence that is no text", '{"statements": [{"says": 90, "answers": "How often?"}]}']
  ])("gives nothing for a reply of %s", (_case, text) => {
    expect(readNoteReply(text)).toBeUndefined()
  })
})

describe("notesOf", () => {
  test("gives each statement's sentence and question as notes of its place, each with the hash of its text", () => {
    expect(notesOf(STATEMENTS)).toEqual([
      { place: 0, side: "says", text: STATEMENTS[0]?.says, textHash: sha256(STATEMENTS[0]?.says ?? "") },
      { place: 0, side: "answers", text: STATEMENTS[0]?.answers, textHash: sha256(STATEMENTS[0]?.answers ?? "") },
      { place: 1, side: "says", text: STATEMENTS[1]?.says, textHash: sha256(STATEMENTS[1]?.says ?? "") },
      { place: 1, side: "answers", text: STATEMENTS[1]?.answers, textHash: sha256(STATEMENTS[1]?.answers ?? "") }
    ])
  })

  test("leaves out a statement whose sentence is blank, and a question that is blank", () => {
    const notes = notesOf([
      { says: " \n", answers: "Who owns the rollout?" },
      { says: "Maya owns the rollout.", answers: "  " }
    ])

    expect(notes.map(({ place, side, text }) => ({ place, side, text }))).toEqual([
      { place: 1, side: "says", text: "Maya owns the rollout." }
    ])
  })
})

describe("the reading of the chunks that wait", () => {
  test("puts each chunk to the model of the extract role, unasked and named, and stores what it settles, its notes in order", async () => {
    const { seams, openai, db, logger } = openReadingBench()
    waiting(seams, [KEYS, LUNCH])
    openai.noteReplyAlways(byFirstWord({ keys: SETTLES }))

    await readOnce(seams)

    expect(
      openai.noteRequests.map(({ model, effort, system, messages, maxOutputTokens, jsonSchema }) => ({
        model,
        effort,
        system,
        messages,
        maxOutputTokens,
        jsonSchema
      }))
    ).toEqual(
      [KEYS, LUNCH].map((chunk) => ({
        model: MODEL,
        effort: "none",
        system: NOTE_INSTRUCTIONS,
        messages: [{ role: "user", text: `${chunk.title}\n${chunk.text}` }],
        maxOutputTokens: 600,
        jsonSchema: NOTE_SCHEMA
      }))
    )
    expect(calls(db).map(({ role, purposeRef, budget }) => ({ role, purposeRef, budget }))).toEqual([
      { role: "extract", purposeRef: "keys", budget: "unprompted" },
      { role: "extract", purposeRef: "lunch", budget: "unprompted" }
    ])
    expect(readReading(db, "keys")).toEqual({
      textHash: KEYS.textHash,
      version: "find-1",
      model: MODEL,
      outcome: "read",
      settles: true,
      readAt: new Date(MODEL_START).toISOString(),
      notes: STATEMENTS.flatMap(({ says, answers }, place) => [
        { place, side: "says", text: says },
        { place, side: "answers", text: answers }
      ])
    })
    expect(readReading(db, "lunch")).toMatchObject({ outcome: "read", settles: false, notes: [] })
    expect(countReadings(db)).toEqual({ read: 2, waiting: 0 })
    expect(logger.records.filter((record) => record.event === "notes_read").map((record) => record.fields)).toEqual([
      { chunks: 2, read: 2, unanswered: 0, notes: 4, stale: 0, failed: 0, unconfigured: 0, model: MODEL, durationMs: 0 }
    ])
    logger.assertNoContent([KEYS.text, LUNCH.text, ...STATEMENTS.flatMap(({ says, answers }) => [says, answers])])
  })

  test("asks once more with room for 4,000 tokens when the reply was cut off at its room, and stores what that one settles", async () => {
    const { seams, openai, db } = openReadingBench()
    waiting(seams, [KEYS])
    openai.noteReply(['{"statements": [{"says": "Signing keys are rotated', { end: { stop: "length" } }]).noteReply([SETTLES])

    await readOnce(seams)

    expect(openai.noteRequests.map((request) => request.maxOutputTokens)).toEqual([600, 4_000])
    expect(readReading(db, "keys")).toMatchObject({ outcome: "read", settles: true })
    expect(readReading(db, "keys")?.notes).toHaveLength(4)
  })

  test("asks once more when the reply cannot be read, and leaves the chunk unanswered when the second cannot either, never to ask again", async () => {
    const { seams, openai, db } = openReadingBench()
    waiting(seams, [KEYS])
    openai.noteReply(["Keys rotate every quarter."]).noteReply(['{"statements": "none"}'])

    await readOnce(seams)
    await readOnce(seams)

    expect(openai.noteRequests.map((request) => request.maxOutputTokens)).toEqual([600, 4_000])
    expect(readReading(db, "keys")).toMatchObject({ outcome: "unanswered", settles: false, notes: [] })
    expect(countReadings(db)).toEqual({ read: 1, waiting: 0 })
  })

  test("leaves a chunk unanswered that the provider refuses or will not take, and asks of it no more", async () => {
    const { seams, openai, db, logger } = openReadingBench()
    waiting(seams, [KEYS, LUNCH])
    openai.noteReplyAlways((request) => [
      { fail: new ProviderError("openai", request.messages[0]?.text.startsWith("keys") === true ? "refused" : "bad_request", 400) }
    ])

    await readOnce(seams)
    await readOnce(seams)

    expect(openai.noteRequests).toHaveLength(2)
    expect([readReading(db, "keys")?.outcome, readReading(db, "lunch")?.outcome]).toEqual(["unanswered", "unanswered"])
    expect(logger.records.find((record) => record.event === "notes_read")?.fields).toMatchObject({ read: 0, unanswered: 2 })
  })

  test("fails the run on any other failure once the other chunks are stored, and keeps that chunk queued for the run's next try", async () => {
    const { seams, openai, db } = openReadingBench()
    waiting(seams, [KEYS, LUNCH])
    openai.noteReplyAlways((request) =>
      request.messages[0]?.text.startsWith("keys") === true ? [{ fail: new ProviderError("openai", "auth", 401) }] : [NOTHING]
    )

    const failure = await readOnce(seams).then(
      () => undefined,
      (err: unknown) => err
    )

    expect(failure).toMatchObject({ provider: "openai", failure: "auth" })
    expect(readReading(db, "lunch")).toMatchObject({ outcome: "read" })
    expect(readReading(db, "keys")).toBeUndefined()
    expect(queue(db)).toEqual(["keys"])
  })

  test("reads nothing, asks for no run and keeps every chunk queued while no model serves the role", async () => {
    const { seams, openai, db } = openReadingBench({ model: null })
    waiting(seams, [KEYS])

    await readOnce(seams)

    expect(openai.noteRequests).toEqual([])
    expect(notesMayWait(seams)).toBe(false)
    expect(openJob(db, NOTE_JOB, NOTE_JOB)).toBeUndefined()
    expect(queue(db)).toEqual(["keys"])
  })

  test("keeps the chunks queued and asks for no run of its own when the runner finds no key for the role's model", async () => {
    const { seams, db, logger } = openReadingBench({ keys: [] })
    waiting(seams, [KEYS])

    await readOnce(seams)

    expect(queue(db)).toEqual(["keys"])
    expect(openJob(db, NOTE_JOB, NOTE_JOB)).toBeUndefined()
    expect(logger.records.find((record) => record.event === "notes_read")?.fields).toMatchObject({ chunks: 1, unconfigured: 1 })
  })

  test("stores nothing for a chunk whose text changed while the model read it, which waits to be read as it is now", async () => {
    const { seams, openai, db, clock, logger } = openReadingBench()
    waiting(seams, [KEYS])
    openai.noteReplyAlways([{ pauseMs: 1_000 }, SETTLES])

    const run = readOnce(seams)
    await clock.turn()
    waiting(seams, [{ ...KEYS, text: "keys are rotated every month", textHash: sha256("keys\nkeys are rotated every month") }])
    clock.advance(1_000)
    await run

    expect(readReading(db, "keys")).toBeUndefined()
    expect(queue(db)).toEqual(["keys"])
    expect(logger.records.find((record) => record.event === "notes_read")?.fields).toMatchObject({ read: 0, stale: 1 })
  })

  test("reads at most 24 chunks in a run, all asked at once, and asks for another run at once while one more is due", async () => {
    const { seams, openai, db, clock } = openReadingBench()
    const chunks = Array.from({ length: NOTE_BATCH_SIZE + 1 }, (_, n) => chunkOf(`chunk-${n} the limit is ${n}`, { accountId: RUN }))
    waiting(seams, chunks)
    openai.noteReplyAlways([{ pauseMs: 100 }, NOTHING])

    const run = readOnce(seams)
    await clock.turn()
    const askedAtOnce = openai.noteRequests.length
    clock.advance(100)
    await run
    const afterOne = { readings: countReadings(db), job: openJob(db, NOTE_JOB, NOTE_JOB)?.runAt }
    const second = readOnce(seams)
    await clock.turn()
    clock.advance(100)
    await second

    expect(NOTE_BATCH_SIZE).toBe(24)
    expect(askedAtOnce).toBe(24)
    expect(afterOne).toEqual({ readings: { read: 24, waiting: 1 }, job: new Date(MODEL_START + 100).toISOString() })
    expect(openai.noteRequests).toHaveLength(25)
    expect(countReadings(db)).toEqual({ read: 25, waiting: 0 })
  })

  test("sends no direct message, and no chunk of an account on its way out, and takes them off the queue", async () => {
    const { seams, openai, db } = openReadingBench()
    connect(db, "acct-going")
    insertManagedAccount(db, {
      id: "acct-gone",
      source: "fixture",
      label: "A made-up team",
      config: {},
      status: "connected",
      createdAt: at(0)
    })
    const gone = chunkOf("gone the budget is fixed", { accountId: "acct-gone" })
    waiting(seams, [KEYS, gone])
    writeChunk(db, { ...KEYS, visibility: "dm" })
    setAccountStatus(db, "acct-gone", "disconnected")

    await readOnce(seams)

    expect(openai.noteRequests).toEqual([])
    expect(queue(db)).toEqual([])
  })

  test("reads a meeting's stretch once the meeting has been quiet for 60,000 ms, and not a millisecond sooner", async () => {
    const { seams, openai, db, clock } = openReadingBench()
    connect(db, MEETINGS_ACCOUNT)
    waiting(seams, [chunkOf("we ship the beta in may", { accountId: MEETINGS_ACCOUNT, unitKind: "meeting" })])

    const asked = notesMayWait(seams)
    const runAt = openJob(db, NOTE_JOB, NOTE_JOB)?.runAt
    clock.advance(STRETCH_QUIET_MS - 1)
    await readOnce(seams)
    const early = openai.noteRequests.length
    clock.advance(1)
    await readOnce(seams)

    expect(STRETCH_QUIET_MS).toBe(60_000)
    expect([asked, runAt]).toEqual([true, new Date(MODEL_START + 60_000).toISOString()])
    expect(early).toBe(0)
    expect(openai.noteRequests).toHaveLength(1)
  })

  test("asks for no run while no chunk waits", () => {
    const { seams, db } = openReadingBench()

    expect(notesMayWait(seams)).toBe(false)
    expect(openJob(db, NOTE_JOB, NOTE_JOB)).toBeUndefined()
  })
})

describe("the chunks a cut queues to be read", () => {
  /** A bench of the ingest tests, with an account the core runs beside its loaded workspace and the meetings' account. */
  function openCutBench(): Bench {
    const bench = openBench()
    insertManagedAccount(bench.db, {
      id: RUN,
      source: "fixture",
      label: "A made-up team",
      config: {},
      status: "connected",
      createdAt: at(0)
    })
    connect(bench.db, MEETINGS_ACCOUNT)
    return bench
  }

  function cut(bench: Bench, readLoadedWorkspaces = false): Promise<unknown> {
    return drain(bench, derivationHandlers({ ...bench, readLoadedWorkspaces }), { ignoreDelays: true })
  }

  test("are a unit's of an account the core runs, queued once however often it is cut, and again once its text changes, which drops its notes", async () => {
    const bench = openCutBench()
    const { db } = bench
    append(bench, [message("m1", { text: "The rollout starts on Monday." })], { accountId: RUN })
    await cut(bench)
    const first = queue(db)
    const [chunk] = first
    if (chunk === undefined) throw new Error("no chunk was queued")
    const stored = db.get<{ textHash: string }>("SELECT text_hash AS textHash FROM chunk WHERE id = ?", chunk)
    const notes = [{ place: 0, side: "says" as const, text: "The rollout starts on Monday.", textHash: "made-up-hash" }]
    const reading = { chunkRowid: rowidOf(db, chunk), textHash: stored?.textHash ?? "", version: NOTE_VERSION, model: MODEL, notes }
    writeReading(db, { ...reading, outcome: "read", readAt: at(1) }, undefined)
    append(bench, [message("m1", { text: "The rollout starts on Monday." })], { accountId: RUN })
    await cut(bench)
    const unchanged = queue(db)

    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { sourceVersion: at(5), occurredAt: at(5) })], {
      accountId: RUN
    })
    await cut(bench)

    expect(first).toHaveLength(1)
    expect(unchanged).toEqual([])
    expect(queue(db)).toHaveLength(1)
    expect(countReadings(db)).toEqual({ read: 0, waiting: 1 })
  })

  test("are a loaded workspace's only when an evaluation asks for them to be", async () => {
    const bench = openCutBench()
    append(bench, [message("m1")])
    await cut(bench)
    const unread = queue(bench.db)

    append(bench, [message("m2", { text: "Staging freezes on Friday." })])
    await cut(bench, true)

    expect(unread).toEqual([])
    expect(queue(bench.db)).toHaveLength(1)
    expect(bench.db.get("SELECT account_id AS accountId FROM chunk c JOIN note_queue q ON q.chunk_rowid = c.rowid")).toEqual({
      accountId: ACCOUNT
    })
  })

  test("are a meeting's stretches, due once the meeting has been quiet, and due later with each line it hears", async () => {
    const bench = openCutBench()
    const { db, clock } = bench
    const dueAt = (): unknown =>
      db.all("SELECT c.unit_kind AS kind, q.due_at AS dueAt FROM note_queue q JOIN chunk c ON c.rowid = q.chunk_rowid")
    append(bench, [line(1), line(2)], { accountId: MEETINGS_ACCOUNT })
    await cut(bench)
    const first = dueAt()
    clock.advance(30_000)
    append(bench, [line(3)], { accountId: MEETINGS_ACCOUNT })
    await cut(bench)

    expect(first).toEqual([{ kind: "meeting", dueAt: new Date(clock.now() - 30_000 + 60_000).toISOString() }])
    expect(dueAt()).toEqual([{ kind: "meeting", dueAt: new Date(clock.now() + 60_000).toISOString() }])
  })
})

describe("queueReadingsOwed", () => {
  test("queues every chunk owed a reading, 1,000 to a page, with a turn of the event loop after each, and says how many", async () => {
    const clock = new TurnCountingClock(START)
    const bench = openBench(clock)
    insertManagedAccount(bench.db, {
      id: RUN,
      source: "fixture",
      label: "A made-up team",
      config: {},
      status: "connected",
      createdAt: at(0)
    })
    bench.db.transaction(() => {
      for (let n = 0; n < 1_001; n++) writeChunk(bench.db, chunkOf(`chunk-${n} the limit is ${n}`, { accountId: RUN }))
      writeChunk(bench.db, chunkOf("loaded the budget is fixed", { accountId: ACCOUNT }))
    })

    const queued = await queueReadingsOwed(bench, { loadedWorkspaces: false })

    expect([queued, clock.turns]).toEqual([1_001, 2])
    expect(countReadings(bench.db)).toEqual({ read: 0, waiting: 1_001 })
  })
})
