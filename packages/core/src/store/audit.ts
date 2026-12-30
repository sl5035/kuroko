import type { MethodResult } from "@kuroko/protocol"
import { codeOf, type CodeStore } from "./code"
import type { Db } from "./database"
import { TURNED_AWAY } from "./modelCalls"

type Sends = MethodResult<"audit.sends">
type Read = MethodResult<"audit.reads">["reads"][number]

/** The reads of one actor for one purpose, or of one actor at one moment for none, as one entry of what was read. */
interface Entry {
  actor: string
  purposeRef: string | null
  /** When the reads were made, for those that named no purpose: they are told apart by it. Null for those that named one. */
  moment: string | null
  firstAt: string
  reads: number
  firstSeq: number
  lastSeq: number
}

// Each chunk an entry read, once, where first read; one gone, or of an account on its way out, as neither. The entry's own
// first and last reads bound the rows looked at, so that no entry reads through the whole record.
const EXCERPTS = `SELECT r.chunk_id AS chunkId, c.source, c.title FROM read_audit r
  LEFT JOIN chunk c ON c.id = r.chunk_id AND c.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
  WHERE r.seq BETWEEN ?1 AND ?2 AND r.at >= ?3 AND r.actor = ?4 AND r.purpose_ref IS ?5 AND (?6 IS NULL OR r.at = ?6)
  GROUP BY r.chunk_id ORDER BY min(r.seq)`

/** What the model calls and the speech-to-text streams at `since` or later came to, as `audit.sends` answers. */
export function sendsSince(db: Db, since: string): Sends {
  // A call an open breaker turned away was sent to no provider.
  const models = db.all<Sends["models"][number]>(
    `SELECT provider, role, count(*) AS calls, sum(outcome <> 'ok') AS failed, max(at) AS lastAt
     FROM model_call WHERE at >= ? AND error_code IS NOT ? GROUP BY provider, role ORDER BY provider, role`,
    since,
    TURNED_AWAY
  )
  const speech = db.all<Sends["speech"][number]>(
    `SELECT provider, channel, count(*) AS streams, sum(audio_ms) AS audioMs, sum(keyterms) AS keyterms, max(opened_at) AS lastAt
     FROM stt_usage WHERE opened_at >= ? GROUP BY provider, channel ORDER BY provider, channel`,
    since
  )
  return { models, speech }
}

/** The reads of the memory at `since` or later, newest first, at most `limit`, as `audit.reads` answers; `code` names the lines of code. */
export function readsSince(db: Db, since: string, limit: number, code?: Pick<CodeStore, "open">): Read[] {
  const entries = db.all<Entry>(
    `SELECT actor, purpose_ref AS purposeRef, CASE WHEN purpose_ref IS NULL THEN at END AS moment, min(at) AS firstAt,
       count(*) AS reads, min(seq) AS firstSeq, max(seq) AS lastSeq
     FROM read_audit WHERE at >= ? GROUP BY actor, purpose_ref, CASE WHEN purpose_ref IS NULL THEN at END
     ORDER BY lastSeq DESC LIMIT ?`,
    since,
    limit
  )
  return entries.map(({ actor, purposeRef, moment, firstAt, reads, firstSeq, lastSeq }) => ({
    at: firstAt,
    actor,
    purposeRef,
    question: questionOf(db, purposeRef),
    reads,
    excerpts: db
      .all<Read["excerpts"][number] & { chunkId: string }>(EXCERPTS, firstSeq, lastSeq, since, actor, purposeRef, moment)
      .map(({ chunkId, ...excerpt }) => (code && codeExcerpt(code, chunkId)) ?? excerpt)
  }))
}

/** Lines of code that were read, by their file as a copy holds it now; undefined for a chunk's id, and once the file has changed or gone. */
function codeExcerpt(code: Pick<CodeStore, "open">, id: string): Read["excerpts"][number] | undefined {
  const lines = codeOf(id)
  const opened = lines && code.open(lines)
  return opened && { source: "github", title: opened.title }
}

/** The question of the answer the reads were for, while that answer is kept and shown: a hidden one is told to no client. */
function questionOf(db: Db, purposeRef: string | null): string | null {
  if (purposeRef === null) return null
  const row = db.get<{ question: string }>("SELECT question FROM answer WHERE id = ? AND shown_at IS NOT NULL", purposeRef)
  return row?.question ?? null
}
