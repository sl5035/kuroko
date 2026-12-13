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
 * Finds the `limit` chunks whose nearest note points most nearly the way the query does, best first, in two passes as `searchVectors`
 * does. A chunk that is gone, or of an account on its way out, is never returned.
 */
export function searchNotes(db: Db, index: VectorIndex, queryVector: Float32Array, query: VectorQuery): VectorHit[] {
  if (!db.vectorSearch) return []
  const { limit, exceptMeeting } = query
  const leftOut = new Set(exceptMeeting === undefined ? [] : meetingNoteRowids(db, exceptMeeting))
  // The first pass keeps as many chunks as the chunks' own would, and every note of theirs it finds: a chunk has many notes.
  const wanted = candidateCount(limit)
  for (let nearest = Math.min(wanted + leftOut.size, MOST_CANDIDATES); ; nearest = Math.min(nearest * 2, MOST_CANDIDATES)) {
    const found = nearestNotes(db, index, queryVector, query, nearest)
    const kept = keptNotes(
      found.filter((note) => !leftOut.has(note.noteRowid)),
      wanted
    )
    // Fewer rows than asked for: no note the filters leave lies further away.
    if (kept.chunks >= wanted || found.length < nearest || nearest === MOST_CANDIDATES)
      return scoredByNotes(db, index, queryVector, kept, limit)
  }
}

/** The notes nearest the query by sign bits among those the filters leave, nearest first, each with its chunk. */
function nearestNotes(
  db: Db,
  index: VectorIndex,
  queryVector: Float32Array,
  query: VectorQuery,
  nearest: number
): { noteRowid: number; chunkRowid: number }[] {
  const { sources, since, until } = query
  const parameters = [
    signBits(queryVector),
    nearest,
    sources === undefined ? null : JSON.stringify(sources),
    since === undefined ? null : timeKey(since),
    until === undefined ? null : timeKey(until)
  ]
  // The statement takes parameters up to the last filter it holds, and no more.
  const used = until !== undefined ? 5 : since !== undefined ? 4 : sources !== undefined ? 3 : 2
  return db.all<{ noteRowid: number; chunkRowid: number }>(
    `WITH nearest AS MATERIALIZED (
       SELECT rowid, distance FROM ${notesTable(index.name)}
       WHERE embedding_bits MATCH vec_bit(?1) AND k = ?2 ${firstPassFilters(query).join(" ")}
     )
     SELECT nearest.rowid AS noteRowid, n.chunk_rowid AS chunkRowid
     FROM nearest CROSS JOIN chunk_note n ON n.rowid = nearest.rowid
     ORDER BY nearest.distance, nearest.rowid`,
    ...parameters.slice(0, used)
  )
}

/** The notes of the first `wanted` chunks the nearest notes are of, in the order they were found, and how many chunks those are. */
function keptNotes(nearest: readonly { noteRowid: number; chunkRowid: number }[], wanted: number): { notes: number[]; chunks: number } {
  const chunks = new Set<number>()
  const notes: number[] = []
  for (const { noteRowid, chunkRowid } of nearest) {
    if (!chunks.has(chunkRowid)) {
      if (chunks.size === wanted) continue
      chunks.add(chunkRowid)
    }
    notes.push(noteRowid)
  }
  return { notes, chunks: chunks.size }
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
function firstPassFilters({ sources, since, until }: VectorQuery): string[] {
  return [
    sources === undefined ? "" : "AND source IN (SELECT value FROM json_each(?3))",
    since === undefined ? "" : "AND ts >= ?4",
    until === undefined ? "" : "AND ts <= ?5"
  ]
}
