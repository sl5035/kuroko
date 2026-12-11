import { describe, expect, test } from "vitest"
import {
  enqueueExtractionOwed,
  EXTRACT_JOB,
  extractionHandlers,
  MEETING_LONGEST_WAIT_MS,
  MEETING_QUIET_MS,
  servingExtractionModel
} from "../../src/ingest/extract"
import { drain, MAX_JOB_ATTEMPTS, runDue } from "../../src/ingest/jobs"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { CATALOG } from "../../src/models/catalog"
import { CATCH_UP_JOB, CATCH_UP_WAIT_MS, type MeetingLog } from "../../src/server/meetingLog"
import {
  appendMeetingLine,
  insertAnswer,
  insertClaim,
  insertMeeting,
  meetingLines,
  MEETINGS_ACCOUNT,
  readAccount,
  readHead,
  readStream,
  type FactKey,
  type MeetingLine,
  type NewMeetingLine
} from "../../src/store/index"
import {
  ACCOUNT,
  afterMs,
  assertIndexInStep,
  at,
  deriveQueued,
  openBench,
  search,
  storedChunks,
  storedEvents,
  type Bench
} from "../ingest/support"
import { said as claimOf } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { thrownBy } from "../store/support"
import { liveParts, modelsOver } from "./support"

const QUESTION = "Who is on call for the heron census?"
const ANSWER = "The okapi team is, until Friday."

/** The meeting log of a core over a bench's store; `counts.wakes` says how often the background work was told of new work. */
function logging() {
  const bench = openBench()
  const { meetingLog, counts } = liveParts({ bench })
  return { bench, meetingLog, counts }
}

/** Stores a made-up meeting that is kept. */
function meeting(bench: Bench, id: string, title: string | null = "Census review"): void {
  insertMeeting(bench.db, { id, title, startedAt: at(0), keep: true })
}

/**
 * Stores a line of a meeting as a session does, under the next number of its meeting, and returns it as it is handed on;
 * it was stored at 09:00:10 unless told otherwise.
 */
function said(bench: Bench, meetingId: string, text: string, rest: Partial<NewMeetingLine> = {}): MeetingLine {
  const line: MeetingLine = {
    meetingId,
    seq: meetingLines(bench.db, meetingId).length + 1,
    channel: "system",
    startMs: 5_000,
    endMs: 9_400,
    text,
    words: null,
    echo: false,
    createdAt: at(0, 10),
    ...rest
  }
  appendMeetingLine(bench.db, line)
  return line
}

function objectIds(bench: Bench): string[] {
  return storedEvents(bench.db).map((event) => `${event.op} ${event.objectId}`)
}

describe("appending a line", () => {
  test("makes the account the user's own meetings are kept under, with its first line, and stores the line as a transcript segment", () => {
    const { bench, meetingLog, counts } = logging()
    meeting(bench, "meeting-1")
    const before = readAccount(bench.db, MEETINGS_ACCOUNT)
    bench.clock.advance(10_000)

    meetingLog.append(said(bench, "meeting-1", QUESTION))

    expect(before).toBeUndefined()
    expect(readAccount(bench.db, MEETINGS_ACCOUNT)).toEqual({
      id: "meetings",
      source: "meeting",
      label: "Meetings",
      config: {},
      status: "connected",
      createdAt: at(0, 10)
    })
    expect(storedEvents(bench.db)).toEqual([
      {
        seq: 1,
        objectId: "transcript_segment:meeting-1/1",
        sourceVersion: at(0, 10),
        op: "upsert",
        payload: {
          url: null,
          createdAt: at(0, 10),
          authorName: null,
          meetingId: "meeting-1",
          meetingTitle: "Census review",
          seq: 1,
          channel: "system",
          startMs: 5_000,
          endMs: 9_400,
          text: QUESTION
        }
      }
    ])
    expect(bench.db.all("SELECT account_id, source, kind, via, visibility, actor_ref FROM source_event")).toEqual([
      { account_id: "meetings", source: "meeting", kind: "transcript_segment", via: "push", visibility: "private", actor_ref: null }
    ])
    expect(counts.wakes).toBe(1)
  })

  test("keeps to the one account for every meeting, and marks its stream as read at each line", () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2")

    meetingLog.append(said(bench, "meeting-1", QUESTION))
    bench.clock.advance(60_000)
    meetingLog.append(said(bench, "meeting-2", ANSWER))

    expect(bench.db.all("SELECT id FROM source_account WHERE source = 'meeting'")).toEqual([{ id: "meetings" }])
    expect(objectIds(bench)).toEqual(["upsert transcript_segment:meeting-1/1", "upsert transcript_segment:meeting-2/1"])
    expect(readStream(bench.db, { accountId: MEETINGS_ACCOUNT, stream: "transcript" })).toMatchObject({ lastOkAt: at(1), lastError: null })
  })

  test("leaves the line to be cut into a chunk titled after its meeting and day, which names each speaker by the channel", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    meetingLog.append(said(bench, "meeting-1", ANSWER, { channel: "microphone", startMs: 72_000, endMs: 75_000 }))

    await deriveQueued(bench)

    expect(storedChunks(bench.db)).toMatchObject([
      {
        unitKey: "meeting:meeting-1:0",
        ordinal: 0,
        title: "Census review, 2026-10-10",
        text: `Them (0:05): ${QUESTION}\nYou (1:12): ${ANSWER}`
      }
    ])
    expect(search(bench.db, "heron")).toHaveLength(1)
  })

  test("titles the chunk of a meeting that has no title of its own Meeting", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1", null)
    meetingLog.append(said(bench, "meeting-1", QUESTION))

    await deriveQueued(bench)

    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Meeting, 2026-10-10"])
  })

  test("changes nothing when the log already holds the line", () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    const line = said(bench, "meeting-1", QUESTION)

    meetingLog.append(line)
    meetingLog.append(line)

    expect(objectIds(bench)).toEqual(["upsert transcript_segment:meeting-1/1"])
  })
})

describe("catching a meeting up", () => {
  test("appends the lines the log lacks, none twice, and never a line that is an echo", () => {
    const { bench, meetingLog, counts } = logging()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    said(bench, "meeting-1", "who is on call for the heron census", { channel: "microphone", echo: true })
    said(bench, "meeting-1", ANSWER, { channel: "microphone" })
    said(bench, "meeting-2", "Nobody has counted the herons.")

    meetingLog.catchUp("meeting-1")
    meetingLog.catchUp("meeting-1")

    expect(objectIds(bench)).toEqual(["upsert transcript_segment:meeting-1/1", "upsert transcript_segment:meeting-1/3"])
    expect(storedEvents(bench.db)[1]?.payload).toMatchObject({ meetingTitle: "Census review", seq: 3, channel: "microphone", text: ANSWER })
    expect(counts.wakes).toBe(3)
  })

  test("makes no account and stores nothing for a meeting nobody spoke in, one that is not kept, or one that does not exist", () => {
    const { bench, meetingLog, counts } = logging()
    meeting(bench, "meeting-1")
    insertMeeting(bench.db, { id: "meeting-2", title: "Census review", startedAt: at(0), keep: false })
    said(bench, "meeting-2", QUESTION)

    meetingLog.catchUp("meeting-1")
    meetingLog.catchUp("meeting-2")
    meetingLog.catchUp("meeting-9")

    expect(readAccount(bench.db, MEETINGS_ACCOUNT)).toBeUndefined()
    expect(storedEvents(bench.db)).toEqual([])
    expect(counts.wakes).toBe(0)
  })
})

// A line is stored in its meeting before the log is asked to take it, so the log can fail to: a full disk refuses the larger write.
describe("a line the log could not take", () => {
  /** Has the log refuse every event from now on, and returns what lets it take them again. */
  function refusing(bench: Bench): () => void {
    bench.db.exec("CREATE TRIGGER refuse_event BEFORE INSERT ON source_event BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    return () => bench.db.exec("DROP TRIGGER refuse_event")
  }

  /** The jobs that are to catch a meeting up, each as the meeting, when it may run and how often it has failed. */
  function owed(bench: Bench): unknown[] {
    return bench.db.all("SELECT key AS meetingId, status, run_at AS runAt, attempts FROM job WHERE kind = ?", CATCH_UP_JOB)
  }

  /** Runs the jobs of the meeting log that are due, as the background work of a core does. */
  function runJobs(bench: Bench, meetingLog: MeetingLog) {
    return runDue(bench, meetingLog.handlers, { limit: 10 })
  }

  test("is owed to it: the append fails, and a job that the background work is told of appends it a minute later", async () => {
    const { bench, meetingLog, counts } = logging()
    meeting(bench, "meeting-1")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    const allow = refusing(bench)

    const failure = thrownBy(() => meetingLog.append(said(bench, "meeting-1", ANSWER, { channel: "microphone" })))
    const wakesAfterFailure = counts.wakes
    allow()
    meetingLog.append(said(bench, "meeting-1", "Nobody has counted the herons."))
    const withoutIt = objectIds(bench)
    const queued = owed(bench)
    bench.clock.advance(CATCH_UP_WAIT_MS - 1)
    const early = await runJobs(bench, meetingLog)
    bench.clock.advance(1)
    const ran = await runJobs(bench, meetingLog)

    expect(failure).toBeInstanceOf(Error)
    expect(wakesAfterFailure).toBe(2)
    expect(withoutIt).toEqual(["upsert transcript_segment:meeting-1/1", "upsert transcript_segment:meeting-1/3"])
    expect(queued).toEqual([{ meetingId: "meeting-1", status: "pending", runAt: at(1), attempts: 0 }])
    expect([early, ran]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(objectIds(bench)).toEqual([...withoutIt, "upsert transcript_segment:meeting-1/2"])
    expect(storedEvents(bench.db)[2]?.payload).toMatchObject({ seq: 2, channel: "microphone", text: ANSWER })
    expect(owed(bench)).toEqual([])
  })

  test("is asked for once for a meeting, however many of its lines the log refused", () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2")
    refusing(bench)

    for (const text of [QUESTION, ANSWER]) thrownBy(() => meetingLog.append(said(bench, "meeting-1", text)))
    thrownBy(() => meetingLog.append(said(bench, "meeting-2", "Nobody has counted the herons.")))

    expect(owed(bench)).toMatchObject([{ meetingId: "meeting-1" }, { meetingId: "meeting-2" }])
  })

  test("stays owed for as long as the log refuses it: its job is not given up as a job that fails is, but asked for again each minute", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    const allow = refusing(bench)
    thrownBy(() => meetingLog.append(said(bench, "meeting-1", QUESTION)))

    for (let tries = 0; tries <= MAX_JOB_ATTEMPTS; tries++) {
      bench.clock.advance(CATCH_UP_WAIT_MS)
      await runJobs(bench, meetingLog)
    }
    const stillOwed = owed(bench)
    const logged = [...bench.logger.records]
    allow()
    bench.clock.advance(CATCH_UP_WAIT_MS)
    await runJobs(bench, meetingLog)

    expect(stillOwed).toEqual([{ meetingId: "meeting-1", status: "pending", runAt: at(MAX_JOB_ATTEMPTS + 2), attempts: 0 }])
    expect(logged).toHaveLength(MAX_JOB_ATTEMPTS + 1)
    expect(logged[0]).toEqual({
      level: "warn",
      scope: "live",
      event: "catch_up_failed",
      fields: { meetingId: "meeting-1", error: "Error", code: "ERR_SQLITE_ERROR" }
    })
    expect(objectIds(bench)).toEqual(["upsert transcript_segment:meeting-1/1"])
    expect(owed(bench)).toEqual([])
  })

  test("of a meeting that was erased meanwhile is owed no longer: its job finds nothing to append", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    const allow = refusing(bench)
    thrownBy(() => meetingLog.append(said(bench, "meeting-1", QUESTION)))
    allow()

    bench.db.run("DELETE FROM meeting WHERE id = ?", "meeting-1")
    bench.clock.advance(CATCH_UP_WAIT_MS)
    const ran = await runJobs(bench, meetingLog)

    expect(ran).toEqual({ done: 1, failed: 0 })
    expect(storedEvents(bench.db)).toEqual([])
    expect(owed(bench)).toEqual([])
  })
})

describe("erasing a meeting", () => {
  /** A log that holds two lines of one meeting and one of another, all derived into chunks. */
  async function twoMeetings() {
    const logged = logging()
    const { bench, meetingLog } = logged
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2", "Budget review")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    meetingLog.append(said(bench, "meeting-1", ANSWER, { channel: "microphone" }))
    meetingLog.append(said(bench, "meeting-2", "The wombat budget is approved."))
    await deriveQueued(bench)
    return logged
  }

  test("has the answers asked in it ended, and no other meeting's, also when the log holds no line of it", async () => {
    const { meetingLog, counts } = await twoMeetings()

    meetingLog.erase("meeting-1")
    meetingLog.erase("a-meeting-that-was-not-kept")

    expect(counts.answersEnded).toEqual(["meeting-1", "a-meeting-that-was-not-kept"])
  })

  test("returns the answers asked in it beside the subjects whose facts changed with its lines' claims, and no subject for lines that held none", async () => {
    const { bench, meetingLog } = await twoMeetings()
    const issue = ensureEntity(
      bench.db,
      { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101", type: "issue", label: "ENG-101" },
      at(0)
    )
    const owner: FactKey = { subjectId: issue, predicate: "owner" }
    const line = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: "transcript_segment:meeting-1/1" }
    insertClaim(bench.db, claimOf({ key: owner, tier: 3, value: "identity-okapi", at: at(0, 10), object: line }))
    recomputeKey(bench.db, owner, at(0, 10))
    insertAnswer(bench.db, {
      id: "answer-1",
      meetingId: "meeting-1",
      askedAt: at(0, 20),
      trigger: "typed",
      question: QUESTION,
      promptVersion: "p"
    })
    const factsOf = (): unknown[] => bench.db.all("SELECT id FROM fact WHERE subject_id = ?", issue)
    const factsBefore = factsOf().length

    const erased = meetingLog.erase("meeting-1")

    expect(factsBefore).toBe(1)
    expect(erased).toEqual({ answerIds: ["answer-1"], subjectIds: [issue] })
    expect(factsOf()).toEqual([])
    expect(meetingLog.erase("meeting-2")).toEqual({ answerIds: [], subjectIds: [] })
  })

  test("appends a removal for each of its lines, which takes what they said out of the log at once", async () => {
    const { bench, meetingLog } = await twoMeetings()
    bench.clock.advance(60_000)

    meetingLog.erase("meeting-1")

    expect(storedEvents(bench.db)).toEqual([
      { seq: 1, objectId: "transcript_segment:meeting-1/1", sourceVersion: at(0, 10), op: "upsert", payload: null },
      { seq: 2, objectId: "transcript_segment:meeting-1/2", sourceVersion: at(0, 10), op: "upsert", payload: null },
      expect.objectContaining({ seq: 3, objectId: "transcript_segment:meeting-2/1", op: "upsert", payload: expect.any(Object) }),
      { seq: 4, objectId: "transcript_segment:meeting-1/1", sourceVersion: `${at(1)} erased`, op: "tombstone", payload: null },
      { seq: 5, objectId: "transcript_segment:meeting-1/2", sourceVersion: `${at(1)} erased`, op: "tombstone", payload: null }
    ])
    expect(JSON.stringify(bench.db.all("SELECT * FROM source_event"))).not.toMatch(/heron|okapi/i)
  })

  test("leaves no hash of what its lines said, and the hash of another meeting's line as it was", async () => {
    const { bench, meetingLog } = await twoMeetings()
    const hashes = (): unknown[] => bench.db.all("SELECT seq, content_hash AS hash FROM source_event ORDER BY seq")
    const before = hashes()

    meetingLog.erase("meeting-1")

    const hash = expect.stringMatching(/^[0-9a-f]{64}$/)
    expect(before).toEqual([
      { seq: 1, hash },
      { seq: 2, hash },
      { seq: 3, hash }
    ])
    expect(hashes()).toEqual([{ seq: 1, hash: "" }, { seq: 2, hash: "" }, before[2], { seq: 4, hash: "" }, { seq: 5, hash: "" }])
  })

  test("takes its chunks out of the search in the same step, and leaves the background work only the database's log file to empty", async () => {
    const { bench, meetingLog } = await twoMeetings()

    meetingLog.erase("meeting-1")

    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Budget review, 2026-10-10"])
    expect([search(bench.db, "heron"), search(bench.db, "okapi"), search(bench.db, "wombat")]).toEqual([
      [],
      [],
      ["Them (0:05): The wombat budget is approved."]
    ])
    expect(bench.db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
    assertIndexInStep(bench.db)
  })

  test("takes every chunk of a meeting of many units, and leaves the units of another meeting to their own derivation", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2", "Budget review")
    // Lines 1 to 40 lie in six units of eight numbers each: the first holds seven lines and the last one.
    for (let seq = 1; seq <= 40; seq++) meetingLog.append(said(bench, "meeting-1", `The heron count of pond ${seq} stands.`))
    await deriveQueued(bench)
    meetingLog.append(said(bench, "meeting-2", "The wombat budget is approved."))
    const chunksBefore = storedChunks(bench.db).length

    meetingLog.erase("meeting-1")

    expect(chunksBefore).toBe(6)
    expect(storedChunks(bench.db)).toEqual([])
    expect(search(bench.db, "heron")).toEqual([])
    // What another meeting's line left to derive is still queued: the erasing took only its own units from the queue.
    expect(bench.db.all("SELECT json_extract(payload_json, '$.unitKey') AS unitKey FROM job WHERE kind = 'derive'")).toEqual([
      { unitKey: "meeting:meeting-2:0" }
    ])
    assertIndexInStep(bench.db)
  })

  test("takes its chunks also when a derivation of one of its units was still queued, and that one goes from the queue too", async () => {
    const { bench, meetingLog } = await twoMeetings()
    meetingLog.append(said(bench, "meeting-1", "Nobody has counted the herons."))
    const queuedBefore = bench.db.all("SELECT json_extract(payload_json, '$.unitKey') AS unitKey FROM job")

    meetingLog.erase("meeting-1")

    expect(queuedBefore).toEqual([{ unitKey: "meeting:meeting-1:0" }])
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Budget review, 2026-10-10"])
    expect(search(bench.db, "heron")).toEqual([])
    expect(bench.db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
  })

  test("appends nothing for a meeting the log holds nothing of, and makes no account for it", () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    said(bench, "meeting-1", QUESTION)

    meetingLog.erase("meeting-1")

    expect(readAccount(bench.db, MEETINGS_ACCOUNT)).toBeUndefined()
    expect(storedEvents(bench.db)).toEqual([])
  })

  // Whoever erases a meeting deletes its rows in the same transaction, and those hold its lines whether the log does or not.
  test.each([
    ["the log holds lines of", true],
    ["the log holds nothing of", false]
  ])("asks for the database's log file to be emptied two seconds on, for a meeting %s, and tells the background work", (_what, logged) => {
    const { bench, meetingLog, counts } = logging()
    meeting(bench, "meeting-1")
    const line = said(bench, "meeting-1", QUESTION)
    if (logged) meetingLog.append(line)
    bench.db.exec("DELETE FROM job")
    const wakesBefore = counts.wakes
    bench.clock.advance(60_000)

    meetingLog.erase("meeting-1")

    expect(bench.db.all("SELECT kind, key, status, run_at AS runAt FROM job")).toEqual([
      { kind: TRUNCATE_LOG_JOB, key: TRUNCATE_LOG_JOB, status: "pending", runAt: at(1, 2) }
    ])
    expect(counts.wakes).toBeGreaterThan(wakesBefore)
  })

  test("goes through a line that said something under a name the table no longer has, and leaves no line, claim or fact of it", async () => {
    const { bench, meetingLog } = await twoMeetings()
    const line = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: "transcript_segment:meeting-1/1" }
    const decision: FactKey = { subjectId: "topic-census", predicate: "decision" }
    const reviewer: FactKey = { ...decision, predicate: "reviewer" }
    insert(bench.db, "entity", { id: "topic-census", type: "topic", label: "Who is on call?", created_at: at(0) })
    insertClaim(bench.db, claimOf({ key: decision, kind: "text", tier: 3, value: "okapi", at: at(0, 5), object: line }))
    insertClaim(bench.db, claimOf({ key: reviewer, kind: "text", tier: 3, value: "heron", at: at(0, 5), object: line }))
    recomputeKey(bench.db, decision, at(0, 10))
    const factsBefore = bench.db.all("SELECT id FROM fact").length

    expect(meetingLog.erase("meeting-1")).toEqual({ answerIds: [], subjectIds: ["topic-census"] })

    expect(factsBefore).toBe(1)
    expect(storedEvents(bench.db).flatMap((event) => (event.payload === null ? [] : [event.objectId]))).toEqual([
      "transcript_segment:meeting-2/1"
    ])
    expect(search(bench.db, "heron")).toEqual([])
    expect([bench.db.all("SELECT id FROM claim"), bench.db.all("SELECT id FROM fact")]).toEqual([[], []])
  })

  test("erases nothing twice: a meeting that was erased has no line left to remove", async () => {
    const { bench, meetingLog } = await twoMeetings()

    meetingLog.erase("meeting-1")
    meetingLog.erase("meeting-1")

    expect(storedEvents(bench.db).filter((event) => event.op === "tombstone")).toHaveLength(2)
  })

  // A removal dated before the line it removes would leave the line standing as the newest version of itself.
  test.each([
    ["in the very millisecond the line was stored", at(0, 10)],
    ["by a clock that has gone back to before the line was stored", at(30)]
  ])("removes a line also when it is erased %s", (_label, storedAt) => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    bench.clock.advance(10_000)
    meetingLog.append(said(bench, "meeting-1", QUESTION, { createdAt: storedAt }))

    meetingLog.erase("meeting-1")

    const head = readHead(bench.db, { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: "transcript_segment:meeting-1/1" })
    expect(head).toMatchObject({ op: "tombstone", occurredAt: storedAt, sourceVersion: `${storedAt} erased` })
    expect(storedEvents(bench.db).map((event) => event.payload)).toEqual([null, null])
  })

  test("is undone with the transaction it is called in, so a meeting is erased from the log and the search only together with its rows", async () => {
    const { bench, meetingLog } = await twoMeetings()
    const before = { events: storedEvents(bench.db), chunks: storedChunks(bench.db) }

    expect(() =>
      bench.db.transaction(() => {
        meetingLog.erase("meeting-1")
        throw new Error("the rows could not be deleted")
      })
    ).toThrow("the rows could not be deleted")

    expect({ events: storedEvents(bench.db), chunks: storedChunks(bench.db) }).toEqual(before)
    expect(search(bench.db, "heron")).toHaveLength(1)
    expect(bench.db.all("SELECT id FROM job")).toEqual([])
    assertIndexInStep(bench.db)
  })
})

describe("reading a kept meeting's stretches", () => {
  /**
   * The meeting log of a core whose `extract` role the catalog's model for OpenAI serves, over a bench's store, and what runs the
   * readings it queues as the core does: the scripted OpenAI answers each with no statement.
   */
  function reading() {
    const bench = openBench()
    const { models, providers, secrets } = modelsOver(bench, ["openai"])
    const extractionModel = (): string | null => servingExtractionModel(bench.db, secrets, CATALOG)
    const { meetingLog, sessionService } = liveParts({ bench, extractionModel })
    // A stretch of a meeting is spoken, and a spoken decision is never put to the verdict.
    const handlers = extractionHandlers({ ...bench, models, extractionModel, verdictModel: () => null })
    return { bench, meetingLog, sessionService, openai: providers.openai, runReadings: () => drain(bench, handlers) }
  }

  /** The stretches whose reading is queued, each with the time it falls due, in the order of their keys. */
  function readingsQueued({ db }: Bench): { unitKey: string; runAt: string }[] {
    return db.all(
      "SELECT json_extract(payload_json, '$.unitKey') AS unitKey, run_at AS runAt FROM job WHERE kind = ? ORDER BY key",
      EXTRACT_JOB
    )
  }

  test("queues none while no model serves the role, though each line reaches the log", () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    said(bench, "meeting-1", ANSWER, { channel: "microphone" })
    meetingLog.catchUp("meeting-1")

    expect(objectIds(bench)).toEqual(["upsert transcript_segment:meeting-1/1", "upsert transcript_segment:meeting-1/2"])
    expect(readingsQueued(bench)).toEqual([])
  })

  test("has a stretch read a quiet minute after its line: a line stored at 0 makes it due at 60,000 ms and not at 59,999", async () => {
    const { bench, meetingLog, openai, runReadings } = reading()
    meeting(bench, "meeting-1")

    meetingLog.append(said(bench, "meeting-1", QUESTION))
    const queued = readingsQueued(bench)
    bench.clock.advance(MEETING_QUIET_MS - 1)
    const early = await runReadings()
    bench.clock.advance(1)
    const ran = await runReadings()

    expect(queued).toEqual([{ unitKey: "meeting:meeting-1:0", runAt: afterMs(60_000) }])
    expect([early, ran]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(openai.extractRequests).toHaveLength(1)
    expect(bench.db.all("SELECT unit_key AS unitKey FROM extraction_run")).toEqual([{ unitKey: "meeting:meeting-1:0" }])
  })

  test("puts a stretch off a minute past each later line of it: a second line at 30,000 ms makes it due at 90,000", () => {
    const { bench, meetingLog } = reading()
    meeting(bench, "meeting-1")

    meetingLog.append(said(bench, "meeting-1", QUESTION))
    bench.clock.advance(30_000)
    meetingLog.append(said(bench, "meeting-1", ANSWER, { channel: "microphone" }))

    expect(readingsQueued(bench)).toEqual([{ unitKey: "meeting:meeting-1:0", runAt: afterMs(90_000) }])
  })

  test("leaves a stretch due a quiet minute after its line when the pass that follows a change of a key or a setting queues it", async () => {
    const { bench, meetingLog } = reading()
    meeting(bench, "meeting-1")

    meetingLog.append(said(bench, "meeting-1", QUESTION))
    await deriveQueued(bench)
    const owed = await enqueueExtractionOwed(bench)

    expect(owed).toBe(1)
    expect(readingsQueued(bench)).toEqual([{ unitKey: "meeting:meeting-1:0", runAt: afterMs(60_000) }])
  })

  test("queues the next stretch for a line of its own, and leaves the stretch before it due when it was", () => {
    const { bench, meetingLog } = reading()
    meeting(bench, "meeting-1")
    // Lines 1 to 7 are the first stretch, of the numbers 0 to 7, and line 8 begins the second.
    for (let seq = 1; seq <= 7; seq++) meetingLog.append(said(bench, "meeting-1", `The heron count of pond ${seq} stands.`))

    bench.clock.advance(30_000)
    meetingLog.append(said(bench, "meeting-1", "The heron count of pond 8 stands."))

    expect(readingsQueued(bench)).toEqual([
      { unitKey: "meeting:meeting-1:0", runAt: afterMs(60_000) },
      { unitKey: "meeting:meeting-1:1", runAt: afterMs(90_000) }
    ])
  })

  test("queues each stretch a catch-up stores, and none for a stretch whose one line is an echo", () => {
    const { bench, meetingLog } = reading()
    meeting(bench, "meeting-1")
    for (let seq = 1; seq <= 7; seq++) said(bench, "meeting-1", `The heron count of pond ${seq} stands.`)
    said(bench, "meeting-1", "the heron count of pond seven stands", { channel: "microphone", echo: true })
    bench.clock.advance(10_000)

    meetingLog.catchUp("meeting-1")

    expect(readingsQueued(bench)).toEqual([{ unitKey: "meeting:meeting-1:0", runAt: afterMs(70_000) }])
  })

  test("queues the stretch of a meeting the session keeps, and nothing of one it does not keep", async () => {
    const { bench, sessionService } = reading()
    const { session } = sessionService
    const started: string[] = []

    for (const keep of [false, true]) {
      const { meetingId } = session.start({ connectionId: "connection-1", keep, source: "transcript" })
      session.transcriptEvent("connection-1", { type: "final", channel: "system", text: QUESTION, startMs: 5_000, endMs: 9_400 })
      await session.finish()
      started.push(meetingId)
    }

    expect(readingsQueued(bench)).toEqual([{ unitKey: `meeting:${started[1]}:0`, runAt: afterMs(60_000) }])
  })

  test("leaves no reading of an erased meeting's stretches queued, and none of them is read", async () => {
    const { bench, meetingLog, openai, runReadings } = reading()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2", "Budget review")
    for (let seq = 1; seq <= 8; seq++) meetingLog.append(said(bench, "meeting-1", `The heron count of pond ${seq} stands.`))
    meetingLog.append(said(bench, "meeting-2", "The wombat budget is approved."))
    const queued = readingsQueued(bench).map(({ unitKey }) => unitKey)

    meetingLog.erase("meeting-1")
    const left = readingsQueued(bench).map(({ unitKey }) => unitKey)
    bench.clock.advance(MEETING_LONGEST_WAIT_MS)
    const ran = await runReadings()

    expect(queued).toEqual(["meeting:meeting-1:0", "meeting:meeting-1:1", "meeting:meeting-2:0"])
    expect(left).toEqual(["meeting:meeting-2:0"])
    expect(ran).toEqual({ done: 1, failed: 0 })
    expect(openai.extractRequests).toHaveLength(1)
    expect(bench.db.all("SELECT unit_key AS unitKey FROM extraction_run")).toEqual([{ unitKey: "meeting:meeting-2:0" }])
  })

  test("takes with an erased meeting the note of a stretch left unread for its length, which no line's deletion reaches", async () => {
    const { bench, meetingLog, openai, runReadings } = reading()
    meeting(bench, "meeting-1")
    meeting(bench, "meeting-2", "Budget review")
    meetingLog.append(said(bench, "meeting-1", "h".repeat(16_001)))
    meetingLog.append(said(bench, "meeting-2", "w".repeat(16_001)))
    bench.clock.advance(MEETING_QUIET_MS)
    const ran = await runReadings()
    const notes = () => bench.db.all("SELECT unit_key AS unitKey, kept FROM extraction_run ORDER BY unit_key")
    const noted = notes()

    meetingLog.erase("meeting-1")

    expect([ran, openai.extractRequests.length]).toEqual([{ done: 2, failed: 0 }, 0])
    expect(noted).toEqual([
      { unitKey: "meeting:meeting-1:0", kept: 0 },
      { unitKey: "meeting:meeting-2:0", kept: 0 }
    ])
    expect(notes()).toEqual([{ unitKey: "meeting:meeting-2:0", kept: 0 }])
  })
})

describe("the meeting log", () => {
  test("logs nothing itself, so nothing of what was said", async () => {
    const { bench, meetingLog } = logging()
    meeting(bench, "meeting-1")
    meetingLog.append(said(bench, "meeting-1", QUESTION))
    meetingLog.catchUp("meeting-1")
    await deriveQueued(bench)
    meetingLog.erase("meeting-1")
    await deriveQueued(bench)

    expect(bench.logger.records).toEqual([])
  })
})
