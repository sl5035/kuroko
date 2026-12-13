import fs from "node:fs"
import { describe, expect, test } from "vitest"
import {
  correctVectorTimes,
  countNoteVectors,
  deleteAccountRows,
  deleteChunksFrom,
  deleteChunksNaming,
  dueEmbeddings,
  dueNoteEmbeddings,
  ensureNoteVectorTables,
  nextEmbeddingAt,
  notesTable,
  openDatabase,
  openStore,
  postponeEmbeddings,
  postponeNoteEmbeddings,
  queueNoteEmbeddings,
  queueUnembeddedNotes,
  queueUnit,
  removeIndexPart,
  removeOrphanVectors,
  removeReadings,
  setAccountStatus,
  signBits,
  vectorBytes,
  writeChunk,
  writeNoteVectors,
  type ChunkRow,
  type Db,
  type VectorIndex
} from "../../src/store"
import { readReading, writeReading } from "../../src/store/notes"
import { MemoryLogger } from "../../src/testing/index"
import {
  chunkOf,
  embedded,
  noteVectorRows,
  noteVectorTimes,
  openVectorBench,
  readingRows,
  readWith,
  rowidOf,
  storedVectors,
  WORD_MODEL,
  wordIndex,
  wordVector
} from "../index/support"
import { ACCOUNT, at, connect, OTHER_ACCOUNT, type Bench } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { closing } from "./support"

const OTHER_MODEL = { model: "word-hash-2", dimensions: 64 }
const START_KEY = "20261010090000000"
const KEYS = chunkOf("keys are rotated every quarter")
const LUNCH = chunkOf("lunch is pizza on friday")
const ROLLOUT = chunkOf("rollout starts on monday")
const NO_READINGS = { chunk_reading: 0, chunk_note: 0, note_queue: 0, note_embedding: 0, note_embed_queue: 0 }

/** The same database opened anew, with the vector extension or, given null, without it. */
function reopened(bench: Bench, vecExtensionPath?: null): Db {
  bench.db.close()
  return closing(openDatabase({ file: bench.db.file, vecExtensionPath, logger: bench.logger }))
}

function tableExists(db: Db, name: string): boolean {
  return db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined
}

/** A chunk with its vector, read with these sentences as notes, each with its vector too. */
function embeddedAndRead(db: Db, index: VectorIndex, chunk: ChunkRow, sentences: string[]): number[] {
  embedded(db, index, chunk)
  return readWith(db, index, chunk, sentences)
}

/** Stores a chunk and a reading of it whose notes wait for their vectors, and returns the notes' rows. */
function readUnembedded(db: Db, index: VectorIndex, chunk: ChunkRow, sentences: string[], readAt = at(0)): number[] {
  writeChunk(db, chunk)
  const chunkRowid = rowidOf(db, chunk.id)
  const notes = sentences.map((text, place) => ({ place, side: "says" as const, text, textHash: `hash of ${text}` }))
  const reading = { chunkRowid, textHash: chunk.textHash, version: "find-1", model: "made-up-quoll-mini", outcome: "read" as const }
  writeReading(db, { ...reading, notes, readAt }, index)
  return db
    .all<{ rowid: number }>("SELECT rowid FROM chunk_note WHERE chunk_rowid = ? ORDER BY place", chunkRowid)
    .map((note) => note.rowid)
}

describe("the tables of notes' vectors", () => {
  test("are made with an index, beside its own two", () => {
    const { db } = openVectorBench()

    const index = wordIndex(db)

    expect(
      [index.name, `${index.name}_full`, notesTable(index.name), `${notesTable(index.name)}_full`].map((name) => tableExists(db, name))
    ).toEqual([true, true, true, true])
  })

  test("are made for an index that lacks them when the store opens, and nothing is made without the vector extension", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const notes = notesTable(index.name)
    bench.db.exec(`DROP TABLE ${notes}; DROP TABLE ${notes}_full`)
    const withoutExtension = reopened(bench, null)
    ensureNoteVectorTables(withoutExtension)
    const madeWithout = tableExists(withoutExtension, notes)
    withoutExtension.close()

    const db = closing(
      openStore({ paths: { ...ownTempHome().paths, dbFile: bench.db.file }, clock: bench.clock, logger: new MemoryLogger() })
    )

    expect(madeWithout).toBe(false)
    expect([tableExists(db, notes), tableExists(db, `${notes}_full`)]).toEqual([true, true])
  })
})

describe("a note's way to its vector", () => {
  test("a reading queues its notes for the index, which are taken in order and stored with their chunk's source and time", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const notes = readUnembedded(db, index, chunkOf("keys are rotated every quarter", { ts: at(30) }), [
      "Keys rotate quarterly.",
      "Ines rotates."
    ])
    const waiting = countNoteVectors(db, index)

    const due = dueNoteEmbeddings(db, index, { now: at(0), limit: 10 })
    const written = writeNoteVectors(
      db,
      index,
      due.map(({ noteRowid, textHash, text }) => ({ noteRowid, textHash, vector: wordVector(text) })),
      at(1)
    )

    expect(waiting).toEqual({ embedded: 0, waiting: 2 })
    expect(due).toEqual([
      { noteRowid: notes[0], textHash: "hash of Keys rotate quarterly.", attempts: 0, text: "Keys rotate quarterly." },
      { noteRowid: notes[1], textHash: "hash of Ines rotates.", attempts: 0, text: "Ines rotates." }
    ])
    expect(written).toBe(2)
    expect(countNoteVectors(db, index)).toEqual({ embedded: 2, waiting: 0 })
    expect(db.all(`SELECT rowid, source, CAST(ts AS TEXT) AS ts FROM ${notesTable(index.name)} ORDER BY rowid`)).toEqual(
      notes.map((rowid) => ({ rowid, source: "gdrive", ts: "20261010093000000" }))
    )
    expect(noteVectorRows(db, index)).toEqual({ scanned: notes, whole: notes })
  })

  test("a reading that found nothing queues nothing, and a note already embedded is not queued again", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    readUnembedded(db, index, LUNCH, [])
    const [note] = embeddedAndRead(db, index, KEYS, ["Keys rotate quarterly."])

    queueNoteEmbeddings(db, index, [rowidOf(db, "keys"), rowidOf(db, "lunch")], at(5))

    expect(note).toBeDefined()
    expect(countNoteVectors(db, index)).toEqual({ embedded: 1, waiting: 0 })
  })

  test("no vector is stored for a note that is gone, of other text, or whose chunk's account is on its way out", () => {
    const { db } = openVectorBench()
    connect(db, OTHER_ACCOUNT)
    const index = wordIndex(db)
    const [kept] = readUnembedded(db, index, KEYS, ["Keys rotate quarterly."])
    const [going] = readUnembedded(db, index, chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT }), [
      "Herons are counted."
    ])
    if (kept === undefined || going === undefined) throw new Error("no note was stored")
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")
    const vector = wordVector("anything")

    const written = writeNoteVectors(
      db,
      index,
      [
        { noteRowid: 999, textHash: "hash of Keys rotate quarterly.", vector },
        { noteRowid: kept, textHash: "hash of another sentence", vector },
        { noteRowid: going, textHash: "hash of Herons are counted.", vector }
      ],
      at(1)
    )

    expect(written).toBe(0)
    expect(noteVectorRows(db, index)).toEqual({ scanned: [], whole: [] })
  })

  test("a note of an account on its way out is dropped from the queue, and the others are taken", () => {
    const { db } = openVectorBench()
    connect(db, OTHER_ACCOUNT)
    const index = wordIndex(db)
    readUnembedded(db, index, chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT }), ["Herons are counted."])
    const [kept] = readUnembedded(db, index, KEYS, ["Keys rotate quarterly."])
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    const due = dueNoteEmbeddings(db, index, { now: at(0), limit: 10 })

    expect(due.map((note) => note.noteRowid)).toEqual([kept])
    expect(countNoteVectors(db, index)).toEqual({ embedded: 0, waiting: 1 })
  })

  test("a failure puts the note off, and while any chunk or note of the index is put off, neither queue gives anything", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const [note] = readUnembedded(db, index, KEYS, ["Keys rotate quarterly."])
    writeChunk(db, LUNCH)
    queueUnit(db, index, LUNCH, at(0))
    if (note === undefined) throw new Error("no note was stored")

    postponeNoteEmbeddings(db, index, [{ noteRowid: note, nextAt: at(10) }], "timeout")
    const whileNoteRests = {
      chunks: dueEmbeddings(db, index, { now: at(9), limit: 10 }).length,
      notes: dueNoteEmbeddings(db, index, { now: at(9), limit: 10 }).length,
      next: nextEmbeddingAt(db, index)
    }
    const afterRest = dueNoteEmbeddings(db, index, { now: at(10), limit: 10 })
    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "lunch"), nextAt: at(20) }], "timeout")
    const whileChunkRests = dueNoteEmbeddings(db, index, { now: at(19), limit: 10 })

    expect(whileNoteRests).toEqual({ chunks: 0, notes: 0, next: at(10) })
    expect(afterRest.map(({ noteRowid, attempts }) => ({ noteRowid, attempts }))).toEqual([{ noteRowid: note, attempts: 1 }])
    expect(db.get("SELECT last_error AS lastError FROM note_embed_queue")).toEqual({ lastError: "timeout" })
    expect(whileChunkRests).toEqual([])
    expect(nextEmbeddingAt(db, index)).toBe(at(20))
  })

  test("the notes an index holds no vector of are queued a page at a time, and the pass says when no note follows", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    embeddedAndRead(db, index, KEYS, ["Keys rotate quarterly."])
    const other = wordIndex(db, OTHER_MODEL)
    writeChunk(db, LUNCH)
    readWith(db, undefined, LUNCH, ["Lunch is pizza.", "Lunch is on Friday."])

    const first = queueUnembeddedNotes(db, other, { afterRowid: 0, limit: 2 }, at(3))
    const second = queueUnembeddedNotes(db, other, { afterRowid: first?.lastRowid ?? 0, limit: 2 }, at(3))
    const third = queueUnembeddedNotes(db, other, { afterRowid: second?.lastRowid ?? 0, limit: 2 }, at(3))
    const ofIndex = queueUnembeddedNotes(db, index, { afterRowid: 0, limit: 10 }, at(3))

    expect([first?.queued, second?.queued, third]).toEqual([2, 1, undefined])
    expect([countNoteVectors(db, other), countNoteVectors(db, index)]).toEqual([
      { embedded: 0, waiting: 3 },
      { embedded: 1, waiting: 2 }
    ])
    expect(ofIndex?.queued).toBe(2)
  })
})

describe("a note's vector goes", () => {
  /** A bench in which three chunks of one account and one of another each have notes with vectors in two indexes. */
  function twoAccounts() {
    const { db } = openVectorBench()
    connect(db, OTHER_ACCOUNT)
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const herons = chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT })
    const own = [
      embeddedAndRead(db, index, KEYS, ["Keys rotate quarterly.", "Ines rotates keys."]),
      embeddedAndRead(db, index, LUNCH, ["Lunch is pizza."]),
      embeddedAndRead(db, index, ROLLOUT, ["Rollout starts Monday."])
    ].flat()
    const kept = embeddedAndRead(db, index, herons, ["Herons are counted in spring."])
    queueUnembeddedNotes(db, other, { afterRowid: 0, limit: 100 }, at(0))
    const due = dueNoteEmbeddings(db, other, { now: at(0), limit: 100 })
    writeNoteVectors(
      db,
      other,
      due.map(({ noteRowid, textHash, text }) => ({ noteRowid, textHash, vector: wordVector(text, OTHER_MODEL.dimensions) })),
      at(0)
    )
    return { db, index, other, own, kept }
  }

  test("with its chunk when a unit's chunks are deleted, from every index, and every other chunk's notes keep theirs", () => {
    const { db, index, other, own, kept } = twoAccounts()

    expect(deleteChunksFrom(db, KEYS, 0)).toBe(1)

    const left = [...own.slice(2), ...kept]
    expect([noteVectorRows(db, index), noteVectorRows(db, other)]).toEqual([
      { scanned: left, whole: left },
      { scanned: left, whole: left }
    ])
    expect(readReading(db, "keys")).toBeUndefined()
    expect(readingRows(db)).toMatchObject({ chunk_reading: 3, chunk_note: 3, note_embedding: 6 })
    expect(removeOrphanVectors(db)).toBe(0)
  })

  test("with its chunk when a removed object takes the chunks that name it", () => {
    const { db, index, own, kept } = twoAccounts()
    const named = { ...LUNCH, spans: [{ objectId: "m1", eventSeq: 1, start: 0, end: 5 }] }
    writeChunk(db, named)

    expect(deleteChunksNaming(db, { accountId: ACCOUNT, source: "gdrive", objectId: "m1" })).toEqual(["doc:lunch"])

    const left = [...own.slice(0, 2), ...own.slice(3), ...kept]
    expect(noteVectorRows(db, index)).toEqual({ scanned: left, whole: left })
    expect(readReading(db, "lunch")).toBeUndefined()
    expect(removeOrphanVectors(db)).toBe(0)
  })

  test("with its chunk in each step of an account's removal, and the other account's notes keep theirs", () => {
    const { db, index, other, own, kept } = twoAccounts()

    expect(deleteAccountRows(db, ACCOUNT, "chunk", { rows: 2 })).toBe(2)
    const afterAStep = noteVectorRows(db, index)
    expect(deleteAccountRows(db, ACCOUNT, "chunk", { rows: 8 })).toBe(1)

    expect(afterAStep).toEqual({ scanned: [...own.slice(3), ...kept], whole: [...own.slice(3), ...kept] })
    expect([noteVectorRows(db, index), noteVectorRows(db, other)]).toEqual([
      { scanned: kept, whole: kept },
      { scanned: kept, whole: kept }
    ])
    expect(readingRows(db)).toMatchObject({ chunk_reading: 1, chunk_note: 1, note_embedding: 2 })
    expect(removeOrphanVectors(db)).toBe(0)
  })

  test("not at all when the step of an account's removal that would take it is rolled back", () => {
    const { db, index, own, kept } = twoAccounts()

    expect(() =>
      db.transaction(() => {
        deleteAccountRows(db, ACCOUNT, "chunk", { rows: 8 })
        throw new Error("the rest of the step failed")
      })
    ).toThrow("the rest of the step failed")

    expect(noteVectorRows(db, index)).toEqual({ scanned: [...own, ...kept], whole: [...own, ...kept] })
  })

  test("with its reading when its chunk's text changes, and the chunk's other vectors take a new time with its notes' when only that changes", () => {
    const { db, index, own, kept } = twoAccounts()

    writeChunk(db, chunkOf("keys are rotated every month", { id: "keys" }))
    writeChunk(db, { ...LUNCH, metaHash: "another-meta-hash", ts: at(45) })

    const left = [...own.slice(2), ...kept]
    expect(noteVectorRows(db, index)).toEqual({ scanned: left, whole: left })
    expect(readReading(db, "keys")).toBeUndefined()
    expect(readReading(db, "lunch")?.notes).toEqual([{ place: 0, side: "says", text: "Lunch is pizza." }])
    expect(noteVectorTimes(db, index).filter((note) => note.rowid === own[2])).toEqual([{ rowid: own[2], ts: "20261010094500000" }])
    expect(storedVectors(db, index).find((vector) => vector.rowid === rowidOf(db, "lunch"))?.ts).toBe("20261010094500000")
  })

  test("with its reading when the reading is removed, and the chunk keeps its own vector", () => {
    const { db, index, own, kept } = twoAccounts()

    removeReadings(db, [rowidOf(db, "keys"), rowidOf(db, "lunch")])

    const left = [...own.slice(3), ...kept]
    expect(noteVectorRows(db, index)).toEqual({ scanned: left, whole: left })
    expect([readReading(db, "keys"), readReading(db, "lunch")]).toEqual([undefined, undefined])
    expect(storedVectors(db, index)).toHaveLength(4)
  })

  test("at the next start, when its chunk was deleted while the vector extension was not loaded", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const notes = embeddedAndRead(bench.db, index, KEYS, ["Keys rotate quarterly.", "Ines rotates keys."])
    const lunch = embeddedAndRead(bench.db, index, LUNCH, ["Lunch is pizza."])

    deleteChunksFrom(reopened(bench, null), KEYS, 0)

    const db = reopened(bench)
    const left = noteVectorRows(db, index)
    expect(removeOrphanVectors(db)).toBe(3)
    expect(left).toEqual({ scanned: [...notes, ...lunch], whole: [...notes, ...lunch] })
    expect(noteVectorRows(db, index)).toEqual({ scanned: lunch, whole: lunch })
    expect(readingRows(db)).toMatchObject({ chunk_reading: 1, chunk_note: 1, note_embedding: 1 })
  })

  test("takes its chunk's time at the next start, when the chunk took another while the vector extension was not loaded", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const notes = embeddedAndRead(bench.db, index, KEYS, ["Keys rotate quarterly.", "Ines rotates keys."])
    const lunch = embeddedAndRead(bench.db, index, LUNCH, ["Lunch is pizza."])
    writeChunk(reopened(bench, null), { ...KEYS, metaHash: "another-meta-hash", ts: at(45) })
    const db = reopened(bench)
    const left = noteVectorTimes(db, index)

    const corrected = correctVectorTimes(db)

    expect(left.map((note) => note.ts)).toEqual([START_KEY, START_KEY, START_KEY])
    expect(corrected).toBe(3)
    expect(noteVectorTimes(db, index)).toEqual([
      ...notes.map((rowid) => ({ rowid, ts: "20261010094500000" })),
      ...lunch.map((rowid) => ({ rowid, ts: START_KEY }))
    ])
    expect(correctVectorTimes(db)).toBe(0)
  })

  test("with its index, after the chunks' queue and vectors, so many rows at a time", () => {
    const { db, index, other, own, kept } = twoAccounts()
    readUnembedded(db, index, chunkOf("budget for the quarter"), ["The budget is fixed."])
    const keptElsewhere = noteVectorRows(db, other)

    const afterEachPart = []
    while (afterEachPart.length < 20 && !removeIndexPart(db, index, 3)) {
      afterEachPart.push({ ...countNoteVectors(db, index), ...noteVectorRows(db, index) })
    }

    const all = [...own, ...kept]
    const whole = { embedded: 5, waiting: 0, scanned: all, whole: all }
    // The note that waited goes first; then the chunks' four vectors, three at a time; then the notes' five.
    expect(afterEachPart).toEqual([
      whole,
      whole,
      whole,
      { embedded: 2, waiting: 0, scanned: all.slice(3), whole: all.slice(3) },
      { embedded: 0, waiting: 0, scanned: [], whole: [] }
    ])
    expect([tableExists(db, notesTable(index.name)), tableExists(db, `${notesTable(index.name)}_full`)]).toEqual([false, false])
    expect(noteVectorRows(db, other)).toEqual(keptElsewhere)
    expect(readingRows(db)).toMatchObject({ chunk_note: 6, note_embedding: 5, note_embed_queue: 0 })
  })
})

describe("what a note's vector leaves on disk", () => {
  // No other vector here holds a run of these numbers, nor the bits of their signs.
  const TELLTALE = Float32Array.from({ length: WORD_MODEL.dimensions }, (_, n) => Math.sin(n * n + 1))
  const TRACES = [vectorBytes(TELLTALE).slice(0, 64), signBits(TELLTALE)]
  const SENTENCE = "Quokka keys rotate on the ninth."

  /** How many of the telltale vector's traces, and of its note's sentence, the database file holds once all has reached it. */
  function tracesOnDisk(db: Db): number {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const file = fs.readFileSync(db.file)
    return [...TRACES.map((trace) => Buffer.from(trace)), Buffer.from(SENTENCE)].filter((trace) => file.includes(trace)).length
  }

  /** A bench whose index holds a few notes' vectors, one of them the telltale one, as the vector of a note of the keys' chunk. */
  function withTelltale() {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    for (const chunk of [LUNCH, ROLLOUT]) embeddedAndRead(bench.db, index, chunk, [`${chunk.text} is settled.`])
    embedded(bench.db, index, KEYS)
    readWith(bench.db, index, KEYS, [SENTENCE], [TELLTALE])
    return { ...bench, index }
  }

  test("nothing, once its chunk is deleted", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    deleteChunksFrom(db, KEYS, 0)

    expect(before).toBe(3)
    expect(tracesOnDisk(db)).toBe(0)
    expect(noteVectorRows(db, index).scanned).toHaveLength(2)
  })

  test("nothing, once its chunk says something else", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    writeChunk(db, chunkOf("keys are rotated every month", { id: "keys" }))

    expect(before).toBe(3)
    expect(tracesOnDisk(db)).toBe(0)
    expect(noteVectorRows(db, index).scanned).toHaveLength(2)
  })

  test("nothing of the vector, once its index is taken away", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    while (!removeIndexPart(db, index, 3));

    expect(before).toBe(3)
    expect(tracesOnDisk(db)).toBe(1)
    expect(tableExists(db, notesTable(index.name))).toBe(false)
  })

  test("nothing, once the chunk is read again", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    readWith(db, index, KEYS, ["Keys rotate."])

    expect(before).toBe(3)
    expect(tracesOnDisk(db)).toBe(0)
    expect(readingRows(db)).toEqual({ ...NO_READINGS, chunk_reading: 3, chunk_note: 3, note_embedding: 3 })
  })
})
