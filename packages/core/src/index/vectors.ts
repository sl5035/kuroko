import { meetingChunkRowids } from "../store/chunks"
import type { Db } from "../store/database"
import { meetingNoteRowids } from "../store/notes"
import { fullTable, notesTable, signBits, timeKey, vectorBytes, type VectorIndex } from "../store/vectors"

export interface VectorQuery {
  /** The most hits to return. */
  limit: number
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
 * Finds the chunks whose notes point most nearly the way the query's vector does, nearest first, each scored by its nearest note, in
 * two passes as `searchVectors` does: the nearest notes by sign bits among those the filters leave, which are of chunks of those sources
 * and times, then those scored by their whole vectors. `limit` is the most chunks returned; a chunk that is gone is never returned.
 */
export function searchNotes(db: Db, index: VectorIndex, queryVector: Float32Array, query: VectorQuery): VectorHit[] {
  if (!db.vectorSearch) return []
  const { limit, sources, since, until, exceptMeeting } = query
  const leftOut = exceptMeeting === undefined ? [] : meetingNoteRowids(db, exceptMeeting)
  const kept = candidateCount(limit)
  const nearest = Math.min(kept + leftOut.length, MOST_CANDIDATES)
  const notes = notesTable(index.name)
  return db.all<VectorHit>(
    `WITH nearest AS MATERIALIZED (
       SELECT rowid, distance FROM ${notes} WHERE embedding_bits MATCH vec_bit(?1) AND k = ?2 ${firstPassFilters(query).join(" ")}
     ), kept AS MATERIALIZED (
       SELECT rowid FROM nearest WHERE rowid NOT IN (SELECT value FROM json_each(?9)) ORDER BY distance, rowid LIMIT ?10
     ), scored AS MATERIALIZED (
       SELECT n.chunk_rowid AS chunkRowid, 1 - vec_distance_cosine(whole.embedding, ?6) AS score
       FROM kept
       CROSS JOIN note_embedding e ON e.note_rowid = kept.rowid AND e.index_name = ?7
       CROSS JOIN chunk_note n ON n.rowid = kept.rowid
       CROSS JOIN ${fullTable(notes)} whole ON whole.rowid = kept.rowid
     )
     SELECT c.rowid AS chunkRowid, c.id AS chunkId, max(scored.score) AS score
     FROM scored CROSS JOIN chunk c ON c.rowid = scored.chunkRowid
     WHERE c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     GROUP BY c.rowid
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
 * The filters of a first pass, its parameters numbered 3 to 5. Each is written only when it is asked for: a condition that could be
 * true of every row would be applied to the nearest few instead. The table lies apart by source, so a search of some sources scans
 * only theirs.
 */
function firstPassFilters({ sources, since, until }: VectorQuery): string[] {
  return [
    sources === undefined ? "" : "AND source IN (SELECT value FROM json_each(?3))",
    since === undefined ? "" : "AND ts >= ?4",
    until === undefined ? "" : "AND ts <= ?5"
  ]
}
