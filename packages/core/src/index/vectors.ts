import { meetingChunkRowids } from "../store/chunks"
import type { Db, SqlValue } from "../store/database"
import { chunkSettlements, meetingNoteRowids } from "../store/notes"
import { fullTable, notesTable, signBits, timeKey, vectorBytes, type VectorIndex } from "../store/vectors"

export interface VectorQuery extends VectorFilters {
  /** The most hits to return. */
  limit: number
}

/** Which chunks a search by meaning may find. */
export interface VectorFilters {
  /** Only chunks from these sources; from every source when omitted. */
  sources?: readonly string[]
  /** Only chunks whose time is this or later. */
  since?: string
  /** Only chunks whose time is this or earlier. */
  until?: string
  /** No chunk of this meeting's own lines. */
  exceptMeeting?: string
}

export interface VectorHit {
  chunkRowid: number
  chunkId: string
  /** The cosine of the angle between the chunk's vector and the query's: 1 for the same direction; greater is nearer. */
  score: number
}

// The first pass keeps so many of the nearest by sign bits for each hit asked for, and never fewer than the floor, which is
// what a search of 300,000 can afford. What the pass drops on a real embedding model's vectors has not been measured.
const CANDIDATES_PER_HIT = 2
const FEWEST_CANDIDATES = 100
// The most rows the vector extension gives in one search.
const MOST_CANDIDATES = 4096

/** How many of the nearest by sign bits the first pass keeps for the second, in each source searched, when `limit` hits are asked for. */
export function candidateCount(limit: number): number {
  return Math.min(Math.max(limit * CANDIDATES_PER_HIT, FEWEST_CANDIDATES), MOST_CANDIDATES)
}

/**
 * Finds the chunks whose vectors point most nearly the way the query's does, nearest first, in two passes: the nearest by
 * sign bits among the chunks the filters leave, then those scored by their whole vectors. A chunk that is gone is never returned.
 */
export function searchVectors(db: Db, index: VectorIndex, queryVector: Float32Array, query: VectorQuery): VectorHit[] {
  if (!db.vectorSearch) return []
  const { limit, sources, since, until, exceptMeeting } = query
  const leftOut = exceptMeeting === undefined ? [] : meetingChunkRowids(db, exceptMeeting)
  // The first pass is asked for as many more as are left out of it afterwards, so the second scores as many as without.
  const kept = candidateCount(limit)
  const nearest = Math.min(kept + leftOut.length, MOST_CANDIDATES)
  const filters = firstPassFilters(query)
  // Given several sources, the first pass keeps its number of candidates for each of them: `kept` is the best of them
  // all. The joins are made in the order they are written, so a row whose chunk is gone is dropped before its vector is read.
  return db.all<VectorHit>(
    `WITH nearest AS MATERIALIZED (
       SELECT rowid, distance FROM ${index.name} WHERE embedding_bits MATCH vec_bit(?1) AND k = ?2 ${filters.join(" ")}
     ), kept AS MATERIALIZED (
       SELECT rowid FROM nearest WHERE rowid NOT IN (SELECT value FROM json_each(?9)) ORDER BY distance, rowid LIMIT ?10
     )
     SELECT c.rowid AS chunkRowid, c.id AS chunkId, 1 - vec_distance_cosine(whole.embedding, ?6) AS score
     FROM kept
     CROSS JOIN chunk_embedding e ON e.chunk_rowid = kept.rowid AND e.index_name = ?7
     CROSS JOIN chunk c ON c.rowid = kept.rowid
     CROSS JOIN ${fullTable(index.name)} whole ON whole.rowid = kept.rowid
     WHERE c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY score DESC, c.rowid
     LIMIT ?8`,
    signBits(queryVector),
    nearest,
    sources === undefined ? null : JSON.stringify(sources),
    since === undefined ? null : timeKey(since),
    until === undefined ? null : timeKey(until),
    vectorBytes(queryVector),
    index.name,
    limit,
    JSON.stringify(leftOut),
    kept
  )
}

/**
 * Finds the `limit` chunks whose nearest note points most nearly the way the query does, best first, in two passes as `searchVectors`
 * does. A chunk that is gone, or of an account on its way out, is never returned.
 */
export function searchNotes(db: Db, index: VectorIndex, queryVector: Float32Array, query: VectorQuery): VectorHit[] {
  if (!db.vectorSearch) return []
  // The first pass keeps as many chunks as the chunks' own would, and every note of theirs it finds: a chunk has many notes.
  return scoredByNotes(db, index, queryVector, nearestNoteChunks(db, index, queryVector, query, candidateCount(query.limit)), query.limit)
}

/**
 * The chunks the first pass of a search by meaning keeps: the nearest by sign bits, and the nearest of those no reading found settling
 * nothing, which a ranking puts ahead of the rest.
 */
export interface ChunkCandidates {
  nearest: number[]
  ahead: number[]
}

/**
 * The rows of the chunks whose sign bits lie nearest the query's among those the filters leave, nearest first: the first `kept` of them,
 * and the first `kept` of those no reading found settling nothing, looked for among as many as the extension gives in one search. Such a
 * chunk can lie far down the list of all, behind talk that settles nothing.
 */
export function nearestChunks(db: Db, index: VectorIndex, queryVector: Float32Array, query: VectorFilters, kept: number): ChunkCandidates {
  if (!db.vectorSearch) return { nearest: [], ahead: [] }
  const leftOut = new Set(query.exceptMeeting === undefined ? [] : meetingChunkRowids(db, query.exceptMeeting))
  const rows = db
    .all<{ rowid: number }>(
      `WITH nearest AS MATERIALIZED (
         SELECT rowid, distance FROM ${index.name} WHERE embedding_bits MATCH vec_bit(?1) AND k = ?2 ${firstPassFilters(query).join(" ")}
       )
       SELECT rowid FROM nearest ORDER BY distance, rowid`,
      ...firstPassParameters(queryVector, MOST_CANDIDATES, query)
    )
    .flatMap(({ rowid }) => (leftOut.has(rowid) ? [] : [rowid]))
  const settles = chunkSettlements(db, rows)
  return { nearest: rows.slice(0, kept), ahead: rows.filter((rowid) => settles.get(rowid) !== false).slice(0, kept) }
}

/**
 * The rows of the first `wanted` chunks whose notes' sign bits lie nearest the query's among those the filters leave, nearest first, with
 * the notes found of each: the first pass of a search of notes.
 */
export function nearestNoteChunks(
  db: Db,
  index: VectorIndex,
  queryVector: Float32Array,
  query: VectorFilters,
  wanted: number
): { notes: number[]; chunks: number[] } {
  if (!db.vectorSearch) return { notes: [], chunks: [] }
  const leftOut = new Set(query.exceptMeeting === undefined ? [] : meetingNoteRowids(db, query.exceptMeeting))
  for (let nearest = Math.min(wanted + leftOut.size, MOST_CANDIDATES); ; nearest = Math.min(nearest * 2, MOST_CANDIDATES)) {
    const found = nearestNotes(db, index, queryVector, query, nearest)
    const kept = keptNotes(
      found.filter((note) => !leftOut.has(note.noteRowid)),
      wanted
    )
    // Fewer rows than asked for: no note the filters leave lies further away.
    if (kept.chunks.length >= wanted || found.length < nearest || nearest === MOST_CANDIDATES) return kept
  }
}

/** How near a chunk lies to a query by meaning: the cosine of its own vector and of its nearest note, each null where it has none. */
export interface MeaningScore {
  chunkRowid: number
  chunkId: string
  own: number | null
  note: number | null
}

/**
 * Scores these chunks by their whole vectors: each chunk's own, and every note of it the index holds a vector of. A chunk that is gone, or
 * of an account on its way out, is left out; the others come in the order of their rows.
 */
export function meaningScores(db: Db, index: VectorIndex, queryVector: Float32Array, chunkRowids: readonly number[]): MeaningScore[] {
  if (!db.vectorSearch || chunkRowids.length === 0) return []
  return db.all<MeaningScore>(
    `SELECT c.rowid AS chunkRowid, c.id AS chunkId,
       (SELECT 1 - vec_distance_cosine(whole.embedding, ?1)
        FROM chunk_embedding e CROSS JOIN ${fullTable(index.name)} whole ON whole.rowid = e.chunk_rowid
        WHERE e.chunk_rowid = c.rowid AND e.index_name = ?3) AS own,
       (SELECT max(1 - vec_distance_cosine(whole.embedding, ?1))
        FROM chunk_note n CROSS JOIN note_embedding e ON e.note_rowid = n.rowid AND e.index_name = ?3
        CROSS JOIN ${fullTable(notesTable(index.name))} whole ON whole.rowid = n.rowid
        WHERE n.chunk_rowid = c.rowid) AS note
     FROM (SELECT DISTINCT value FROM json_each(?2)) kept CROSS JOIN chunk c ON c.rowid = kept.value
     WHERE c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY c.rowid`,
    vectorBytes(queryVector),
    JSON.stringify(chunkRowids),
    index.name
  )
}

/** The notes nearest the query by sign bits among those the filters leave, nearest first, each with its chunk. */
function nearestNotes(
  db: Db,
  index: VectorIndex,
  queryVector: Float32Array,
  query: VectorFilters,
  nearest: number
): { noteRowid: number; chunkRowid: number }[] {
  return db.all<{ noteRowid: number; chunkRowid: number }>(
    `WITH nearest AS MATERIALIZED (
       SELECT rowid, distance FROM ${notesTable(index.name)}
       WHERE embedding_bits MATCH vec_bit(?1) AND k = ?2 ${firstPassFilters(query).join(" ")}
     )
     SELECT nearest.rowid AS noteRowid, n.chunk_rowid AS chunkRowid
     FROM nearest CROSS JOIN chunk_note n ON n.rowid = nearest.rowid
     ORDER BY nearest.distance, nearest.rowid`,
    ...firstPassParameters(queryVector, nearest, query)
  )
}

/** The parameters of a first pass that keeps `nearest` rows: up to the last filter it holds, and no more, as its statement takes them. */
function firstPassParameters(queryVector: Float32Array, nearest: number, { sources, since, until }: VectorFilters): SqlValue[] {
  const parameters = [
    signBits(queryVector),
    nearest,
    sources === undefined ? null : JSON.stringify(sources),
    since === undefined ? null : timeKey(since),
    until === undefined ? null : timeKey(until)
  ]
  const used = until !== undefined ? 5 : since !== undefined ? 4 : sources !== undefined ? 3 : 2
  return parameters.slice(0, used)
}

/** The notes of the first `wanted` chunks the nearest notes are of, and those chunks, each in the order they were found. */
function keptNotes(nearest: readonly { noteRowid: number; chunkRowid: number }[], wanted: number): { notes: number[]; chunks: number[] } {
  const chunks = new Set<number>()
  const notes: number[] = []
  for (const { noteRowid, chunkRowid } of nearest) {
    if (!chunks.has(chunkRowid)) {
      if (chunks.size === wanted) continue
      chunks.add(chunkRowid)
    }
    notes.push(noteRowid)
  }
  return { notes, chunks: [...chunks] }
}

/** The chunks of these notes, each scored by its note nearest the query by whole vectors, best first, at most `limit`. */
function scoredByNotes(db: Db, index: VectorIndex, queryVector: Float32Array, kept: { notes: number[] }, limit: number): VectorHit[] {
  return db.all<VectorHit>(
    `SELECT c.rowid AS chunkRowid, c.id AS chunkId, max(1 - vec_distance_cosine(whole.embedding, ?1)) AS score
     FROM json_each(?2) kept
     CROSS JOIN note_embedding e ON e.note_rowid = kept.value AND e.index_name = ?3
     CROSS JOIN chunk_note n ON n.rowid = kept.value
     CROSS JOIN chunk c ON c.rowid = n.chunk_rowid
     CROSS JOIN ${fullTable(notesTable(index.name))} whole ON whole.rowid = kept.value
     WHERE c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     GROUP BY c.rowid
     ORDER BY score DESC, c.rowid
     LIMIT ?4`,
    vectorBytes(queryVector),
    JSON.stringify(kept.notes),
    index.name,
    limit
  )
}

/**
 * The filters of a first pass, its parameters numbered 3 to 5, each written only when asked for: one that could be true of every row
 * would be applied to the nearest few instead. The table lies apart by source, so a search of some sources scans only theirs.
 */
function firstPassFilters({ sources, since, until }: VectorFilters): string[] {
  return [
    sources === undefined ? "" : "AND source IN (SELECT value FROM json_each(?3))",
    since === undefined ? "" : "AND ts >= ?4",
    until === undefined ? "" : "AND ts <= ?5"
  ]
}
