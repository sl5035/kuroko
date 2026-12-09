import { listRemovals } from "../store/accounts"
import { meetingChunkRowids } from "../store/chunks"
import type { Db } from "../store/database"

export interface KeywordQuery {
  /** What was asked, as it was typed or heard. */
  query: string
  /** The most hits to return. */
  limit: number
  /** Only chunks from these sources; from every source when omitted. */
  sources?: readonly string[]
  /** Only chunks whose time is this or later. */
  since?: string
  /** Only chunks whose time is this or earlier. */
  until?: string
  /** No chunk of this meeting's own lines. A search by key takes no notice: a line of a meeting has no key. */
  exceptMeeting?: string
}

export interface KeywordHit {
  chunkRowid: number
  chunkId: string
  /** How well the chunk matches the words of the query; greater is better. */
  score: number
}

// A word in a title says what a chunk is about; a word in its text only that the chunk mentions it.
const TITLE_WEIGHT = 4
const TEXT_WEIGHT = 1
const SNIPPET_TOKENS = 32
const WORD = /[\p{L}\p{N}]+/gu
// An issue key such as ENG-101 that is a word by itself, or a number written like #214.
const KEY = /(?<![\p{L}\p{N}-])\p{L}[\p{L}\p{N}]*-\d+(?![\p{L}\p{N}-])|#\d+(?![\p{L}\p{N}])/gu
// Words a question is built with and that say nothing of what it is about.
const STOP_WORDS: ReadonlySet<string> = new Set(
  `a an and are as at be but by did do does for from had has have how in is it of on or that the their there this to was were
   what when where which who whom whose why will with`.split(/\s+/)
)
/** How many words a keyword search leaves out of a question: what a benchmark's made-up questions have to leave out, and no more. */
export const STOP_WORD_COUNT = STOP_WORDS.size
// What a chunk has to pass to be found: the sources and the times asked for, and an account that is not being removed,
// which is searched no more though its chunks leave the index only a few at a time.
const CHUNK_FILTERS = `(?2 IS NULL OR c.source IN (SELECT value FROM json_each(?2)))
  AND (?3 IS NULL OR c.ts >= ?3)
  AND (?4 IS NULL OR c.ts <= ?4)
  AND c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')`
// The chunks of every object that has one of the keys: such an object is a unit by itself, under the key `object:<id>`. A
// removed one has no chunk, since its removal took them as it was stored, so no head is asked here whether it is a removal.
const KEYED_CHUNKS = `FROM object_head h
  JOIN chunk c ON c.account_id = h.account_id AND c.source = h.source AND c.unit_key = 'object:' || h.object_id
  WHERE h.key IN (SELECT value FROM json_each(?1))`
const RANKED = `chunk_fts MATCH ?1 AND chunk_fts.rank MATCH 'bm25(${TITLE_WEIGHT}, ${TEXT_WEIGHT})'`
// The full-text table comes first in the join and scores each match itself, so a chunk's row is read only for a match that is taken.
const MATCHES = `SELECT c.rowid AS chunkRowid, c.id AS chunkId, -chunk_fts.rank AS score
  FROM chunk_fts CROSS JOIN chunk c ON c.rowid = chunk_fts.rowid WHERE ${RANKED} AND ${CHUNK_FILTERS}`
// Ordered by nothing but that table's own rank, the matches arrive best first and the search ends at the limit. Ranked
// after the join, every match would have its chunk read, and a search would cost as much as its words are common.
const BEST_MATCHES = `${MATCHES} AND chunk_fts.rowid NOT IN (SELECT value FROM json_each(?6)) ORDER BY chunk_fts.rank LIMIT ?5`
const MATCHES_AMONG = `${MATCHES} AND chunk_fts.rowid IN (SELECT value FROM json_each(?5))`
// Where no chunk is left out, the best matches are the best chunks: only so many are kept as are asked for, which spares
// the full-text table sorting every match, and only their chunks are read.
const bestOf = (matches: string): string =>
  `WITH best AS MATERIALIZED (SELECT rowid, rank FROM chunk_fts WHERE ${matches} ORDER BY rank, rowid LIMIT ?2)
   SELECT c.rowid AS chunkRowid, c.id AS chunkId, -best.rank AS score FROM best CROSS JOIN chunk c ON c.rowid = best.rowid`
const BEST_OF_ALL = bestOf(RANKED)
// With rows left out, each match is held against them before it is kept: asked this way only when some are.
const BEST_OF_OTHERS = bestOf(`${RANKED} AND rowid NOT IN (SELECT value FROM json_each(?3))`)

/**
 * Finds the chunks that hold any word of the query, best first. A chunk of an object the query names by its key, such
 * as ENG-101 or #214, comes before every other, whatever its score.
 */
export function searchKeyword(db: Db, { query, limit, sources, since, until, exceptMeeting }: KeywordQuery): KeywordHit[] {
  const match = matchExpression(query)
  if (match === undefined) return []
  const filters = [sources === undefined ? null : JSON.stringify(sources), since ?? null, until ?? null]
  const keyed = keyedChunkRowids(db, keysIn(query))
  const named = keyed.length === 0 ? [] : db.all<KeywordHit>(MATCHES_AMONG, match, ...filters, JSON.stringify(keyed)).sort(bestFirst)
  const namedRows = new Set(named.map((hit) => hit.chunkRowid))
  const best = bestMatches(db, match, filters, limit, exceptMeeting === undefined ? [] : meetingChunkRowids(db, exceptMeeting))
  return [...named, ...best.filter((hit) => !namedRows.has(hit.chunkRowid)).sort(bestFirst)].slice(0, limit)
}

/** The best matches among the chunks the filters leave, without the rows in `leftOut`: those make room before the limit. */
function bestMatches(db: Db, match: string, filters: (string | null)[], limit: number, leftOut: number[]): KeywordHit[] {
  const without = JSON.stringify(leftOut)
  if (filters.some((filter) => filter !== null) || listRemovals(db).length > 0) {
    return db.all<KeywordHit>(BEST_MATCHES, match, ...filters, limit, without)
  }
  return leftOut.length === 0 ? db.all<KeywordHit>(BEST_OF_ALL, match, limit) : db.all<KeywordHit>(BEST_OF_OTHERS, match, limit, without)
}

/**
 * The chunks of every live object the query names by its key, in the order of their rows, each with the score 1. A key
 * is looked for as it was typed and in capitals.
 */
export function searchKeys(db: Db, { query, limit, sources, since, until }: KeywordQuery): KeywordHit[] {
  const keys = keysIn(query)
  if (keys.length === 0) return []
  return db.all<KeywordHit>(
    `SELECT c.rowid AS chunkRowid, c.id AS chunkId, 1 AS score ${KEYED_CHUNKS} AND ${CHUNK_FILTERS} ORDER BY c.rowid LIMIT ?5`,
    JSON.stringify(keys),
    sources === undefined ? null : JSON.stringify(sources),
    since ?? null,
    until ?? null,
    limit
  )
}

/** The keys a text names, such as ENG-101 or #214, each as it is written there. */
export function namedKeys(text: string): string[] {
  return text.match(KEY) ?? []
}

/**
 * The stretch of a chunk's text that shows best what the query matched there, on one line; the start of the text when
 * only the title matched, and empty when nothing did.
 */
export function keywordSnippet(db: Db, query: string, chunkRowid: number): string {
  const match = matchExpression(query)
  if (match === undefined) return ""
  const row = db.get<{ snippet: string }>(
    `SELECT snippet(chunk_fts, 1, '', '', '…', ${SNIPPET_TOKENS}) AS snippet FROM chunk_fts WHERE chunk_fts MATCH ? AND rowid = ?`,
    match,
    // The full-text table takes a row id only as an integer: given a number, which is bound as a real, it matches every row.
    BigInt(chunkRowid)
  )
  return (row?.snippet ?? "").replace(/\s+/g, " ").trim()
}

/**
 * The query as the full-text engine is given it: each word quoted, so that nothing typed is read as query syntax, and
 * joined by OR. Undefined when no word is left to look for.
 */
function matchExpression(query: string): string | undefined {
  const words = (query.toLowerCase().match(WORD) ?? []).filter((word) => !STOP_WORDS.has(word))
  return words.length === 0 ? undefined : [...new Set(words)].map((word) => `"${word}"`).join(" OR ")
}

/** The keys the query names, each as it was typed and in capitals: sources write issue keys in capitals, people often do not. */
function keysIn(query: string): string[] {
  return [...new Set(namedKeys(query).flatMap((key) => [key, key.toUpperCase()]))]
}

function keyedChunkRowids(db: Db, keys: string[]): number[] {
  if (keys.length === 0) return []
  return db.all<{ rowid: number }>(`SELECT c.rowid ${KEYED_CHUNKS}`, JSON.stringify(keys)).map((row) => row.rowid)
}

/** Orders hits best first; those that match equally well come in the order of their rows. */
function bestFirst(first: KeywordHit, second: KeywordHit): number {
  return second.score - first.score || first.chunkRowid - second.chunkRowid
}
