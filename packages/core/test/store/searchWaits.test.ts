import { describe, expect, test } from "vitest"
import { enqueue } from "../../src/ingest/jobs"
import {
  queueUnit,
  setAsideEmbeddings,
  setAsideNoteEmbeddings,
  writeChunk,
  type ChunkRow,
  type Db,
  type VectorIndex
} from "../../src/store"
import { recordJobFailure } from "../../src/store/jobs"
import { postponeReadings, queueUnitForNotes, writeReading } from "../../src/store/notes"
import { countSearchWaits, type SearchWaitScope } from "../../src/store/searchWaits"
import { chunkOf, openVectorBench, rowidOf, wordIndex } from "../index/support"
import { ACCOUNT, at, connect, OTHER_ACCOUNT, type Bench } from "../ingest/support"

const CUT = "derive"
const DUE = { dueAt: at(0), meetingDueAt: at(1) }
const EVERY_ACCOUNT = { loadedWorkspaces: true }

/** The scope of a core whose embedding model has this index and whose reading model reads, unless the test says otherwise. */
function scope(index: VectorIndex, more: Partial<SearchWaitScope> = {}): SearchWaitScope {
  return { cutKind: CUT, index: index.name, reads: true, mostReadingTries: 5, ...more }
}

/** Stores a chunk that waits for its vector and to be read. */
function waiting(db: Db, index: VectorIndex, chunk: ChunkRow): number {
  writeChunk(db, chunk)
  queueUnit(db, index, chunk, at(0))
  queueUnitForNotes(db, chunk, DUE, EVERY_ACCOUNT, "find-2")
  return rowidOf(db, chunk.id)
}

/** Asks for the cut of one of an account's units, as a read that stored one of its items does. */
function cutAsked(bench: Bench, accountId: string, unitKey: string): void {
  enqueue(bench, { kind: CUT, key: JSON.stringify([accountId, "gdrive", unitKey]), payload: { accountId, source: "gdrive", unitKey } })
}

describe("what of an account waits to be searchable", () => {
  test("counts its units to cut, its chunks and notes that wait for a vector, and its chunks that wait to be read", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const keys = waiting(bench.db, index, chunkOf("keys are rotated every quarter"))
    waiting(bench.db, index, chunkOf("rollout starts on monday"))
    // Read, with two notes that wait for their vectors: the chunk no longer waits to be read.
    const notes = [0, 1].map((place) => ({ place, side: "says" as const, text: `note ${place}`, textHash: `hash ${place}` }))
    const reading = { chunkRowid: keys, textHash: chunkOf("keys are rotated every quarter").textHash, version: "find-2", model: "m" }
    writeReading(bench.db, { ...reading, outcome: "read", notes, readAt: at(0) }, index)
    cutAsked(bench, ACCOUNT, "doc:lunch")
    cutAsked(bench, ACCOUNT, "doc:retro")

    expect(countSearchWaits(bench.db, ACCOUNT, scope(index))).toEqual({ cuts: 2, chunks: 2, vectors: 4, readings: 1 })
  })

  // A reading makes notes that each wait for a vector: counted in them, the work would grow as it is done.
  test("counts a chunk once while it waits to be searchable, as its reading becomes notes that wait for their vectors", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const chunk = chunkOf("keys are rotated every quarter")
    const rowid = waiting(bench.db, index, chunk)
    const before = countSearchWaits(bench.db, ACCOUNT, scope(index)).chunks
    const notes = [0, 1, 2].map((place) => ({ place, side: "says" as const, text: `note ${place}`, textHash: `hash ${place}` }))
    const reading = {
      chunkRowid: rowid,
      textHash: chunk.textHash,
      version: "find-2",
      model: "m",
      outcome: "read" as const,
      notes,
      readAt: at(0)
    }
    writeReading(bench.db, reading, index)

    expect([before, countSearchWaits(bench.db, ACCOUNT, scope(index)).chunks]).toEqual([1, 1])
  })

  test("counts nothing of another account's, and no cut that failed for good", () => {
    const bench = openVectorBench()
    connect(bench.db, OTHER_ACCOUNT)
    const index = wordIndex(bench.db)
    waiting(bench.db, index, chunkOf("lunch is pizza on friday", { accountId: OTHER_ACCOUNT }))
    cutAsked(bench, OTHER_ACCOUNT, "doc:lunch")
    cutAsked(bench, ACCOUNT, "doc:retro")
    const own = bench.db.all<{ id: string }>("SELECT id FROM job WHERE kind = ? AND key LIKE ?", CUT, `["${ACCOUNT}"%`)
    for (const { id } of own) recordJobFailure(bench.db, id, { attempts: 5, error: "made_up", runAt: null, at: at(1) })

    expect(own).toHaveLength(1)
    expect(countSearchWaits(bench.db, ACCOUNT, scope(index))).toEqual({ cuts: 0, chunks: 0, vectors: 0, readings: 0 })
    expect(countSearchWaits(bench.db, OTHER_ACCOUNT, scope(index))).toEqual({ cuts: 1, chunks: 1, vectors: 1, readings: 1 })
  })

  test("counts a chunk after its fourth failed try at a reading, and none set aside after its fifth", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const rowid = waiting(bench.db, index, chunkOf("keys are rotated every quarter"))
    const failed = (): void => postponeReadings(bench.db, [{ chunkRowid: rowid, dueAt: at(2), failure: "timeout" }], at(1))
    for (let tries = 0; tries < 4; tries += 1) failed()
    const afterFour = countSearchWaits(bench.db, ACCOUNT, scope(index, { index: null }))

    failed()

    expect([afterFour, countSearchWaits(bench.db, ACCOUNT, scope(index, { index: null }))]).toEqual([
      { cuts: 0, chunks: 1, vectors: 0, readings: 1 },
      { cuts: 0, chunks: 0, vectors: 0, readings: 0 }
    ])
  })

  test("counts no chunk and no note whose text the embedding model refused", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const chunk = chunkOf("keys are rotated every quarter")
    const keys = waiting(bench.db, index, chunk)
    const reading = { chunkRowid: keys, textHash: chunk.textHash, version: "find-2", model: "m", outcome: "read" as const, readAt: at(0) }
    writeReading(bench.db, { ...reading, notes: [{ place: 0, side: "says", text: "a note", textHash: "its hash" }] }, index)
    const before = countSearchWaits(bench.db, ACCOUNT, scope(index))
    const noteRowid = bench.db.get<{ rowid: number }>("SELECT rowid FROM chunk_note")?.rowid ?? -1

    setAsideEmbeddings(bench.db, index, [{ chunkRowid: keys, textHash: chunk.textHash }], "bad_request")
    setAsideNoteEmbeddings(bench.db, index, [{ noteRowid, textHash: "its hash" }], "bad_request")

    expect(before).toEqual({ cuts: 0, chunks: 1, vectors: 2, readings: 0 })
    expect(countSearchWaits(bench.db, ACCOUNT, scope(index))).toEqual({ cuts: 0, chunks: 0, vectors: 0, readings: 0 })
  })

  test("counts no vector while no index is in use or for another index, and no reading while no model reads", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    waiting(bench.db, index, chunkOf("keys are rotated every quarter"))
    const other = wordIndex(bench.db, { model: "word-hash-2", dimensions: 64 })

    expect([
      countSearchWaits(bench.db, ACCOUNT, scope(index, { index: null })),
      countSearchWaits(bench.db, ACCOUNT, scope(other)),
      countSearchWaits(bench.db, ACCOUNT, scope(index, { reads: false }))
    ]).toEqual([
      { cuts: 0, chunks: 1, vectors: 0, readings: 1 },
      { cuts: 0, chunks: 1, vectors: 0, readings: 1 },
      { cuts: 0, chunks: 1, vectors: 1, readings: 0 }
    ])
  })
})
