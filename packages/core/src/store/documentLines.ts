import { createHash } from "node:crypto"
import type { Db } from "./database"
import type { ObjectRef } from "./events"

/** Since when lines of a document have stood in it, each by its words as `lineWords` gives them: an instant as the log writes one. */
export type LineTimes = ReadonlyMap<string, string>

/** How many versions of a document are read at a time: a long history is never held at once. */
export const VERSIONS_A_READ = 100

// Every version of a document carries its words under `text`.
const VERSION_TEXT = "CASE json_type(payload_json, '$.text') WHEN 'text' THEN payload_json ->> '$.text' END"
// The versions of one document whose words are kept, as the log orders them in time: by when each was saved, then as stored.
const KEPT_VERSIONS = "account_id = ? AND source = ? AND object_id = ? AND kind = 'document' AND payload_json IS NOT NULL"

interface Version {
  seq: number
  occurredAt: string
  text: string | null
}

/** A document's version in the order of time: when it was saved, then its place in the log. */
interface Place {
  seq: number
  at: string
}

/** A line's words as two versions' lines are compared: each run of blanks made one space, and none at either end. */
export function lineWords(line: string): string {
  return line.replace(/\s+/g, " ").trim()
}

/**
 * Notes, for one document, since when each line of its kept versions has stood in it: the time of the earliest version of the run
 * of versions, in time order, that ends at the latest one holding it. Versions stored since it last ran are read on from the latest
 * it had read, each line costing one statement; one older than that has every kept version read again. Returns how many it read.
 */
export function noteLineTimes(db: Db, ref: ObjectRef): number {
  const { accountId, source, objectId } = ref
  const seen = db.get<{ throughSeq: number; latestSeq: number; latestAt: string }>(
    `SELECT through_seq AS throughSeq, latest_seq AS latestSeq, latest_at AS latestAt FROM document_line_seen
     WHERE account_id = ? AND source = ? AND object_id = ?`,
    accountId,
    source,
    objectId
  )
  const behind =
    seen !== undefined &&
    db.get(
      `SELECT 1 AS found FROM source_event WHERE ${KEPT_VERSIONS} AND seq > ? AND (occurred_at < ? OR (occurred_at = ? AND seq < ?))`,
      accountId,
      source,
      objectId,
      seen.throughSeq,
      seen.latestAt,
      seen.latestAt,
      seen.latestSeq
    ) !== undefined
  if (behind) forgetLineTimes(db, ref)
  const from = seen === undefined || behind ? undefined : seen
  // Every version after the latest one read in time order was stored after it was read, as one before it would have been read then.
  let latest: Place | undefined = from === undefined ? undefined : { seq: from.latestSeq, at: from.latestAt }
  let through = from?.throughSeq ?? 0
  let read = 0
  for (;;) {
    const after = latest ?? { seq: 0, at: "" }
    const versions = db.all<Version>(
      `SELECT seq, occurred_at AS occurredAt, ${VERSION_TEXT} AS text FROM source_event
       WHERE ${KEPT_VERSIONS} AND (occurred_at > ? OR (occurred_at = ? AND seq > ?)) ORDER BY occurred_at, seq LIMIT ?`,
      accountId,
      source,
      objectId,
      after.at,
      after.at,
      after.seq,
      VERSIONS_A_READ
    )
    for (const version of versions) {
      noteVersion(db, ref, version, latest?.seq)
      latest = { seq: version.seq, at: version.occurredAt }
      through = Math.max(through, version.seq)
    }
    read += versions.length
    if (versions.length < VERSIONS_A_READ) break
  }
  if (latest === undefined || read === 0) return 0
  db.run(
    `INSERT INTO document_line_seen (account_id, source, object_id, through_seq, latest_seq, latest_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, source, object_id) DO UPDATE SET
       through_seq = excluded.through_seq, latest_seq = excluded.latest_seq, latest_at = excluded.latest_at`,
    accountId,
    source,
    objectId,
    through,
    latest.seq,
    latest.at
  )
  return read
}

/** Since when each of the lines given has stood in the document, by its words; a line no kept version of it held has none. */
export function lineTimes(db: Db, { accountId, source, objectId }: ObjectRef, lines: readonly string[]): Map<string, string> {
  const byHash = new Map([...new Set(lines.map(lineWords))].filter((line) => line !== "").map((line) => [lineHash(line), line]))
  if (byHash.size === 0) return new Map()
  const rows = db.all<{ lineHash: string; firstAt: string }>(
    `SELECT line_hash AS lineHash, first_at AS firstAt FROM document_line
     WHERE account_id = ? AND source = ? AND object_id = ? AND line_hash IN (SELECT value FROM json_each(?))`,
    accountId,
    source,
    objectId,
    JSON.stringify([...byHash.keys()])
  )
  const times = new Map<string, string>()
  for (const { lineHash: hash, firstAt } of rows) {
    const line = byHash.get(hash)
    if (line !== undefined) times.set(line, firstAt)
  }
  return times
}

/** Forgets when a document's lines were written: for a deletion, which erases the content they are hashes of. */
export function forgetLineTimes(db: Db, { accountId, source, objectId }: ObjectRef): void {
  db.run("DELETE FROM document_line WHERE account_id = ? AND source = ? AND object_id = ?", accountId, source, objectId)
  db.run("DELETE FROM document_line_seen WHERE account_id = ? AND source = ? AND object_id = ?", accountId, source, objectId)
}

/**
 * Notes the line times of every document whose kept versions hold one the store has not read, each document in a transaction of its
 * own, but of an account on its way out. Returns how many documents it read.
 */
export function noteOwedLineTimes(db: Db): number {
  // A store opened at a schema from before the tables, as a test of an older store's start opens one, has nowhere to note them.
  if (db.get("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = 'document_line_seen'") === undefined) return 0
  const owed = db.all<ObjectRef>(
    `SELECT h.account_id AS accountId, h.source, h.object_id AS objectId FROM object_head h
     LEFT JOIN document_line_seen s ON s.account_id = h.account_id AND s.source = h.source AND s.object_id = h.object_id
     WHERE h.kind = 'document' AND h.account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
       AND EXISTS (
         SELECT 1 FROM source_event e
         WHERE e.account_id = h.account_id AND e.source = h.source AND e.object_id = h.object_id AND e.kind = 'document'
           AND e.payload_json IS NOT NULL AND e.seq > coalesce(s.through_seq, 0)
       )`
  )
  for (const document of owed) db.transaction(() => noteLineTimes(db, document))
  return owed.length
}

/**
 * Notes one version, the next in time order after the one `previous` names: a line the previous version also held goes on in its
 * run, and any other begins one at this version's time. A line held twice counts once.
 */
function noteVersion(db: Db, { accountId, source, objectId }: ObjectRef, { seq, occurredAt, text }: Version, previous?: number): void {
  const lines = new Set((text ?? "").split("\n").map(lineWords))
  lines.delete("")
  for (const line of lines) {
    db.run(
      `INSERT INTO document_line (account_id, source, object_id, line_hash, first_at, last_seq) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, source, object_id, line_hash) DO UPDATE SET
         first_at = CASE WHEN document_line.last_seq = ? THEN document_line.first_at ELSE excluded.first_at END,
         last_seq = excluded.last_seq`,
      accountId,
      source,
      objectId,
      lineHash(line),
      occurredAt,
      seq,
      previous ?? -1
    )
  }
}

function lineHash(words: string): string {
  return createHash("sha256").update(words).digest("hex")
}
