import { RANK_CONSTANT } from "../index/fusion"
import { searchKeys, searchKeyword } from "../index/keyword"
import { MEANING_PLACES, RESERVED, WORD_DEPTH } from "../index/ranking"
import type { Db } from "../store/database"
import { ITEM_UNIT_KINDS } from "../store/notes"
import { fullTable, notesTable, vectorBytes, type VectorIndex } from "../store/vectors"

/** A chunk as the reference ranking places it. */
export interface ReferenceChunk {
  chunkRowid: number
  chunkId: string
  named: boolean
  settled: boolean | null
  own: number | null
  note: number | null
}

interface Scored {
  chunkRowid: number
  chunkId: string
  settled: number | null
  own: number | null
  note: number | null
}

/**
 * The ranking answers rest on, worked out with no first pass: every chunk of an account not on its way out is scored by its whole vector
 * and by every note of it, where the core's ranking scores only the chunks its first passes keep. A chunk a reading found settling nothing
 * goes behind the others, places by meaning and by word are fused, and the first three of the plain fusion follow the named item's, as in
 * the core's. The legs by key and by word are the core's own, which look at every chunk. Given no vector, nothing is scored by meaning.
 * What the core's ranking has to equal in its first chunks.
 */
export function referenceRanking(db: Db, index: VectorIndex, query: string, vector: Float32Array | undefined): ReferenceChunk[] {
  const named = new Set(searchKeys(db, { query, limit: WORD_DEPTH }).map((hit) => hit.chunkRowid))
  const keyword = searchKeyword(db, { query, limit: WORD_DEPTH })
  const wordRank = new Map(keyword.map((hit, rank) => [hit.chunkRowid, rank]))
  const found = new Set([...named, ...wordRank.keys()])
  const chunks = everyChunk(db, index, vector).filter((chunk) => chunk.own !== null || chunk.note !== null || found.has(chunk.chunkRowid))
  const placed = chunks.map((chunk) => {
    const meaning = chunk.own === null ? chunk.note : chunk.note === null ? chunk.own : Math.max(chunk.own, chunk.note)
    const group = (named.has(chunk.chunkRowid) ? 0 : 2) + (chunk.settled === 0 ? 1 : 0)
    return { chunk, meaning, group, score: 0 }
  })
  const byMeaning = (first: (typeof placed)[number], second: (typeof placed)[number]): number => {
    if (first.meaning !== null && second.meaning !== null && first.meaning !== second.meaning) return second.meaning - first.meaning
    if ((first.meaning === null) !== (second.meaning === null)) return first.meaning === null ? 1 : -1
    return first.chunk.chunkRowid - second.chunk.chunkRowid
  }
  const meaningPlace = new Map(
    placed
      .filter((chunk) => chunk.meaning !== null)
      .sort(byMeaning)
      .slice(0, MEANING_PLACES)
      .map((chunk, place) => [chunk.chunk.chunkRowid, place])
  )
  const worth = (place: number | undefined): number => (place === undefined ? 0 : 1 / (RANK_CONSTANT + place + 1))
  for (const chunk of placed) chunk.score = worth(meaningPlace.get(chunk.chunk.chunkRowid)) + worth(wordRank.get(chunk.chunk.chunkRowid))
  const ownPlace = new Map(
    placed
      .filter((chunk) => chunk.chunk.own !== null)
      .sort((first, second) => (second.chunk.own ?? 0) - (first.chunk.own ?? 0) || first.chunk.chunkRowid - second.chunk.chunkRowid)
      .slice(0, MEANING_PLACES)
      .map((chunk, place) => [chunk.chunk.chunkRowid, place])
  )
  const reserve = placed
    .filter((chunk) => !named.has(chunk.chunk.chunkRowid))
    .map((chunk) => ({ chunk, plain: worth(wordRank.get(chunk.chunk.chunkRowid)) + worth(ownPlace.get(chunk.chunk.chunkRowid)) }))
    .filter(({ plain }) => plain > 0)
    .sort((first, second) => second.plain - first.plain || first.chunk.chunk.chunkRowid - second.chunk.chunk.chunkRowid)
    .slice(0, RESERVED)
    .map(({ chunk }) => chunk)
  placed.sort((first, second) => first.group - second.group || second.score - first.score || byMeaning(first, second))
  const ordered = [
    ...placed.filter((chunk) => named.has(chunk.chunk.chunkRowid)),
    ...reserve,
    ...placed.filter((chunk) => !named.has(chunk.chunk.chunkRowid) && !reserve.includes(chunk))
  ]
  return ordered.map(({ chunk: { chunkRowid, chunkId, settled, own, note } }) => {
    return { chunkRowid, chunkId, named: named.has(chunkRowid), settled: settled === null ? null : settled === 1, own, note }
  })
}

/**
 * Every chunk of an account not on its way out, whether it settles something (1), nothing (0) or is not known to (null), and its cosines
 * with the vector, null without one.
 */
function everyChunk(db: Db, index: VectorIndex, vector: Float32Array | undefined): Scored[] {
  const cosine = vector === undefined ? "NULL" : "1 - vec_distance_cosine(whole.embedding, ?1)"
  const items = ITEM_UNIT_KINDS.map((kind) => `'${kind}'`).join(", ")
  return db.all<Scored>(
    `SELECT c.rowid AS chunkRowid, c.id AS chunkId,
       CASE WHEN c.unit_kind IN (${items}) THEN 1
         ELSE (SELECT r.settles FROM chunk_reading r WHERE r.chunk_rowid = c.rowid AND r.outcome = 'read') END AS settled,
       (SELECT ${cosine} FROM chunk_embedding e CROSS JOIN ${fullTable(index.name)} whole ON whole.rowid = e.chunk_rowid
        WHERE e.chunk_rowid = c.rowid AND e.index_name = ?2) AS own,
       (SELECT max(${cosine}) FROM chunk_note n
        CROSS JOIN note_embedding e ON e.note_rowid = n.rowid AND e.index_name = ?2
        CROSS JOIN ${fullTable(notesTable(index.name))} whole ON whole.rowid = n.rowid
        WHERE n.chunk_rowid = c.rowid) AS note
     FROM chunk c
     WHERE c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')`,
    vector === undefined ? null : vectorBytes(vector),
    index.name
  )
}
