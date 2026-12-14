import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { insertManagedAccount, setAccountStatus, writeChunk, type ChunkRow, type Db } from "../../src/store"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import {
  countReadings,
  dueReadings,
  meetingNoteRowids,
  nextReadingAt,
  postponeReadings,
  queueChunksOwedNotes,
  queueLongReply,
  queueUnitForNotes,
  readReading,
  restartReadingWaits,
  restReadings,
  chunkSettlements,
  stillToRead,
  tallyReadings,
  writeReading,
  type NewReading
} from "../../src/store/notes"
import { chunkOf, readingRows, readWith, rowidOf } from "../index/support"
import { ACCOUNT, at, connect, openBench } from "../ingest/support"

// An account the core runs itself, whose chunks are read.
const RUN = "acct-run"
const DUE = { dueAt: at(0), meetingDueAt: at(1) }
const CORE_ONLY = { loadedWorkspaces: false }
const VERSION = "made-up-reading-2"
const MODEL = "made-up-quoll-mini"
// Any model's reading that was left unanswered counts as current.
const ANY_MODEL = { version: VERSION, model: null }
const TAKE = { limit: 5, longLimit: 5 }

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** A bench with an account the core runs and the meetings' account beside the loaded workspace's. */
function openReadingBench() {
  const bench = openBench()
  insertManagedAccount(bench.db, { id: RUN, source: "fixture", label: "A made-up team", config: {}, status: "connected", createdAt: at(0) })
  connect(bench.db, MEETINGS_ACCOUNT)
  return bench
}

/** A made-up chunk of the account the core runs, of the kind given. */
function ran(text: string, rest: Partial<ChunkRow> = {}): ChunkRow {
  return chunkOf(text, { accountId: RUN, ...rest })
}

/** Stores chunks, and returns them. */
function stored(db: Db, chunks: ChunkRow[]): ChunkRow[] {
  for (const chunk of chunks) writeChunk(db, chunk)
  return chunks
}

/** The queue, as each chunk's id and when it is due. */
function queue(db: Db): { chunkId: string; dueAt: string }[] {
  return db.all(
    "SELECT c.id AS chunkId, q.due_at AS dueAt FROM note_queue q JOIN chunk c ON c.rowid = q.chunk_rowid ORDER BY q.due_at, q.chunk_rowid"
  )
}

/** The queue with each chunk's tries, longest due first. */
function tries(db: Db): Record<string, unknown>[] {
  return db.all(
    `SELECT c.id AS chunkId, q.due_at AS dueAt, q.long_reply AS longReply, q.attempts, q.last_error AS lastError, q.failed_at AS failedAt
     FROM note_queue q JOIN chunk c ON c.rowid = q.chunk_rowid ORDER BY q.due_at, q.chunk_rowid`
  )
}

/** A reading of the chunk as it is, with a note for each of these sentences. */
function readingOf(db: Db, chunk: ChunkRow, sentences: string[] = [], rest: Partial<NewReading> = {}): NewReading {
  const notes = sentences.map((text, place) => ({ place, side: "says" as const, text, textHash: sha256(text) }))
  const reading = { chunkRowid: rowidOf(db, chunk.id), textHash: chunk.textHash, version: VERSION, model: MODEL }
  return { ...reading, outcome: "read", notes, readAt: at(2), ...rest }
}

describe("queueUnitForNotes", () => {
  test("queues each chunk of the unit of a kind that is read, due at once, and a meeting's stretch due once the meeting is quiet", () => {
    const { db } = openReadingBench()
    const [first, second] = stored(db, [
      ran("rollout starts on monday", { unitKey: "thread:launch", unitKind: "thread" }),
      ran("staging freezes on friday", { unitKey: "thread:launch", ordinal: 1, unitKind: "thread" })
    ])
    const [stretch] = stored(db, [
      chunkOf("we ship the beta in may", { accountId: MEETINGS_ACCOUNT, unitKey: "meeting:m1", unitKind: "meeting" })
    ])

    queueUnitForNotes(db, { accountId: RUN, source: "gdrive", unitKey: "thread:launch" }, DUE, CORE_ONLY, VERSION)
    queueUnitForNotes(db, { accountId: MEETINGS_ACCOUNT, source: "gdrive", unitKey: "meeting:m1" }, DUE, CORE_ONLY, VERSION)

    expect(queue(db)).toEqual([
      { chunkId: first?.id, dueAt: at(0) },
      { chunkId: second?.id, dueAt: at(0) },
      { chunkId: stretch?.id, dueAt: at(1) }
    ])
  })

  test("reads chunks of threads, windows, meetings, documents and comments, and of no other kind", () => {
    const { db } = openReadingBench()
    const kinds = ["thread", "window", "meeting", "document", "comment", "issue", "pull_request", "person"] as const
    const chunks = stored(
      db,
      kinds.map((unitKind) => ran(`${unitKind} says the limit is ten`, { unitKey: `unit:${unitKind}`, unitKind }))
    )

    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)

    expect(queue(db).map((row) => row.chunkId)).toEqual(["thread", "window", "document", "comment", "meeting"])
  })

  test("queues no direct message, no chunk with only blanks for text and none of an account on its way out", () => {
    const { db } = openReadingBench()
    connect(db, "acct-going")
    insertManagedAccount(db, {
      id: "acct-gone",
      source: "fixture",
      label: "A made-up team",
      config: {},
      status: "connected",
      createdAt: at(0)
    })
    const chunks = stored(db, [
      ran("dm the rota is mine", { visibility: "dm" }),
      ran(" \n\t ", { id: "blank" }),
      chunkOf("gone the budget is fixed", { accountId: "acct-gone" }),
      ran("kept the budget is fixed")
    ])
    setAccountStatus(db, "acct-gone", "disconnected")

    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)

    expect(queue(db).map((row) => row.chunkId)).toEqual(["kept"])
  })

  test("queues a loaded workspace's chunks only when told to read loaded workspaces", () => {
    const { db } = openReadingBench()
    const [loaded] = stored(db, [chunkOf("loaded the budget is fixed", { accountId: ACCOUNT })])
    if (loaded === undefined) throw new Error("no chunk was stored")

    queueUnitForNotes(db, loaded, DUE, CORE_ONLY, VERSION)
    const unread = queue(db)
    queueUnitForNotes(db, loaded, DUE, { loadedWorkspaces: true }, VERSION)

    expect(unread).toEqual([])
    expect(queue(db)).toEqual([{ chunkId: "loaded", dueAt: at(0) }])
  })

  test("queues no chunk read as it is, and queues it again once its text changed", () => {
    const { db } = openReadingBench()
    const [chunk] = stored(db, [ran("keys are rotated every quarter")])
    if (chunk === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, chunk, ["Keys are rotated every quarter."]), undefined)

    queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    const whileRead = queue(db)
    writeChunk(db, ran("keys are rotated every month", { id: "keys" }))
    queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)

    expect(whileRead).toEqual([])
    expect(queue(db)).toEqual([{ chunkId: "keys", dueAt: at(0) }])
  })

  test("queues a chunk read by other instructions, as one it never read", () => {
    const { db } = openReadingBench()
    const [chunk] = stored(db, [ran("keys are rotated every quarter")])
    if (chunk === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, chunk, [], { version: "made-up-reading-1" }), undefined)

    queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)

    expect(queue(db)).toEqual([{ chunkId: "keys", dueAt: at(0) }])
  })

  test("starts a chunk that waits after failed tries again once its text changed: no try counted, room for a first reply", () => {
    const { db } = openReadingBench()
    const [chunk] = stored(db, [ran("keys are rotated every quarter")])
    if (chunk === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    queueLongReply(db, { chunkRowid: rowidOf(db, "keys"), textHash: chunk.textHash }, at(1))
    postponeReadings(db, [{ chunkRowid: rowidOf(db, "keys"), dueAt: at(8), failure: "unavailable" }], at(1))
    const tried = tries(db)

    writeChunk(db, ran("keys are rotated every month", { id: "keys" }))
    queueUnitForNotes(db, chunk, { dueAt: at(3), meetingDueAt: at(3) }, CORE_ONLY, VERSION)

    expect(tried).toEqual([{ chunkId: "keys", dueAt: at(8), longReply: 1, attempts: 1, lastError: "unavailable", failedAt: at(1) }])
    expect(tries(db)).toEqual([{ chunkId: "keys", dueAt: at(3), longReply: 0, attempts: 0, lastError: null, failedAt: null }])
  })

  test("leaves a chunk that waits as it is, its time and its tries, while its title and text are the same", () => {
    const { db } = openReadingBench()
    const [stretch] = stored(db, [chunkOf("we ship the beta in may", { accountId: MEETINGS_ACCOUNT, unitKind: "meeting" })])
    if (stretch === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, stretch, DUE, CORE_ONLY, VERSION)
    postponeReadings(db, [{ chunkRowid: rowidOf(db, "we"), dueAt: at(4), failure: "bad_request" }], at(1))
    const waited = tries(db)

    // Written again with only its time changed, as a cut that finds the same words in a newer version writes it.
    writeChunk(db, { ...stretch, ts: at(3) })
    queueUnitForNotes(db, stretch, { dueAt: at(5), meetingDueAt: at(6) }, CORE_ONLY, VERSION)

    expect(waited).toEqual([{ chunkId: "we", dueAt: at(4), longReply: 0, attempts: 1, lastError: "bad_request", failedAt: at(1) }])
    expect(tries(db)).toEqual(waited)
  })
})

describe("queueChunksOwedNotes", () => {
  test("queues the chunks owed a reading a page at a time, and says when no chunk follows", () => {
    const { db } = openReadingBench()
    const [keys, , rollout] = stored(db, [
      ran("keys are rotated every quarter"),
      ran("ENG-101 the limit is ten", { unitKind: "issue" }),
      ran("rollout starts on monday"),
      ran("lunch is pizza on friday")
    ])
    if (keys === undefined || rollout === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys), undefined)

    const first = queueChunksOwedNotes(db, { afterRowid: 0, limit: 3 }, DUE, CORE_ONLY, ANY_MODEL)
    const second = queueChunksOwedNotes(db, { afterRowid: first?.lastRowid ?? 0, limit: 3 }, DUE, CORE_ONLY, ANY_MODEL)
    const third = queueChunksOwedNotes(db, { afterRowid: second?.lastRowid ?? 0, limit: 3 }, DUE, CORE_ONLY, ANY_MODEL)

    expect(first).toEqual({ queued: 1, lastRowid: rowidOf(db, rollout.id) })
    expect(second).toEqual({ queued: 1, lastRowid: rowidOf(db, "lunch") })
    expect(third).toBeUndefined()
    expect(queue(db).map((row) => row.chunkId)).toEqual(["rollout", "lunch"])
  })

  test("leaves a chunk that waits where it is, and reads by the same rules as a unit's queueing", () => {
    const { db } = openReadingBench()
    const [keys] = stored(db, [ran("keys are rotated every quarter"), ran("dm the rota is mine", { visibility: "dm" })])
    stored(db, [chunkOf("loaded the budget is fixed", { accountId: ACCOUNT })])
    if (keys === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)

    const page = queueChunksOwedNotes(db, { afterRowid: 0, limit: 10 }, { dueAt: at(9), meetingDueAt: at(9) }, CORE_ONLY, ANY_MODEL)
    const loaded = queueChunksOwedNotes(
      db,
      { afterRowid: 0, limit: 10 },
      { dueAt: at(9), meetingDueAt: at(9) },
      { loadedWorkspaces: true },
      ANY_MODEL
    )

    expect(page?.queued).toBe(0)
    expect(loaded?.queued).toBe(1)
    expect(queue(db)).toEqual([
      { chunkId: "keys", dueAt: at(0) },
      { chunkId: "loaded", dueAt: at(9) }
    ])
  })
})

describe("which readings are current", () => {
  test("a chunk left unanswered by another model is owed a reading by the model now; one read by it, or by any model, is not", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday"), ran("rollout starts on monday")])
    const [keys, lunch, rollout] = chunks
    if (keys === undefined || lunch === undefined || rollout === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys, [], { outcome: "unanswered", model: "made-up-quoll-old" }), undefined)
    writeReading(db, readingOf(db, lunch, [], { model: "made-up-quoll-old" }), undefined)
    writeReading(db, readingOf(db, rollout, [], { outcome: "unanswered" }), undefined)
    const page = { afterRowid: 0, limit: 10 }

    const byAnyModel = queueChunksOwedNotes(db, page, DUE, CORE_ONLY, ANY_MODEL)
    const byThisModel = queueChunksOwedNotes(db, page, DUE, CORE_ONLY, { version: VERSION, model: MODEL })

    expect(byAnyModel?.queued).toBe(0)
    expect(byThisModel?.queued).toBe(1)
    expect(queue(db).map((row) => row.chunkId)).toEqual(["keys"])
  })

  test("a chunk read by other instructions is owed a reading, whatever came of it", () => {
    const { db } = openReadingBench()
    const [keys] = stored(db, [ran("keys are rotated every quarter")])
    if (keys === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys, ["Keys are rotated every quarter."], { version: "made-up-reading-1" }), undefined)

    expect(queueChunksOwedNotes(db, { afterRowid: 0, limit: 10 }, DUE, CORE_ONLY, ANY_MODEL)?.queued).toBe(1)
  })

  test("only a current reading is counted as read: by these instructions, and by the model now if it was left unanswered", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday"), ran("rollout starts on monday")])
    const [keys, lunch, rollout] = chunks
    if (keys === undefined || lunch === undefined || rollout === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys, ["Keys are rotated every quarter."]), undefined)
    writeReading(db, readingOf(db, lunch, ["Lunch is pizza on friday."], { version: "made-up-reading-1" }), undefined)
    writeReading(db, readingOf(db, rollout, [], { outcome: "unanswered", model: "made-up-quoll-old" }), undefined)

    expect(countReadings(db, { version: VERSION, model: MODEL }).read).toBe(1)
    expect(countReadings(db, ANY_MODEL).read).toBe(2)
  })
})

describe("dueReadings and nextReadingAt", () => {
  test("take the chunks that are due, the longest due first, at most so many, and leave those not due", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("rollout starts on monday"), ran("lunch is pizza on friday")])
    const [keys, rollout, lunch] = chunks
    if (keys === undefined || rollout === undefined || lunch === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, lunch, { dueAt: at(3), meetingDueAt: at(3) }, CORE_ONLY, VERSION)
    queueUnitForNotes(db, rollout, { dueAt: at(1), meetingDueAt: at(1) }, CORE_ONLY, VERSION)
    queueUnitForNotes(db, keys, { dueAt: at(1), meetingDueAt: at(1) }, CORE_ONLY, VERSION)

    const next = nextReadingAt(db)
    const one = dueReadings(db, { ...TAKE, now: at(2), limit: 1 })
    const rest = dueReadings(db, { ...TAKE, now: at(2) })

    expect(next).toBe(at(1))
    expect(one).toEqual([
      {
        chunkRowid: rowidOf(db, "keys"),
        chunkId: "keys",
        textHash: keys.textHash,
        title: "keys",
        text: keys.text,
        longReply: false,
        attempts: 0
      }
    ])
    expect(one.concat(rest).map((chunk) => chunk.chunkId)).toEqual(["keys", "keys", "rollout"])
    expect(queue(db).map((row) => row.chunkId)).toEqual(["keys", "rollout", "lunch"])
  })

  test("take a chunk off the queue that has since become a direct message, lost its text or whose account is on its way out", () => {
    const { db } = openReadingBench()
    connect(db, "acct-going")
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("rollout starts on monday"), ran("lunch is pizza on friday")])
    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    writeChunk(db, ran("keys are rotated every quarter", { visibility: "dm" }))
    writeChunk(db, ran("  ", { id: "rollout" }))
    setAccountStatus(db, RUN, "disconnected")

    expect(dueReadings(db, { ...TAKE, now: at(0) })).toEqual([])
    expect(queue(db)).toEqual([])
    expect(nextReadingAt(db)).toBeUndefined()
  })
})

describe("a try that needs room for a long reply, or failed", () => {
  test("a chunk left for a long reply is taken in a run of its own kind: at most so many, and no first try with it", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday"), ran("rollout starts on monday")])
    const [keys, lunch, rollout] = chunks
    if (keys === undefined || lunch === undefined || rollout === undefined) throw new Error("no chunk was stored")
    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    const left = [keys, lunch].map((chunk) => queueLongReply(db, { chunkRowid: rowidOf(db, chunk.id), textHash: chunk.textHash }, at(1)))
    const taken = (): { chunkId: string; longReply: boolean }[] =>
      dueReadings(db, { now: at(1), limit: 5, longLimit: 1 }).map(({ chunkId, longReply }) => ({ chunkId, longReply }))

    const first = taken()
    // Its text changed: it is queued anew, due after the two that wait for a long reply.
    writeChunk(db, ran("rollout starts on tuesday", { id: "rollout" }))
    queueUnitForNotes(db, rollout, { dueAt: at(2), meetingDueAt: at(2) }, CORE_ONLY, VERSION)
    const long = taken()

    expect(left).toEqual([true, true])
    expect(first).toEqual([{ chunkId: "rollout", longReply: false }])
    expect(long).toEqual([{ chunkId: "keys", longReply: true }])
  })

  test("no chunk is left for a long reply once it is no longer to be read as it was taken", () => {
    const { db } = openReadingBench()
    connect(db, "acct-going")
    const [keys, lunch] = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday", { accountId: "acct-going" })])
    if (keys === undefined || lunch === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)
    const taken = { chunkRowid: rowidOf(db, "keys"), textHash: keys.textHash }
    const going = { chunkRowid: rowidOf(db, "lunch"), textHash: lunch.textHash }
    writeChunk(db, ran("keys are rotated every month", { id: "keys" }))
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)
    setAccountStatus(db, "acct-going", "disconnected")

    expect([stillToRead(db, taken), stillToRead(db, going)]).toEqual([false, false])
    expect(queueLongReply(db, taken, at(1))).toBe(false)
    expect(tries(db).map(({ longReply }) => longReply)).toEqual([0])
  })

  test("a failed try is counted with its failure and time, puts the chunk off, and is told among the counts with the latest failure", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday"), ran("rollout starts on monday")])
    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    const [keys, lunch] = ["keys", "lunch"].map((id) => rowidOf(db, id))
    if (keys === undefined || lunch === undefined) throw new Error("no chunk was stored")

    postponeReadings(db, [{ chunkRowid: keys, dueAt: at(4), failure: "unavailable" }], at(1))
    postponeReadings(
      db,
      [
        { chunkRowid: keys, dueAt: at(6), failure: "rate_limited" },
        { chunkRowid: lunch, dueAt: at(5), failure: "bad_request" }
      ],
      at(2)
    )

    expect(tries(db)).toEqual([
      { chunkId: "rollout", dueAt: at(0), longReply: 0, attempts: 0, lastError: null, failedAt: null },
      { chunkId: "lunch", dueAt: at(5), longReply: 0, attempts: 1, lastError: "bad_request", failedAt: at(2) },
      { chunkId: "keys", dueAt: at(6), longReply: 0, attempts: 2, lastError: "rate_limited", failedAt: at(2) }
    ])
    expect(countReadings(db, { version: VERSION, model: MODEL })).toEqual({ read: 0, waiting: 3, failing: 2, failure: "bad_request" })
    expect(nextReadingAt(db)).toBe(at(0))
  })

  test("a rest puts off every chunk due before its end to then, and no later one; a restart makes every chunk that waits due at once", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday"), ran("rollout starts on monday")])
    for (const chunk of chunks) queueUnitForNotes(db, chunk, DUE, CORE_ONLY, VERSION)
    postponeReadings(db, [{ chunkRowid: rowidOf(db, "keys"), dueAt: at(2), failure: "unavailable" }], at(0))
    postponeReadings(db, [{ chunkRowid: rowidOf(db, "lunch"), dueAt: at(9), failure: "unavailable" }], at(0))

    restReadings(db, at(5))
    const rested = queue(db)
    const restarted = restartReadingWaits(db, at(1))

    expect(rested).toEqual([
      { chunkId: "keys", dueAt: at(5) },
      { chunkId: "rollout", dueAt: at(5) },
      { chunkId: "lunch", dueAt: at(9) }
    ])
    // The rest put off a chunk that never failed: it is due again as the failed ones are.
    expect(restarted).toBe(3)
    expect(queue(db)).toEqual([
      { chunkId: "keys", dueAt: at(1) },
      { chunkId: "lunch", dueAt: at(1) },
      { chunkId: "rollout", dueAt: at(1) }
    ])
  })
})

describe("writeReading and readReading", () => {
  test("store a reading with its notes in their order, take the chunk off the queue and count it", () => {
    const { db } = openReadingBench()
    const [keys] = stored(db, [ran("keys are rotated every quarter")])
    if (keys === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)
    const before = countReadings(db, { version: VERSION, model: MODEL })
    const notes = [
      { place: 0, side: "says" as const, text: "Keys are rotated every quarter.", textHash: "h1" },
      { place: 0, side: "answers" as const, text: "How often are keys rotated?", textHash: "h2" },
      { place: 1, side: "says" as const, text: "The rotation is done by Ines.", textHash: "h3" }
    ]

    const written = writeReading(db, { ...readingOf(db, keys), notes: [...notes].reverse() }, undefined)

    expect(before).toEqual({ read: 0, waiting: 1, failing: 0, failure: null })
    expect(written).toBe(true)
    expect(countReadings(db, { version: VERSION, model: MODEL })).toEqual({ read: 1, waiting: 0, failing: 0, failure: null })
    expect(readReading(db, "keys")).toEqual({
      textHash: keys.textHash,
      version: VERSION,
      model: MODEL,
      outcome: "read",
      settles: true,
      readAt: at(2),
      notes: notes.map(({ place, side, text }) => ({ place, side, text }))
    })
  })

  test("store a reading that found nothing, and one with no reply, as settling nothing", () => {
    const { db } = openReadingBench()
    const [keys, lunch] = stored(db, [ran("keys are rotated every quarter"), ran("lunch is pizza on friday")])
    if (keys === undefined || lunch === undefined) throw new Error("no chunk was stored")

    writeReading(db, readingOf(db, keys), undefined)
    writeReading(db, readingOf(db, lunch, [], { outcome: "unanswered" }), undefined)

    expect(
      [readReading(db, "keys"), readReading(db, "lunch")].map((reading) => [reading?.outcome, reading?.settles, reading?.notes])
    ).toEqual([
      ["read", false, []],
      ["unanswered", false, []]
    ])
    expect(readReading(db, "rollout")).toBeUndefined()
  })

  test("replace the chunk's reading and all its notes", () => {
    const { db } = openReadingBench()
    const [keys] = stored(db, [ran("keys are rotated every quarter")])
    if (keys === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys, ["Keys are rotated every quarter.", "Ines rotates them."]), undefined)

    writeReading(db, readingOf(db, keys, ["Keys rotate quarterly."], { readAt: at(4) }), undefined)

    expect(readReading(db, "keys")).toMatchObject({ readAt: at(4), notes: [{ place: 0, side: "says", text: "Keys rotate quarterly." }] })
    expect(readingRows(db)).toMatchObject({ chunk_reading: 1, chunk_note: 1 })
  })

  test("store nothing for a chunk whose text changed while it was read, which waits in the queue to be read as it is now", () => {
    const { db } = openReadingBench()
    const [keys] = stored(db, [ran("keys are rotated every quarter")])
    if (keys === undefined) throw new Error("no chunk was stored")
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)
    const reading = readingOf(db, keys, ["Keys are rotated every quarter."])
    writeChunk(db, ran("keys are rotated every month", { id: "keys" }))
    queueUnitForNotes(db, keys, DUE, CORE_ONLY, VERSION)

    expect(writeReading(db, reading, undefined)).toBe(false)
    expect(readReading(db, "keys")).toBeUndefined()
    expect(queue(db).map((row) => row.chunkId)).toEqual(["keys"])
  })

  test("store nothing for a chunk that is gone, a direct message, or of an account on its way out", () => {
    const { db } = openReadingBench()
    const [keys, rota, lunch] = stored(db, [
      ran("keys are rotated every quarter"),
      ran("rota is mine", { visibility: "dm" }),
      chunkOf("lunch is pizza on friday", { accountId: MEETINGS_ACCOUNT })
    ])
    if (keys === undefined || rota === undefined || lunch === undefined) throw new Error("no chunk was stored")
    const gone = { ...readingOf(db, keys), chunkRowid: 999 }
    setAccountStatus(db, MEETINGS_ACCOUNT, "disconnected")

    expect([gone, readingOf(db, rota), readingOf(db, lunch)].map((reading) => writeReading(db, reading, undefined))).toEqual([
      false,
      false,
      false
    ])
    expect(readingRows(db)).toMatchObject({ chunk_reading: 0, chunk_note: 0 })
  })
})

describe("tallyReadings", () => {
  test("counts the chunks read, those left unanswered and the notes, and nothing of a chunk that waits", () => {
    const { db } = openReadingBench()
    const [keys, lunch, rollout, standup] = stored(db, [
      ran("keys are rotated every quarter"),
      ran("lunch is pizza on friday"),
      ran("rollout starts on monday"),
      ran("standup moves to ten")
    ])
    if (keys === undefined || lunch === undefined || rollout === undefined || standup === undefined) throw new Error("no chunk was stored")
    const empty = tallyReadings(db)
    writeReading(db, readingOf(db, keys, ["Keys are rotated every quarter.", "Ines rotates them."]), undefined)
    writeReading(db, readingOf(db, lunch), undefined)
    writeReading(db, readingOf(db, rollout, [], { outcome: "unanswered" }), undefined)
    queueUnitForNotes(db, standup, DUE, CORE_ONLY, VERSION)

    expect(empty).toEqual({ read: 0, unanswered: 0, notes: 0 })
    expect(tallyReadings(db)).toEqual({ read: 2, unanswered: 1, notes: 2 })
  })
})

describe("chunkSettlements", () => {
  test("says a chunk settles something once its reading found a statement, and nothing once it found none; an item always settles", () => {
    const { db } = openReadingBench()
    const chunks = stored(db, [
      ran("keys are rotated every quarter"),
      ran("lunch is pizza on friday"),
      ran("rollout starts on monday"),
      ran("ENG-101 the limit is ten", { unitKind: "issue" }),
      ran("#14 the cap is five", { id: "pr", unitKind: "pull_request" }),
      ran("standup moves to ten")
    ])
    const [keys, lunch, rollout] = chunks
    if (keys === undefined || lunch === undefined || rollout === undefined) throw new Error("no chunk was stored")
    writeReading(db, readingOf(db, keys, ["Keys are rotated every quarter."]), undefined)
    writeReading(db, readingOf(db, lunch), undefined)
    writeReading(db, readingOf(db, rollout, [], { outcome: "unanswered" }), undefined)
    const rowids = chunks.map((chunk) => rowidOf(db, chunk.id))

    const settles = chunkSettlements(db, rowids)

    // Nothing is known of a chunk whose reading went unanswered, or that was not read.
    expect([...settles].sort(([a], [b]) => a - b)).toEqual([
      [rowidOf(db, "keys"), true],
      [rowidOf(db, "lunch"), false],
      [rowidOf(db, "ENG-101"), true],
      [rowidOf(db, "pr"), true]
    ])
    expect(chunkSettlements(db, [rowidOf(db, "lunch"), 999])).toEqual(new Map([[rowidOf(db, "lunch"), false]]))
  })
})

describe("meetingNoteRowids", () => {
  test("names the notes of the chunks cut from the meeting's lines, and none of another meeting's", () => {
    const { db } = openReadingBench()
    const [stretch, other] = stored(db, [
      chunkOf("we ship the beta in may", {
        id: "beta",
        accountId: MEETINGS_ACCOUNT,
        source: "meeting",
        unitKey: "meeting:m1:0",
        unitKind: "meeting"
      }),
      chunkOf("the venue is the loft", {
        id: "venue",
        accountId: MEETINGS_ACCOUNT,
        source: "meeting",
        unitKey: "meeting:m2:0",
        unitKind: "meeting"
      })
    ])
    if (stretch === undefined || other === undefined) throw new Error("no chunk was stored")
    const notes = readWith(db, undefined, stretch, ["The beta ships in May.", "The beta is the first release."])
    readWith(db, undefined, other, ["The venue is the loft."])

    expect(meetingNoteRowids(db, "m1")).toEqual(notes)
  })
})
