import { createHash } from "node:crypto"
import type { Db } from "./database"
import type { ObjectRef } from "./events"

/** When lines of a document were first written, each by its words as `lineWords` gives them: an instant as the log writes one. */
export type LineTimes = ReadonlyMap<string, string>

// Every version of a document carries its words under `text`.
const VERSION_TEXT = "CASE json_type(payload_json, '$.text') WHEN 'text' THEN payload_json ->> '$.text' END"

/** A line's words as two versions' lines are compared: each run of blanks made one space, and none at either end. */
export function lineWords(line: string): string {
  return line.replace(/\s+/g, " ").trim()
}

/**
 * Notes, for one document, when each line of the versions the log keeps of it was first written: at the time of the earliest version
 * that holds it, whatever order the versions came in. Only the versions stored since it last ran are read. Returns how many.
 */
export function noteLineTimes(db: Db, { accountId, source, objectId }: ObjectRef): number {
  const seen = db.get<{ throughSeq: number }>(
    "SELECT through_seq AS throughSeq FROM document_line_seen WHERE account_id = ? AND source = ? AND object_id = ?",
    accountId,
    source,
    objectId
  )
  const versions = db.all<{ seq: number; occurredAt: string; text: string | null }>(
    `SELECT seq, occurred_at AS occurredAt, ${VERSION_TEXT} AS text FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND kind = 'document' AND payload_json IS NOT NULL AND seq > ?`,
    accountId,
    source,
    objectId,
    seen?.throughSeq ?? 0
  )
  if (versions.length === 0) return 0
  for (const { occurredAt, text } of versions) {
    const lines = new Set((text ?? "").split("\n").map(lineWords))
    lines.delete("")
    for (const line of lines) {
      db.run(
        `INSERT INTO document_line (account_id, source, object_id, line_hash, first_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account_id, source, object_id, line_hash) DO UPDATE SET first_at = min(first_at, excluded.first_at)`,
        accountId,
        source,
        objectId,
        lineHash(line),
        occurredAt
      )
    }
  }
  db.run(
    `INSERT INTO document_line_seen (account_id, source, object_id, through_seq) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, source, object_id) DO UPDATE SET through_seq = excluded.through_seq`,
    accountId,
    source,
    objectId,
    Math.max(...versions.map(({ seq }) => seq))
  )
  return versions.length
}

/** When each of the lines given was first written in the document, by its words; a line the document's kept versions never held has none. */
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

function lineHash(words: string): string {
  return createHash("sha256").update(words).digest("hex")
}
