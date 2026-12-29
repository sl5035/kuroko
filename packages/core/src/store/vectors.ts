import { KurokoError } from "../platform/errors"
import type { UnitRef } from "./chunks"
import type { Db } from "./database"

/** An embedding model at one size of vector. */
export interface EmbeddingModel {
  model: string
  dimensions: number
}

/** The vectors of one embedding model at one size. Vectors of different models cannot be compared, so each has an index of its own. */
export interface VectorIndex extends EmbeddingModel {
  /** The table that holds what a search scans; the whole vectors lie in a second one, named after it. */
  name: string
}

/** A chunk that waits for its vector, with what its embedding text is made of. */
export interface DueEmbedding {
  chunkRowid: number
  /** The hash of the title and text the chunk had when it was taken from the queue. */
  textHash: string
  /** How often embedding the chunk has failed so far. */
  attempts: number
  title: string
  text: string
}

export interface NewVector {
  chunkRowid: number
  /** The hash of the title and text the vector was made from. */
  textHash: string
  vector: Float32Array
}

/** A note that waits for its vector, with the sentence it is embedded as. */
export interface DueNoteEmbedding {
  noteRowid: number
  textHash: string
  /** How often embedding the note has failed so far. */
  attempts: number
  text: string
}

export interface NewNoteVector {
  noteRowid: number
  /** The hash of the sentence the vector was made from. */
  textHash: string
  vector: Float32Array
}

export interface VectorCounts {
  /** Chunks, or notes, whose vector the index holds. */
  embedded: number
  /** Chunks, or notes, in the queue for the index. */
  waiting: number
}

const INDEX_COLUMNS = "name, model, dimensions"
// The whole vectors lie eight to a block: a search reads back a hundred of them one at a time, and a block is read from its start.
const FULL_VECTORS_PER_BLOCK = 8
// The sign bits lie 64 to a block: a first pass scans a block once for each row it keeps of it, up to the block's size, so one that
// keeps thousands takes four times as long over blocks of 1,024, the extension's own size.
const SIGN_BITS_PER_BLOCK = 64
const TIME_DIGITS = 17
// The accounts whose removal was asked for: nothing of theirs is sent to a model, and their chunks are on their way out.
const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"
const CURRENT_VECTOR = "SELECT 1 FROM chunk_embedding e WHERE e.chunk_rowid = c.rowid AND e.index_name = ?1 AND e.text_hash = c.text_hash"
const CURRENT_NOTE_VECTOR = "SELECT 1 FROM note_embedding e WHERE e.note_rowid = n.rowid AND e.index_name = ?1"
// The time of a chunk or a note whose text the model refused. It keeps its row, so that no pass over what has no vector queues it again.
const SET_ASIDE_AT = "9999-12-31T23:59:59.999Z"
/** Whether a row of the queue of chunks or of notes waits for its vector: one that was set aside waits for nothing. */
export const WAITS_FOR_VECTOR = `next_at < '${SET_ASIDE_AT}'`
// Whether a chunk or a note of the index `?1` is put off past the time `?2`: the provider is then left alone, for both queues.
const QUEUE_RESTS = `EXISTS (SELECT 1 FROM embed_queue WHERE index_name = ?1 AND next_at > ?2 AND ${WAITS_FOR_VECTOR})
  OR EXISTS (SELECT 1 FROM note_embed_queue WHERE index_name = ?1 AND next_at > ?2 AND ${WAITS_FOR_VECTOR})`
// What `timeKey` gives the time of a chunk `c`, worked out by the database: every stored time has the one fixed form.
const CHUNK_TIME_KEY = "CAST(replace(replace(replace(replace(replace(c.ts, '-', ''), 'T', ''), ':', ''), '.', ''), 'Z', '') AS INTEGER)"

/** The index of an embedding model's vectors, or undefined when none was ever made for it. */
export function findVectorIndex(db: Db, { model, dimensions }: EmbeddingModel): VectorIndex | undefined {
  return db.get<VectorIndex>(`SELECT ${INDEX_COLUMNS} FROM vector_index WHERE model = ? AND dimensions = ?`, model, dimensions)
}

/**
 * The index of an embedding model's vectors, made when it is missing: one table of sign bits, kept apart by source and with
 * each chunk's time, which a search scans, and one of the whole vectors. Undefined without the vector extension.
 */
export function ensureVectorIndex(db: Db, embedding: EmbeddingModel, at: string): VectorIndex | undefined {
  if (!db.vectorSearch) return undefined
  const existing = findVectorIndex(db, embedding)
  if (existing !== undefined) return existing
  const { model, dimensions } = embedding
  // The size is written into the tables' definitions, where nothing can be bound.
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) throw new KurokoError(`dimensions = ${dimensions} is not a whole number above 0`)
  return db.transaction(() => {
    const name = freeIndexName(db, embedding)
    createVectorTables(db, name, dimensions, "")
    createVectorTables(db, notesTable(name), dimensions, "")
    db.run("INSERT INTO vector_index (name, model, dimensions, created_at) VALUES (?, ?, ?, ?)", name, model, dimensions, at)
    return { name, model, dimensions }
  })
}

/**
 * Makes the tables of notes' vectors of every index that lacks them: an index made before notes were read has none. For an open of
 * the store, after its migrations; without the vector extension nothing can be made, and nothing is.
 */
export function ensureNoteVectorTables(db: Db): void {
  if (!db.vectorSearch) return
  for (const { name, dimensions } of db.all<VectorIndex>(`SELECT ${INDEX_COLUMNS} FROM vector_index`)) {
    createVectorTables(db, notesTable(name), dimensions, "IF NOT EXISTS")
  }
}

/**
 * Lays out anew, keeping every row, each table of sign bits that an older build made with blocks of another size. For an open of the
 * store, after the tables of notes' vectors are made. Returns how many rows were laid out anew.
 */
export function layOutSignBits(db: Db): number {
  if (!db.vectorSearch) return 0
  let rows = 0
  for (const { name, dimensions } of db.all<VectorIndex>(`SELECT ${INDEX_COLUMNS} FROM vector_index`)) {
    for (const table of [name, notesTable(name)]) rows += layOutAnew(db, table, dimensions)
  }
  return rows
}

function layOutAnew(db: Db, table: string, dimensions: number): number {
  const made = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = ?", table)
  if (made === undefined || /\bchunk_size=(\d+)/.exec(made.sql)?.[1] === String(SIGN_BITS_PER_BLOCK)) return 0
  return db.transaction(() => {
    db.exec(`CREATE TEMP TABLE sign_bits_kept AS SELECT rowid AS kept_rowid, source, embedding_bits AS bits, ts FROM ${table}`)
    db.exec(`DROP TABLE ${table}`)
    db.exec(signBitsTable(table, dimensions, ""))
    const { changes } = db.run(
      `INSERT INTO ${table} (rowid, source, embedding_bits, ts) SELECT kept_rowid, source, vec_bit(bits), ts FROM temp.sign_bits_kept`
    )
    db.exec("DROP TABLE temp.sign_bits_kept")
    return changes
  })
}

/** A pair of tables of vectors: one of sign bits, kept apart by source and with a time, which a search scans, and one of the whole vectors. */
function createVectorTables(db: Db, name: string, dimensions: number, ifNotExists: "" | "IF NOT EXISTS"): void {
  db.exec(
    `${signBitsTable(name, dimensions, ifNotExists)};
     CREATE VIRTUAL TABLE ${ifNotExists} ${fullTable(name)} USING vec0(
       embedding float[${dimensions}] distance_metric=cosine, chunk_size=${FULL_VECTORS_PER_BLOCK}
     )`
  )
}

function signBitsTable(name: string, dimensions: number, ifNotExists: "" | "IF NOT EXISTS"): string {
  return `CREATE VIRTUAL TABLE ${ifNotExists} ${name} USING vec0(
    source text partition key, embedding_bits bit[${Math.ceil(dimensions / 8) * 8}], ts integer, chunk_size=${SIGN_BITS_PER_BLOCK}
  )`
}

/** Every index but the given one: the indexes of every other embedding model and size. */
export function otherIndexes(db: Db, index: VectorIndex): VectorIndex[] {
  return db.all<VectorIndex>(`SELECT ${INDEX_COLUMNS} FROM vector_index WHERE name <> ? ORDER BY name`, index.name)
}

/**
 * Takes away the next part of an index: at most `rows` of the chunks and notes that wait for it, else of its vectors of chunks, then of
 * notes, else its tables and its name. Returns whether the index is gone; without the vector extension nothing of it can go.
 */
export function removeIndexPart(db: Db, index: VectorIndex, rows: number): boolean {
  if (!db.vectorSearch) return false
  return db.transaction(() => {
    if (db.get("SELECT 1 AS found FROM vector_index WHERE name = ?", index.name) === undefined) return true
    const waiting = "SELECT rowid FROM embed_queue WHERE index_name = ? LIMIT ?"
    if (db.run(`DELETE FROM embed_queue WHERE rowid IN (${waiting})`, index.name, rows).changes > 0) return false
    const notesWaiting = "SELECT rowid FROM note_embed_queue WHERE index_name = ? LIMIT ?"
    if (db.run(`DELETE FROM note_embed_queue WHERE rowid IN (${notesWaiting})`, index.name, rows).changes > 0) return false
    const held = db.all<{ rowid: number }>(`SELECT rowid FROM ${index.name} LIMIT ?`, rows).map((vector) => vector.rowid)
    if (held.length > 0) {
      deleteRows(db, index.name, held)
      db.run(
        "DELETE FROM chunk_embedding WHERE index_name = ? AND chunk_rowid IN (SELECT value FROM json_each(?))",
        index.name,
        JSON.stringify(held)
      )
      return false
    }
    const notes = notesTable(index.name)
    const heldNotes = db.all<{ rowid: number }>(`SELECT rowid FROM ${notes} LIMIT ?`, rows).map((vector) => vector.rowid)
    if (heldNotes.length > 0) {
      deleteRows(db, notes, heldNotes)
      db.run(
        "DELETE FROM note_embedding WHERE index_name = ? AND note_rowid IN (SELECT value FROM json_each(?))",
        index.name,
        JSON.stringify(heldNotes)
      )
      return false
    }
    db.exec(`DROP TABLE ${index.name}; DROP TABLE ${fullTable(index.name)}; DROP TABLE ${notes}; DROP TABLE ${fullTable(notes)}`)
    // The notes and the queue's rows that name the index go with its name: by now it has none of either, or few.
    db.run("DELETE FROM vector_index WHERE name = ?", index.name)
    return true
  })
}

/**
 * A name for a new index's tables: the letters and digits of the model's name, then the size. Models whose names differ
 * only in what a table's name cannot keep would read the same there, so the name is numbered until no index has it.
 */
function freeIndexName(db: Db, { model, dimensions }: EmbeddingModel): string {
  const readable = `vec_${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${dimensions}`
  for (let number = 1; ; number += 1) {
    const name = number === 1 ? readable : `${readable}_${number}`
    if (db.get("SELECT 1 AS taken FROM vector_index WHERE name = ?", name) === undefined) return name
  }
}

/** The table that holds an index's whole vectors, beside the one of their sign bits. */
export function fullTable(indexName: string): string {
  return `${indexName}_full`
}

/** The table that holds the sign bits of an index's vectors of notes, keyed by the note's row; their whole vectors lie in its `fullTable`. */
export function notesTable(indexName: string): string {
  return `${indexName}_notes`
}

/**
 * One bit for each number of a vector, set where the number is above zero, eight to a byte. Vectors that point the same
 * way differ in few bits, which is what the first pass of a search counts.
 */
export function signBits(vector: Float32Array): Uint8Array {
  const bits = new Uint8Array(Math.ceil(vector.length / 8))
  vector.forEach((value, position) => {
    if (value > 0) bits[position >> 3] = (bits[position >> 3] ?? 0) | (1 << (position & 7))
  })
  return bits
}

/** A stored time as a whole number that orders as the time does: its digits, 2026-10-10T09:00:00.000Z as 20261010090000000. */
export function timeKey(time: string): bigint {
  return BigInt(time.replace(/\D/g, "").padEnd(TIME_DIGITS, "0").slice(0, TIME_DIGITS))
}

/** The bytes of a vector, as the vector extension takes one. */
export function vectorBytes(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

/**
 * Queues for embedding each chunk of a unit whose current title and text the index holds no vector of. A chunk that already
 * waits with another hash of them waits anew for this one, due at once; one that waits with this one keeps its place.
 */
export function queueUnit(db: Db, index: VectorIndex, { accountId, source, unitKey }: UnitRef, at: string): void {
  db.run(
    `INSERT INTO embed_queue (chunk_rowid, index_name, text_hash, next_at)
     SELECT c.rowid, ?1, c.text_hash, ?2 FROM chunk c
     WHERE c.account_id = ?3 AND c.source = ?4 AND c.unit_key = ?5 AND NOT EXISTS (${CURRENT_VECTOR})
     ON CONFLICT (chunk_rowid, index_name) DO UPDATE SET
       text_hash = excluded.text_hash, attempts = 0, next_at = excluded.next_at, last_error = NULL
     WHERE embed_queue.text_hash <> excluded.text_hash`,
    index.name,
    at,
    accountId,
    source,
    unitKey
  )
}

/**
 * Queues the chunks the index holds no current vector of, among the `limit` chunks that follow the row `afterRowid`.
 * Returns how many it queued and the last row it looked at, or undefined when no chunk follows: a caller goes on from there.
 */
export function queueUnembedded(
  db: Db,
  index: VectorIndex,
  page: { afterRowid: number; limit: number },
  at: string
): { queued: number; lastRowid: number } | undefined {
  const last = db.get<{ rowid: number | null }>(
    "SELECT max(rowid) AS rowid FROM (SELECT rowid FROM chunk WHERE rowid > ? ORDER BY rowid LIMIT ?)",
    page.afterRowid,
    page.limit
  )
  if (last === undefined || last.rowid === null) return undefined
  const queued = db.run(
    `INSERT INTO embed_queue (chunk_rowid, index_name, text_hash, next_at)
     SELECT c.rowid, ?1, c.text_hash, ?2 FROM chunk c
     WHERE c.rowid > ?3 AND c.rowid <= ?4 AND c.account_id NOT IN ${BEING_REMOVED} AND NOT EXISTS (${CURRENT_VECTOR})
     ON CONFLICT (chunk_rowid, index_name) DO NOTHING`,
    index.name,
    at,
    page.afterRowid,
    last.rowid
  )
  return { queued: queued.changes, lastRowid: last.rowid }
}

/**
 * Takes the chunks that are due for embedding, in the order they were queued, at most `limit`: none while any chunk or note of
 * the index is put off after a failure, which leaves the provider alone till then. One of an account being removed is dropped.
 */
export function dueEmbeddings(db: Db, index: VectorIndex, { now, limit }: { now: string; limit: number }): DueEmbedding[] {
  return db.transaction(() => {
    // Ordered as the queue's index is, so that taking a few of very many rows sorts nothing.
    const due = db.all<DueEmbedding & { removing: number }>(
      `SELECT q.chunk_rowid AS chunkRowid, c.text_hash AS textHash, q.attempts, c.title, c.text,
         c.account_id IN ${BEING_REMOVED} AS removing
       FROM embed_queue q JOIN chunk c ON c.rowid = q.chunk_rowid
       WHERE q.index_name = ?1 AND q.${WAITS_FOR_VECTOR} AND NOT (${QUEUE_RESTS})
       ORDER BY q.next_at, q.rowid LIMIT ?3`,
      index.name,
      now,
      limit
    )
    const removing = due.filter((chunk) => chunk.removing === 1).map((chunk) => chunk.chunkRowid)
    if (removing.length > 0) {
      db.run(
        "DELETE FROM embed_queue WHERE index_name = ? AND chunk_rowid IN (SELECT value FROM json_each(?))",
        index.name,
        JSON.stringify(removing)
      )
    }
    return due.filter((chunk) => chunk.removing === 0).map(({ removing: _removing, ...chunk }) => chunk)
  })
}

/**
 * When the index's queues of chunks and of notes can next be taken from: a time that has come while some are due, a later one while
 * the queues rest after a failure, undefined when both are empty.
 */
export function nextEmbeddingAt(db: Db, index: VectorIndex): string | undefined {
  const row = db.get<{ latest: string | null }>(
    `SELECT max(next_at) AS latest FROM (
       SELECT max(next_at) AS next_at FROM embed_queue WHERE index_name = ?1 AND ${WAITS_FOR_VECTOR}
       UNION ALL SELECT max(next_at) FROM note_embed_queue WHERE index_name = ?1 AND ${WAITS_FOR_VECTOR}
     )`,
    index.name
  )
  return row?.latest ?? undefined
}

/** Counts a failed try at embedding each of these chunks and puts it off until its `nextAt`, with a short code for what went wrong. */
export function postponeEmbeddings(
  db: Db,
  index: VectorIndex,
  failed: readonly { chunkRowid: number; nextAt: string }[],
  error: string
): void {
  db.transaction(() => {
    for (const { chunkRowid, nextAt } of failed) {
      db.run(
        "UPDATE embed_queue SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE chunk_rowid = ? AND index_name = ?",
        nextAt,
        error,
        chunkRowid,
        index.name
      )
    }
  })
}

/**
 * Sets aside chunks whose text the model refused, with a short code for why: none is given again until its title or text changes.
 * One that says something else by now keeps its place.
 */
export function setAsideEmbeddings(
  db: Db,
  index: VectorIndex,
  refused: readonly { chunkRowid: number; textHash: string }[],
  error: string
): void {
  db.transaction(() => {
    for (const { chunkRowid, textHash } of refused) {
      db.run(
        `UPDATE embed_queue SET attempts = attempts + 1, next_at = ?1, last_error = ?2, text_hash = ?3
         WHERE chunk_rowid = ?4 AND index_name = ?5 AND EXISTS (SELECT 1 FROM chunk WHERE rowid = ?4 AND text_hash = ?3)`,
        SET_ASIDE_AT,
        error,
        textHash,
        chunkRowid,
        index.name
      )
    }
  })
}

/**
 * Stores the vectors of chunks taken from the queue and takes those chunks off it, all together or not at all; returns how
 * many it stored. A chunk that is gone or on its way out, or whose title or text has changed since it was taken, gets no vector and keeps its place.
 */
export function writeVectors(db: Db, index: VectorIndex, vectors: readonly NewVector[], at: string): number {
  if (!db.vectorSearch) return 0
  return db.transaction(() => {
    let written = 0
    for (const { chunkRowid, textHash, vector } of vectors) {
      // A vector of a title or a text the chunk no longer has would be found by words the chunk no longer says.
      const chunk = db.get<{ source: string; ts: string }>(
        `SELECT source, ts FROM chunk WHERE rowid = ? AND text_hash = ? AND account_id NOT IN ${BEING_REMOVED}`,
        chunkRowid,
        textHash
      )
      if (chunk === undefined) continue
      const rowid = BigInt(chunkRowid)
      // The extension cannot replace a row, and one may be left under this id by a chunk that went while it was not loaded.
      deleteRows(db, index.name, [chunkRowid])
      db.run(
        `INSERT INTO ${index.name} (rowid, source, embedding_bits, ts) VALUES (?, ?, vec_bit(?), ?)`,
        rowid,
        chunk.source,
        signBits(vector),
        timeKey(chunk.ts)
      )
      db.run(`INSERT INTO ${fullTable(index.name)} (rowid, embedding) VALUES (?, ?)`, rowid, vectorBytes(vector))
      db.run(
        `INSERT INTO chunk_embedding (chunk_rowid, index_name, text_hash, embedded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (chunk_rowid, index_name) DO UPDATE SET text_hash = excluded.text_hash, embedded_at = excluded.embedded_at`,
        chunkRowid,
        index.name,
        textHash,
        at
      )
      db.run("DELETE FROM embed_queue WHERE chunk_rowid = ? AND index_name = ?", chunkRowid, index.name)
      written += 1
    }
    return written
  })
}

/**
 * Queues for embedding each note of the chunks that the index holds no vector of, due at `at`; a note that waits keeps its place.
 * A note never changes: a chunk read again has new notes.
 */
export function queueNoteEmbeddings(db: Db, index: VectorIndex, chunkRowids: readonly number[], at: string): void {
  db.run(
    `INSERT INTO note_embed_queue (note_rowid, index_name, next_at)
     SELECT n.rowid, ?1, ?2 FROM chunk_note n
     WHERE n.chunk_rowid IN (SELECT value FROM json_each(?3)) AND NOT EXISTS (${CURRENT_NOTE_VECTOR})
     ON CONFLICT (note_rowid, index_name) DO NOTHING`,
    index.name,
    at,
    JSON.stringify(chunkRowids)
  )
}

/**
 * Queues the notes the index holds no vector of, among the `limit` notes that follow the row `afterRowid`. Returns how many it
 * queued and the last row it looked at, or undefined when no note follows: a caller goes on from there.
 */
export function queueUnembeddedNotes(
  db: Db,
  index: VectorIndex,
  page: { afterRowid: number; limit: number },
  at: string
): { queued: number; lastRowid: number } | undefined {
  const last = db.get<{ rowid: number | null }>(
    "SELECT max(rowid) AS rowid FROM (SELECT rowid FROM chunk_note WHERE rowid > ? ORDER BY rowid LIMIT ?)",
    page.afterRowid,
    page.limit
  )
  if (last === undefined || last.rowid === null) return undefined
  const queued = db.run(
    `INSERT INTO note_embed_queue (note_rowid, index_name, next_at)
     SELECT n.rowid, ?1, ?2 FROM chunk_note n JOIN chunk c ON c.rowid = n.chunk_rowid
     WHERE n.rowid > ?3 AND n.rowid <= ?4 AND c.account_id NOT IN ${BEING_REMOVED} AND NOT EXISTS (${CURRENT_NOTE_VECTOR})
     ON CONFLICT (note_rowid, index_name) DO NOTHING`,
    index.name,
    at,
    page.afterRowid,
    last.rowid
  )
  return { queued: queued.changes, lastRowid: last.rowid }
}

/**
 * Takes the notes that are due for embedding, in the order they were queued, at most `limit`: none while any chunk or note of the
 * index is put off after a failure. One of an account being removed is dropped.
 */
export function dueNoteEmbeddings(db: Db, index: VectorIndex, { now, limit }: { now: string; limit: number }): DueNoteEmbedding[] {
  return db.transaction(() => {
    const due = db.all<DueNoteEmbedding & { removing: number }>(
      `SELECT q.note_rowid AS noteRowid, n.text_hash AS textHash, q.attempts, n.text, c.account_id IN ${BEING_REMOVED} AS removing
       FROM note_embed_queue q JOIN chunk_note n ON n.rowid = q.note_rowid JOIN chunk c ON c.rowid = n.chunk_rowid
       WHERE q.index_name = ?1 AND q.${WAITS_FOR_VECTOR} AND NOT (${QUEUE_RESTS})
       ORDER BY q.next_at, q.rowid LIMIT ?3`,
      index.name,
      now,
      limit
    )
    const removing = due.filter((note) => note.removing === 1).map((note) => note.noteRowid)
    if (removing.length > 0) {
      db.run(
        "DELETE FROM note_embed_queue WHERE index_name = ? AND note_rowid IN (SELECT value FROM json_each(?))",
        index.name,
        JSON.stringify(removing)
      )
    }
    return due.filter((note) => note.removing === 0).map(({ removing: _removing, ...note }) => note)
  })
}

/** Counts a failed try at embedding each of these notes and puts it off until its `nextAt`, with a short code for what went wrong. */
export function postponeNoteEmbeddings(
  db: Db,
  index: VectorIndex,
  failed: readonly { noteRowid: number; nextAt: string }[],
  error: string
): void {
  db.transaction(() => {
    for (const { noteRowid, nextAt } of failed) {
      db.run(
        "UPDATE note_embed_queue SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE note_rowid = ? AND index_name = ?",
        nextAt,
        error,
        noteRowid,
        index.name
      )
    }
  })
}

/** Sets aside notes whose text the model refused, with a short code for why: none is given again, since a note never changes. */
export function setAsideNoteEmbeddings(
  db: Db,
  index: VectorIndex,
  refused: readonly { noteRowid: number; textHash: string }[],
  error: string
): void {
  db.transaction(() => {
    for (const { noteRowid, textHash } of refused) {
      db.run(
        `UPDATE note_embed_queue SET attempts = attempts + 1, next_at = ?1, last_error = ?2
         WHERE note_rowid = ?3 AND index_name = ?4 AND EXISTS (SELECT 1 FROM chunk_note WHERE rowid = ?3 AND text_hash = ?5)`,
        SET_ASIDE_AT,
        error,
        noteRowid,
        index.name,
        textHash
      )
    }
  })
}

/**
 * Stores the vectors of notes taken from the queue, each with its chunk's source and time, and takes those notes off it, all together
 * or not at all; returns how many it stored. A note that is gone, or whose chunk is on its way out, gets no vector.
 */
export function writeNoteVectors(db: Db, index: VectorIndex, vectors: readonly NewNoteVector[], at: string): number {
  if (!db.vectorSearch) return 0
  const notes = notesTable(index.name)
  return db.transaction(() => {
    let written = 0
    for (const { noteRowid, textHash, vector } of vectors) {
      const note = db.get<{ source: string; ts: string }>(
        `SELECT c.source, c.ts FROM chunk_note n JOIN chunk c ON c.rowid = n.chunk_rowid
         WHERE n.rowid = ? AND n.text_hash = ? AND c.account_id NOT IN ${BEING_REMOVED}`,
        noteRowid,
        textHash
      )
      if (note === undefined) continue
      const rowid = BigInt(noteRowid)
      // A row may be left under this id by a note that went while the vector extension was not loaded.
      deleteRows(db, notes, [noteRowid])
      db.run(
        `INSERT INTO ${notes} (rowid, source, embedding_bits, ts) VALUES (?, ?, vec_bit(?), ?)`,
        rowid,
        note.source,
        signBits(vector),
        timeKey(note.ts)
      )
      db.run(`INSERT INTO ${fullTable(notes)} (rowid, embedding) VALUES (?, ?)`, rowid, vectorBytes(vector))
      db.run(
        `INSERT INTO note_embedding (note_rowid, index_name, text_hash, embedded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (note_rowid, index_name) DO UPDATE SET text_hash = excluded.text_hash, embedded_at = excluded.embedded_at`,
        noteRowid,
        index.name,
        textHash,
        at
      )
      db.run("DELETE FROM note_embed_queue WHERE note_rowid = ? AND index_name = ?", noteRowid, index.name)
      written += 1
    }
    return written
  })
}

/** How many notes the index holds a vector of, and how many wait for one. */
export function countNoteVectors(db: Db, index: VectorIndex): VectorCounts {
  const counts = db.get<VectorCounts>(
    `SELECT (SELECT count(*) FROM note_embedding WHERE index_name = ?1) AS embedded,
       (SELECT count(*) FROM note_embed_queue WHERE index_name = ?1 AND ${WAITS_FOR_VECTOR}) AS waiting`,
    index.name
  )
  if (counts === undefined) throw new KurokoError("counting an index's vectors of notes returned no row")
  return counts
}

/**
 * Keeps a chunk's vectors and reading true to the chunk as it was just written: a vector or a reading of another title or text goes,
 * from every index and with the reading's notes, and what stays takes the chunk's time, which a search filters by.
 */
export function syncChunkVectors(db: Db, chunk: { id: string; textHash: string; ts: string }): void {
  const held = db.all<{ chunkRowid: number; indexName: string; textHash: string }>(
    `SELECT e.chunk_rowid AS chunkRowid, e.index_name AS indexName, e.text_hash AS textHash
     FROM chunk c JOIN chunk_embedding e ON e.chunk_rowid = c.rowid WHERE c.id = ?`,
    chunk.id
  )
  for (const { chunkRowid, indexName, textHash } of held) {
    if (textHash !== chunk.textHash) {
      deleteRows(db, indexName, [chunkRowid])
      db.run("DELETE FROM chunk_embedding WHERE chunk_rowid = ? AND index_name = ?", chunkRowid, indexName)
    } else if (db.vectorSearch) {
      db.run(`UPDATE ${indexName} SET ts = ? WHERE rowid = ?`, timeKey(chunk.ts), BigInt(chunkRowid))
    }
  }
  const reading = db.get<{ chunkRowid: number; textHash: string }>(
    "SELECT r.chunk_rowid AS chunkRowid, r.text_hash AS textHash FROM chunk c JOIN chunk_reading r ON r.chunk_rowid = c.rowid WHERE c.id = ?",
    chunk.id
  )
  if (reading === undefined) return
  // Notes of words the chunk no longer says would have it found for them.
  if (reading.textHash !== chunk.textHash) removeReadings(db, [reading.chunkRowid])
  else if (db.vectorSearch) {
    for (const { noteRowid, indexName } of embeddedNotes(db, [reading.chunkRowid])) {
      db.run(`UPDATE ${notesTable(indexName)} SET ts = ? WHERE rowid = ?`, timeKey(chunk.ts), BigInt(noteRowid))
    }
  }
}

/**
 * Removes the vectors of chunks, and of their notes, from every index. A vector lies in a table of the vector extension, which no
 * cascade reaches, so whatever deletes a chunk calls this in the same transaction, before the chunk goes: its notes go with it.
 */
export function removeVectors(db: Db, chunkRowids: readonly number[]): void {
  if (chunkRowids.length === 0) return
  for (const { name } of db.all<{ name: string }>("SELECT name FROM vector_index")) deleteRows(db, name, chunkRowids)
  db.run("DELETE FROM chunk_embedding WHERE chunk_rowid IN (SELECT value FROM json_each(?))", JSON.stringify(chunkRowids))
  removeNoteVectors(db, chunkRowids)
}

/**
 * Removes the readings of chunks, with their notes and the notes' vectors from every index, and leaves the chunks. For a reading that
 * is no longer the chunk's own, and for a chunk that is no longer to be read.
 */
export function removeReadings(db: Db, chunkRowids: readonly number[]): void {
  if (chunkRowids.length === 0) return
  removeNoteVectors(db, chunkRowids)
  db.run("DELETE FROM chunk_reading WHERE chunk_rowid IN (SELECT value FROM json_each(?))", JSON.stringify(chunkRowids))
}

/** Removes the vectors of the notes of chunks from every index; the notes themselves stay. */
function removeNoteVectors(db: Db, chunkRowids: readonly number[]): void {
  const held = embeddedNotes(db, chunkRowids)
  for (const indexName of new Set(held.map((note) => note.indexName))) {
    deleteRows(
      db,
      notesTable(indexName),
      held.filter((note) => note.indexName === indexName).map((note) => note.noteRowid)
    )
  }
  db.run(
    "DELETE FROM note_embedding WHERE note_rowid IN (SELECT rowid FROM chunk_note WHERE chunk_rowid IN (SELECT value FROM json_each(?)))",
    JSON.stringify(chunkRowids)
  )
}

/** The notes of chunks that an index holds a vector of, each with the index. */
function embeddedNotes(db: Db, chunkRowids: readonly number[]): { noteRowid: number; indexName: string }[] {
  return db.all<{ noteRowid: number; indexName: string }>(
    `SELECT e.note_rowid AS noteRowid, e.index_name AS indexName
     FROM chunk_note n JOIN note_embedding e ON e.note_rowid = n.rowid
     WHERE n.chunk_rowid IN (SELECT value FROM json_each(?))`,
    JSON.stringify(chunkRowids)
  )
}

/**
 * Removes every vector of no chunk or note any more, as a migration or a time without the vector extension leaves, and returns how many
 * there were. It reads every row id of every index once, so it is for a start.
 */
export function removeOrphanVectors(db: Db): number {
  if (!db.vectorSearch) return 0
  let removed = 0
  for (const { name } of db.all<{ name: string }>("SELECT name FROM vector_index")) {
    const kept = "SELECT chunk_rowid FROM chunk_embedding WHERE index_name = ?"
    removed += db.run(`DELETE FROM ${name} WHERE rowid NOT IN (${kept})`, name).changes
    db.run(`DELETE FROM ${fullTable(name)} WHERE rowid NOT IN (${kept})`, name)
    const notes = notesTable(name)
    const keptNotes = "SELECT note_rowid FROM note_embedding WHERE index_name = ?"
    removed += db.run(`DELETE FROM ${notes} WHERE rowid NOT IN (${keptNotes})`, name).changes
    db.run(`DELETE FROM ${fullTable(notes)} WHERE rowid NOT IN (${keptNotes})`, name)
  }
  return removed
}

/**
 * Gives each vector, of a chunk or a note, its chunk's time where an index holds another, as a chunk written again without the vector
 * extension leaves, and returns how many it put right. It reads every row of every index once, so it is for a start.
 */
export function correctVectorTimes(db: Db): number {
  if (!db.vectorSearch) return 0
  return db.transaction(() => {
    let corrected = 0
    for (const { name } of db.all<{ name: string }>("SELECT name FROM vector_index")) {
      const stale = db.all<{ rowid: number; ts: string }>(
        `SELECT v.rowid AS rowid, c.ts AS ts FROM ${name} v JOIN chunk c ON c.rowid = v.rowid WHERE v.ts <> ${CHUNK_TIME_KEY}`
      )
      for (const { rowid, ts } of stale) db.run(`UPDATE ${name} SET ts = ? WHERE rowid = ?`, timeKey(ts), BigInt(rowid))
      const notes = notesTable(name)
      const staleNotes = db.all<{ rowid: number; ts: string }>(
        `SELECT v.rowid AS rowid, c.ts AS ts FROM ${notes} v JOIN chunk_note n ON n.rowid = v.rowid JOIN chunk c ON c.rowid = n.chunk_rowid
         WHERE v.ts <> ${CHUNK_TIME_KEY}`
      )
      for (const { rowid, ts } of staleNotes) db.run(`UPDATE ${notes} SET ts = ? WHERE rowid = ?`, timeKey(ts), BigInt(rowid))
      corrected += stale.length + staleNotes.length
    }
    return corrected
  })
}

/** How many chunks the index holds a vector of, and how many wait for one. */
export function countVectors(db: Db, index: VectorIndex): VectorCounts {
  const counts = db.get<VectorCounts>(
    `SELECT (SELECT count(*) FROM chunk_embedding WHERE index_name = ?1) AS embedded,
       (SELECT count(*) FROM embed_queue WHERE index_name = ?1 AND ${WAITS_FOR_VECTOR}) AS waiting`,
    index.name
  )
  if (counts === undefined) throw new KurokoError("counting an index's vectors returned no row")
  return counts
}

/** Whether the index holds any vector at all: with none, there is nothing a search by meaning could find. */
export function hasVectors(db: Db, index: VectorIndex): boolean {
  return db.get("SELECT 1 AS found FROM chunk_embedding WHERE index_name = ? LIMIT 1", index.name) !== undefined
}

/**
 * Deletes rows from a pair of tables of vectors, an index's or its notes'; without the extension the tables cannot be touched, and
 * the rows stay.
 */
export function deleteRows(db: Db, table: string, rowids: readonly number[]): void {
  if (!db.vectorSearch) return
  // One row id to a statement: given a list of them, the extension reads its whole table to find each.
  for (const rowid of rowids) {
    db.run(`DELETE FROM ${table} WHERE rowid = ?`, BigInt(rowid))
    db.run(`DELETE FROM ${fullTable(table)} WHERE rowid = ?`, BigInt(rowid))
  }
}
