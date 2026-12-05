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

/**
 * Finds the chunks that hold any word of the query, best first. A chunk of an object the query names by its key, such
 * as ENG-101 or #214, comes before every other, whatever its score.
 */
export function searchKeyword(db: Db, { query, limit, sources, since, until }: KeywordQuery): KeywordHit[] {
  const match = matchExpression(query)
  if (match === undefined) return []
  const sourceList = sources === undefined ? null : JSON.stringify(sources)
  // An account that is being removed is searched no more, though its chunks leave the index only a few at a time.
  return db.all<KeywordHit>(
    `SELECT c.rowid AS chunkRowid, c.id AS chunkId, -bm25(chunk_fts, ${TITLE_WEIGHT}, ${TEXT_WEIGHT}) AS score
     FROM chunk_fts JOIN chunk c ON c.rowid = chunk_fts.rowid
     WHERE chunk_fts MATCH ?1
       AND (?2 IS NULL OR c.source IN (SELECT value FROM json_each(?2)))
       AND (?3 IS NULL OR c.ts >= ?3)
       AND (?4 IS NULL OR c.ts <= ?4)
       AND c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY c.rowid IN (SELECT value FROM json_each(?5)) DESC, score DESC, c.rowid
     LIMIT ?6`,
    match,
    sourceList,
    since ?? null,
    until ?? null,
    JSON.stringify(keyedChunkRowids(db, keysIn(query))),
    limit
  )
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
  return [...new Set((query.match(KEY) ?? []).flatMap((key) => [key, key.toUpperCase()]))]
}

/** The chunks of every live object that has one of the keys. Such an object is a unit by itself, under the key `object:<id>`. */
function keyedChunkRowids(db: Db, keys: string[]): number[] {
  if (keys.length === 0) return []
  return db
    .all<{ rowid: number }>(
      `SELECT c.rowid FROM object_head h
       JOIN chunk c ON c.account_id = h.account_id AND c.source = h.source AND c.unit_key = 'object:' || h.object_id
       WHERE h.key IN (SELECT value FROM json_each(?)) AND h.op = 'upsert'`,
      JSON.stringify(keys)
    )
    .map((row) => row.rowid)
}
