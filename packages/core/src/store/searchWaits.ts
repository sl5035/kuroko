import { KurokoError } from "../platform/errors"
import type { Db } from "./database"
import { WAITS_FOR_VECTOR } from "./vectors"

/** What of an account still waits to be searchable, in the three kinds of work that make it so. */
export interface SearchWaits {
  /** Units of its items that wait to be cut into chunks. */
  cuts: number
  /** Its chunks that wait for any of the work below, each once: so the count only falls as a reading's notes wait in its place. */
  chunks: number
  /** Its chunks, and the notes of its chunks, that wait for a vector. */
  vectors: number
  /** Its chunks that wait to be read for search. */
  readings: number
}

/** Which work is counted, and what of it runs now. */
export interface SearchWaitScope {
  /** The kind of the jobs that cut a unit into chunks. */
  cutKind: string
  /** The index whose vectors are made now; null while none is, when nothing waits for a vector. */
  index: string | null
  /** Whether a model reads chunks for search: while none does, nothing waits to be read. */
  reads: boolean
  /** The tries after which a chunk is set aside for a day: one set aside waits for nobody. */
  mostReadingTries: number
}

/** Counts what of one account still waits to be cut, embedded or read for search. */
export function countSearchWaits(db: Db, accountId: string, scope: SearchWaitScope): SearchWaits {
  const waits = db.get<SearchWaits>(
    `WITH waiting (chunk_rowid, work) AS (
       SELECT chunk_rowid, 'vector' FROM embed_queue WHERE index_name = ?3 AND ${WAITS_FOR_VECTOR}
       UNION ALL
       SELECT n.chunk_rowid, 'vector' FROM note_embed_queue q CROSS JOIN chunk_note n ON n.rowid = q.note_rowid
       WHERE q.index_name = ?3 AND q.${WAITS_FOR_VECTOR}
       UNION ALL
       SELECT chunk_rowid, 'reading' FROM note_queue WHERE ?4 AND attempts < ?5
     ),
     own AS (SELECT w.chunk_rowid, w.work FROM waiting w CROSS JOIN chunk c ON c.rowid = w.chunk_rowid WHERE c.account_id = ?2)
     SELECT (SELECT count(*) FROM job WHERE kind = ?1 AND status IN ('pending', 'running') AND json_extract(key, '$[0]') = ?2) AS cuts,
       (SELECT count(DISTINCT chunk_rowid) FROM own) AS chunks,
       (SELECT count(*) FROM own WHERE work = 'vector') AS vectors,
       (SELECT count(*) FROM own WHERE work = 'reading') AS readings`,
    scope.cutKind,
    accountId,
    scope.index,
    scope.reads ? 1 : 0,
    scope.mostReadingTries
  )
  if (waits === undefined) throw new KurokoError("counting what waits to be searchable returned no row")
  return waits
}
