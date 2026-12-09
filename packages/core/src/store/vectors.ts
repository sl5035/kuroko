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

export interface VectorCounts {
  /** Chunks whose vector the index holds. */
  embedded: number
  /** Chunks in the queue for the index. */
  waiting: number
}

/**
 * The title of a comment's chunk that names nothing. Under any other title it names what the comment was made on, an object
 * no span of it names: the embedding queue tells by the title whether that object's words are still in the chunk.
 */
export const BARE_COMMENT_TITLE = "Comment"

const INDEX_COLUMNS = "name, model, dimensions"
// The whole vectors lie eight to a block: a search reads back a hundred of them one at a time, and a block is read from its start.
const FULL_VECTORS_PER_BLOCK = 8
const TIME_DIGITS = 17
// The accounts whose removal was asked for: nothing of theirs is sent to a model, and their chunks are on their way out.
const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"
// The newest version of the object a span names, for a chunk `c`. It is looked up by its id: a join here walks all of an account's.
const SPAN_HEAD = "FROM object_head h WHERE h.account_id = c.account_id AND h.source = c.source AND h.object_id = span.value ->> 'objectId'"
// Whether the title of a comment's chunk `c` may name an object removed since. The head `h` of the comment says what it was made on
// only while the chunk is cut from the comment's newest version: of a title cut from an older one, nothing says what it names.
const NAMES_A_REMOVED_OBJECT = `c.unit_kind = 'comment' AND c.title <> '${BARE_COMMENT_TITLE}'
  AND (h.latest_seq <> span.value ->> 'eventSeq' OR (SELECT p.op FROM object_head p
    WHERE p.account_id = h.account_id AND p.source = h.source AND p.object_id = h.parent_id) <> 'upsert')`
// Whether a chunk `c` holds words of an object deleted or out of sight since, until its unit is cut again: in its text or in its title.
// Every chunk of a thread opens with the thread's first message, so a thread's chunk is asked about the thread's other chunks too.
const HOLDS_A_REMOVED_OBJECT = `(
  EXISTS (SELECT 1 FROM json_each(c.spans_json) span WHERE (SELECT h.op <> 'upsert' OR (${NAMES_A_REMOVED_OBJECT}) ${SPAN_HEAD}))
  OR (c.unit_kind = 'thread' AND EXISTS (SELECT 1 FROM chunk u, json_each(u.spans_json) span
    WHERE u.account_id = c.account_id AND u.source = c.source AND u.unit_key = c.unit_key AND u.ordinal <> c.ordinal
      AND (SELECT h.op ${SPAN_HEAD}) <> 'upsert')))`
const CURRENT_VECTOR = "SELECT 1 FROM chunk_embedding e WHERE e.chunk_rowid = c.rowid AND e.index_name = ?1 AND e.text_hash = c.text_hash"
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
    db.exec(
      `CREATE VIRTUAL TABLE ${name} USING vec0(
         source text partition key, embedding_bits bit[${Math.ceil(dimensions / 8) * 8}], ts integer
       );
       CREATE VIRTUAL TABLE ${fullTable(name)} USING vec0(
         embedding float[${dimensions}] distance_metric=cosine, chunk_size=${FULL_VECTORS_PER_BLOCK}
       )`
    )
    db.run("INSERT INTO vector_index (name, model, dimensions, created_at) VALUES (?, ?, ?, ?)", name, model, dimensions, at)
    return { name, model, dimensions }
  })
}

/** Every index but the given one: the indexes of every other embedding model and size. */
export function otherIndexes(db: Db, index: VectorIndex): VectorIndex[] {
  return db.all<VectorIndex>(`SELECT ${INDEX_COLUMNS} FROM vector_index WHERE name <> ? ORDER BY name`, index.name)
}

/**
 * Takes away the next part of an index: at most `rows` of the chunks that wait for it, or else of its vectors, or else, once it
 * holds neither, its two tables and its name. Returns whether the index is gone; without the vector extension nothing of it can go.
 */
export function removeIndexPart(db: Db, index: VectorIndex, rows: number): boolean {
  if (!db.vectorSearch) return false
  return db.transaction(() => {
    if (db.get("SELECT 1 AS found FROM vector_index WHERE name = ?", index.name) === undefined) return true
    const waiting = "SELECT rowid FROM embed_queue WHERE index_name = ? LIMIT ?"
    if (db.run(`DELETE FROM embed_queue WHERE rowid IN (${waiting})`, index.name, rows).changes > 0) return false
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
    db.exec(`DROP TABLE ${index.name}; DROP TABLE ${fullTable(index.name)}`)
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
       AND NOT ${HOLDS_A_REMOVED_OBJECT}
     ON CONFLICT (chunk_rowid, index_name) DO NOTHING`,
    index.name,
    at,
    page.afterRowid,
    last.rowid
  )
  return { queued: queued.changes, lastRowid: last.rowid }
}

/**
 * Takes the chunks that are due for embedding, in the order they were queued, at most `limit`: none while any chunk of the index is
 * put off after a failure, which leaves the provider alone. Dropped: one of an account being removed, or holding a removed object's words.
 */
export function dueEmbeddings(db: Db, index: VectorIndex, { now, limit }: { now: string; limit: number }): DueEmbedding[] {
  return db.transaction(() => {
    // Ordered as the queue's index is, so that taking a few of very many rows sorts nothing.
    const due = db.all<DueEmbedding & { removing: number }>(
      `SELECT q.chunk_rowid AS chunkRowid, c.text_hash AS textHash, q.attempts, c.title, c.text,
         (c.account_id IN ${BEING_REMOVED} OR ${HOLDS_A_REMOVED_OBJECT}) AS removing
       FROM embed_queue q JOIN chunk c ON c.rowid = q.chunk_rowid
       WHERE q.index_name = ?1 AND NOT EXISTS (SELECT 1 FROM embed_queue later WHERE later.index_name = ?1 AND later.next_at > ?2)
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
 * When the index's queue can next be taken from: a time that has come while chunks are due, a later one while the queue
 * rests after a failure, undefined when it is empty.
 */
export function nextEmbeddingAt(db: Db, index: VectorIndex): string | undefined {
  const row = db.get<{ latest: string | null }>("SELECT max(next_at) AS latest FROM embed_queue WHERE index_name = ?", index.name)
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
 * Keeps a chunk's vectors true to the chunk as it was just written: a vector of another title or text goes, from every
 * index, and one that stays takes the chunk's time, which a search filters by.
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
}

/**
 * Removes the vectors of chunks from every index. A vector lies in a table of the vector extension, which no cascade
 * reaches, so whatever deletes a chunk calls this in the same transaction.
 */
export function removeVectors(db: Db, chunkRowids: readonly number[]): void {
  if (chunkRowids.length === 0) return
  for (const { name } of db.all<{ name: string }>("SELECT name FROM vector_index")) deleteRows(db, name, chunkRowids)
  db.run("DELETE FROM chunk_embedding WHERE chunk_rowid IN (SELECT value FROM json_each(?))", JSON.stringify(chunkRowids))
}

/**
 * Removes every vector that belongs to no chunk any more, and returns how many there were. Such a vector is left when its
 * chunk went while the vector extension was not loaded. It reads every row id of every index once, so it is for a start.
 */
export function removeOrphanVectors(db: Db): number {
  if (!db.vectorSearch) return 0
  let removed = 0
  for (const { name } of db.all<{ name: string }>("SELECT name FROM vector_index")) {
    const kept = "SELECT chunk_rowid FROM chunk_embedding WHERE index_name = ?"
    removed += db.run(`DELETE FROM ${name} WHERE rowid NOT IN (${kept})`, name).changes
    db.run(`DELETE FROM ${fullTable(name)} WHERE rowid NOT IN (${kept})`, name)
  }
  return removed
}

/**
 * Gives each vector its chunk's time where an index holds another, and returns how many it put right. A chunk written again with
 * the text it had while the vector extension was not loaded leaves one. It reads every row of every index once, so it is for a start.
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
      corrected += stale.length
    }
    return corrected
  })
}

/** How many chunks the index holds a vector of, and how many wait for one. */
export function countVectors(db: Db, index: VectorIndex): VectorCounts {
  const counts = db.get<VectorCounts>(
    `SELECT (SELECT count(*) FROM chunk_embedding WHERE index_name = ?1) AS embedded,
       (SELECT count(*) FROM embed_queue WHERE index_name = ?1) AS waiting`,
    index.name
  )
  if (counts === undefined) throw new KurokoError("counting an index's vectors returned no row")
  return counts
}

/** Whether the index holds any vector at all: with none, there is nothing a search by meaning could find. */
export function hasVectors(db: Db, index: VectorIndex): boolean {
  return db.get("SELECT 1 AS found FROM chunk_embedding WHERE index_name = ? LIMIT 1", index.name) !== undefined
}

/** Deletes the rows of chunks from an index's two tables; without the extension the tables cannot be touched, and the rows stay. */
function deleteRows(db: Db, indexName: string, chunkRowids: readonly number[]): void {
  if (!db.vectorSearch) return
  // One row id to a statement: given a list of them, the extension reads its whole table to find each.
  for (const chunkRowid of chunkRowids) {
    db.run(`DELETE FROM ${indexName} WHERE rowid = ?`, BigInt(chunkRowid))
    db.run(`DELETE FROM ${fullTable(indexName)} WHERE rowid = ?`, BigInt(chunkRowid))
  }
}
