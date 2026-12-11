import { readAccount } from "./accounts"
import type { Db } from "./database"

export type EventOp = "upsert" | "tombstone" | "absent"
export type Visibility = "public" | "private" | "dm"

/** Names one object: an id is unique within its account and source. */
export interface ObjectRef {
  accountId: string
  source: string
  objectId: string
}

/** What orders the versions of an object: when each happened, and among those of one moment what the source calls them. */
export interface VersionRef {
  occurredAt: string
  sourceVersion: string
}

/** One version of an object, as it enters the log. */
export interface NewEvent extends ObjectRef {
  eventId: string
  kind: string
  sourceVersion: string
  op: EventOp
  via: string
  occurredAt: string
  receivedAt: string
  actorRef: string | null
  /** The hash of the content, and empty where the event holds none: a hash would tell whether a guess at an erased text is right. */
  contentHash: string
  visibility: Visibility
  /** Null for a removal, and for a version of an object that has since been deleted. */
  payloadJson: string | null
}

/** The newest version of an object. After a removal it keeps the object's kind and what placed it, so the unit it was in can be found. */
export interface ObjectHead extends ObjectRef {
  kind: string
  latestSeq: number
  op: EventOp
  occurredAt: string
  sourceVersion: string
  createdAt: string | null
  parentId: string | null
  containerId: string | null
  key: string | null
  /** The stream the newest version was read in; null for an object stored before streams were recorded. */
  stream: string | null
}

/** The newest version of an object, as much of it as a removal written for the object is named and timed after. */
export interface NewestVersion {
  kind: string
  op: EventOp
  occurredAt: string
  sourceVersion: string
  visibility: Visibility
}

/** A version of an object whose content the log holds, with what its event said beside the content. */
export interface KeptVersion extends VersionRef {
  /** What names the version among all events, and its place in the log. */
  eventId: string
  eventSeq: number
  kind: string
  via: string
  actorRef: string | null
  visibility: Visibility
  payloadJson: string
}

/** A stored version as a walk over an object's versions reads it: `text` is null where its content is erased or it holds none. */
export interface StoredVersion {
  eventSeq: number
  kind: string
  op: EventOp
  occurredAt: string
  visibility: Visibility
  text: string | null
}

/** Where a live object sits among the others: everything that decides which unit it belongs to. */
export interface Placement {
  kind: string
  objectId: string
  parentId: string | null
  /** The channel or repository the object is in; for a transcript line, its meeting. */
  containerId: string | null
  createdAt: string | null
  /** Whether a live message names this object as its parent. */
  hasReplies: boolean
  /** A transcript line's place in its meeting; null for every other kind. */
  seq: number | null
}

/** A live object's source with where the object sits: what names its unit among all the units of an account. */
export interface LivePlacement extends Placement {
  source: string
}

/** A live object with its content: the newest version of something that still exists at its source. */
export interface LiveMember extends Placement {
  eventId: string
  eventSeq: number
  occurredAt: string
  visibility: Visibility
  payloadJson: string
}

/** What a live object is called: the key and title of an issue or pull request, the title of a document. */
export interface ObjectName {
  /** The version that names it so. */
  eventId: string
  key: string | null
  title: string | null
}

type Flagged<T extends Placement> = Omit<T, "hasReplies"> & { hasReplies: number }

const HEAD_COLUMNS = `account_id AS accountId, source, object_id AS objectId, kind, latest_seq AS latestSeq, op, occurred_at AS occurredAt,
  source_version AS sourceVersion, created_at AS createdAt, parent_id AS parentId, container_id AS containerId, key, stream`

// The sequence number is read only for transcript lines, so a large document's content is never parsed to place it.
const PLACEMENT_COLUMNS = `h.kind, h.object_id AS objectId, h.parent_id AS parentId, h.container_id AS containerId,
  h.created_at AS createdAt,
  EXISTS (
    SELECT 1 FROM object_head r
    WHERE r.account_id = h.account_id AND r.source = h.source AND r.parent_id = h.object_id AND r.kind = 'message' AND r.op = 'upsert'
  ) AS hasReplies,
  CASE WHEN h.kind = 'transcript_segment' THEN json_extract(e.payload_json, '$.seq') END AS seq`

const MEMBER_COLUMNS = `${PLACEMENT_COLUMNS}, e.event_id AS eventId, h.latest_seq AS eventSeq, h.occurred_at AS occurredAt,
  e.visibility, e.payload_json AS payloadJson`

// Every kind of content carries its words under `text`.
const STORED_VERSION_COLUMNS = `seq AS eventSeq, kind, op, occurred_at AS occurredAt, visibility,
  CASE json_type(payload_json, '$.text') WHEN 'text' THEN payload_json ->> '$.text' END AS text`

const LIVE = `FROM object_head h JOIN source_event e ON e.seq = h.latest_seq WHERE h.account_id = ? AND h.source = ? AND h.op = 'upsert'`
// The trigger that holds the log to its one kind of update. Before it let a hash go with its content, it refused that too.
const UPDATE_RULE = "source_event_update_only_erases"
const HASH_OF_NOTHING = "payload_json IS NULL AND content_hash <> ''"

/** Appends an event and returns its place in the log, or undefined when the log already holds it. */
export function insertEvent(db: Db, event: NewEvent): number | undefined {
  // The log is asked first: an insert the engine ignores still uses up a sequence number, and a duplicate must change nothing.
  const inserted = db.run(
    `INSERT INTO source_event (event_id, account_id, source, kind, object_id, source_version, op, via, occurred_at, received_at,
       actor_ref, content_hash, visibility, payload_json)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM source_event WHERE event_id = ?)`,
    event.eventId,
    event.accountId,
    event.source,
    event.kind,
    event.objectId,
    event.sourceVersion,
    event.op,
    event.via,
    event.occurredAt,
    event.receivedAt,
    event.actorRef,
    event.contentHash,
    event.visibility,
    event.payloadJson,
    event.eventId
  )
  return inserted.changes === 1 ? inserted.lastInsertRowid : undefined
}

/**
 * Erases the content of every version of an object older than the given one, and the hash of that content with it, and
 * returns how many versions held any. The rows stay: that the object existed remains on record.
 */
export function erasePayloadsBefore(db: Db, { accountId, source, objectId }: ObjectRef, version: VersionRef): number {
  return db.run(
    `UPDATE source_event SET payload_json = NULL, content_hash = ''
     WHERE account_id = ? AND source = ? AND object_id = ? AND (occurred_at, source_version) < (?, ?) AND payload_json IS NOT NULL`,
    accountId,
    source,
    objectId,
    version.occurredAt,
    version.sourceVersion
  ).changes
}

/**
 * Clears the hash every event without content still has, and returns how many had one. For a database of any schema, before
 * it is copied: a log that lets no hash go is put back under its own rule, and one that never held such a hash is not written to.
 */
export function clearErasedHashes(db: Db): number {
  const rule = db.get<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?", UPDATE_RULE)
  // A database from before the event log has no rule for it, and so no event.
  if (rule === undefined || db.get(`SELECT 1 AS found FROM source_event WHERE ${HASH_OF_NOTHING} LIMIT 1`) === undefined) return 0
  return db.transaction(() => {
    db.exec(`DROP TRIGGER ${UPDATE_RULE}`)
    const cleared = db.run(`UPDATE source_event SET content_hash = '' WHERE ${HASH_OF_NOTHING}`).changes
    db.exec(rule.sql)
    return cleared
  })
}

/**
 * Whether a text sorts after another as the queries here sort version names: code point by code point. `>` compares
 * UTF-16 units instead, and the two orders part once a name holds a character beyond the basic plane.
 */
export function sortsAfter(text: string, other: string): boolean {
  return Buffer.compare(Buffer.from(text), Buffer.from(other)) > 0
}

/** Whether the log holds a version of an object that is newer than the given one and is the given kind of change. */
export function hasLaterVersion(db: Db, { accountId, source, objectId }: ObjectRef, version: VersionRef, op: EventOp): boolean {
  const later = db.get(
    `SELECT 1 AS found FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND (occurred_at, source_version) > (?, ?) AND op = ? LIMIT 1`,
    accountId,
    source,
    objectId,
    version.occurredAt,
    version.sourceVersion,
    op
  )
  return later !== undefined
}

/**
 * Whether the log holds a version with content of an object under a kind that is none of the given ones. A version that a
 * deletion emptied still says its kind, and counts; a removal names a kind and has no content, and does not.
 */
export function hasContentOfAnotherKind(db: Db, { accountId, source, objectId }: ObjectRef, kinds: readonly string[]): boolean {
  const other = db.get(
    `SELECT 1 AS found FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND op = 'upsert' AND kind NOT IN (${kinds.map(() => "?").join(", ")}) LIMIT 1`,
    accountId,
    source,
    objectId,
    ...kinds
  )
  return other !== undefined
}

/** Whether what an object said is kept no longer: its source deleted it, or its account is removed or on its way out. */
export function isErased(db: Db, object: ObjectRef): boolean {
  const account = readAccount(db, object.accountId)
  return account === undefined || account.status === "disconnected" || readHead(db, object)?.op === "tombstone"
}

/**
 * Whether the log received a deletion of an object at or after `since`: of a deletion and a start of one millisecond, nothing says which
 * came first. Written anew, or deleted behind a newer version, the object is live again, and its newest version does not tell of it.
 */
export function deletionReceivedSince(db: Db, { accountId, source, objectId }: ObjectRef, since: string): boolean {
  const deletion = db.get(
    `SELECT 1 AS found FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND op = 'tombstone' AND received_at >= ? LIMIT 1`,
    accountId,
    source,
    objectId,
    since
  )
  return deletion !== undefined
}

/** Whether any of the objects is erased now, or the log received a deletion of it at or after `since`: what an answer is erased for. */
export function erasedSince(db: Db, objects: readonly ObjectRef[], since: string): boolean {
  return objects.some((object) => isErased(db, object) || deletionReceivedSince(db, object, since))
}

/** When each of the events named happened, by its place in the log; an event the log does not hold has no entry. */
export function eventTimes(db: Db, seqs: readonly number[]): Map<number, string> {
  if (seqs.length === 0) return new Map()
  const rows = db.all<{ seq: number; occurredAt: string }>(
    "SELECT seq, occurred_at AS occurredAt FROM source_event WHERE seq IN (SELECT value FROM json_each(?))",
    JSON.stringify([...new Set(seqs)])
  )
  return new Map(rows.map(({ seq, occurredAt }) => [seq, occurredAt]))
}

/** Who made each stored version, by the id its source gives a person; null where the version names nobody. */
export function versionActors(db: Db, eventSeqs: readonly number[]): Map<number, string | null> {
  if (eventSeqs.length === 0) return new Map()
  const rows = db.all<{ seq: number; actorRef: string | null }>(
    "SELECT seq, actor_ref AS actorRef FROM source_event WHERE seq IN (SELECT value FROM json_each(?))",
    JSON.stringify([...new Set(eventSeqs)])
  )
  return new Map(rows.map(({ seq, actorRef }) => [seq, actorRef]))
}

/** The visibility of each stored version named, read without its content; a number the log does not hold is left out. */
export function versionVisibilities(db: Db, eventSeqs: readonly number[]): Map<number, Visibility> {
  if (eventSeqs.length === 0) return new Map()
  const rows = db.all<{ seq: number; visibility: Visibility }>(
    "SELECT seq, visibility FROM source_event WHERE seq IN (SELECT value FROM json_each(?))",
    JSON.stringify([...new Set(eventSeqs)])
  )
  return new Map(rows.map(({ seq, visibility }) => [seq, visibility]))
}

/** The versions of an object whose content the log still holds, oldest first: after a deletion, those newer than it. */
export function keptVersions(db: Db, { accountId, source, objectId }: ObjectRef): KeptVersion[] {
  return db.all<KeptVersion>(
    `SELECT event_id AS eventId, seq AS eventSeq, kind, source_version AS sourceVersion, via, occurred_at AS occurredAt,
       actor_ref AS actorRef, visibility, payload_json AS payloadJson
     FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND payload_json IS NOT NULL
     ORDER BY occurred_at, source_version`,
    accountId,
    source,
    objectId
  )
}

/** One stored version, by its number in the log; undefined where the log holds none. */
export function storedVersion(db: Db, eventSeq: number): StoredVersion | undefined {
  return db.get<StoredVersion>(`SELECT ${STORED_VERSION_COLUMNS} FROM source_event WHERE seq = ?`, eventSeq)
}

/** The versions of an object stored before the one named, newest first in the log's order of the object, at most `limit`. */
export function versionsBefore(db: Db, { accountId, source, objectId }: ObjectRef, eventSeq: number, limit: number): StoredVersion[] {
  return db.all<StoredVersion>(
    `SELECT ${STORED_VERSION_COLUMNS} FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ?
       AND (occurred_at, source_version) < (SELECT occurred_at, source_version FROM source_event WHERE seq = ?)
     ORDER BY occurred_at DESC, source_version DESC
     LIMIT ?`,
    accountId,
    source,
    objectId,
    eventSeq,
    limit
  )
}

export function readHead(db: Db, { accountId, source, objectId }: ObjectRef): ObjectHead | undefined {
  return db.get<ObjectHead>(
    `SELECT ${HEAD_COLUMNS} FROM object_head WHERE account_id = ? AND source = ? AND object_id = ?`,
    accountId,
    source,
    objectId
  )
}

/** Stores an object's newest version, replacing the one before it. */
export function writeHead(db: Db, head: ObjectHead): void {
  db.run(
    `INSERT OR REPLACE INTO object_head (account_id, source, object_id, kind, latest_seq, op, occurred_at, source_version,
       created_at, parent_id, container_id, key, stream)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    head.accountId,
    head.source,
    head.objectId,
    head.kind,
    head.latestSeq,
    head.op,
    head.occurredAt,
    head.sourceVersion,
    head.createdAt,
    head.parentId,
    head.containerId,
    head.key,
    head.stream
  )
}

/** The newest version of an object, live or not, or undefined for an object never seen. */
export function newestVersion(db: Db, { accountId, source, objectId }: ObjectRef): NewestVersion | undefined {
  return db.get<NewestVersion>(
    `SELECT h.kind, h.op, h.occurred_at AS occurredAt, h.source_version AS sourceVersion, e.visibility
     FROM object_head h JOIN source_event e ON e.seq = h.latest_seq WHERE h.account_id = ? AND h.source = ? AND h.object_id = ?`,
    accountId,
    source,
    objectId
  )
}

/** Where an object sits, or undefined when it is not live: never seen, deleted, or out of sight. */
export function readPlacement(db: Db, { accountId, source, objectId }: ObjectRef): Placement | undefined {
  const row = db.get<Flagged<Placement>>(`SELECT ${PLACEMENT_COLUMNS} ${LIVE} AND h.object_id = ?`, accountId, source, objectId)
  return row === undefined ? undefined : unflag(row)
}

/**
 * Where an account's live objects sit, each with its source, in the order of source and id: at most `limit` of them,
 * those that follow `after` when it is given. No source has an empty name, so a page after nothing begins with the first.
 */
export function livePlacements(
  db: Db,
  page: { accountId: string; after?: Pick<ObjectRef, "source" | "objectId">; limit: number }
): LivePlacement[] {
  return db
    .all<Flagged<LivePlacement>>(
      `SELECT h.source, ${PLACEMENT_COLUMNS} FROM object_head h JOIN source_event e ON e.seq = h.latest_seq
       WHERE h.account_id = ? AND h.op = 'upsert' AND (h.source, h.object_id) > (?, ?)
       ORDER BY h.source, h.object_id LIMIT ?`,
      page.accountId,
      page.after?.source ?? "",
      page.after?.objectId ?? "",
      page.limit
    )
    .map(unflag)
}

/**
 * Some of the objects of the given kinds whose newest version the log holds, live, out of sight or deleted, at most `limit`, after
 * `after` in the order of account, source and id: for a rebuild, which reads them a page at a time. No kind gives none.
 */
export function objectsOfKinds(db: Db, kinds: readonly string[], page: { after?: ObjectRef; limit: number }): ObjectRef[] {
  return db.all<ObjectRef>(
    `SELECT account_id AS accountId, source, object_id AS objectId FROM object_head
     WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND (account_id, source, object_id) > (?, ?, ?)
     ORDER BY account_id, source, object_id LIMIT ?`,
    ...kinds,
    page.after?.accountId ?? "",
    page.after?.source ?? "",
    page.after?.objectId ?? "",
    page.limit
  )
}

/** What an object is called, or undefined when it is not live. */
export function liveName(db: Db, { accountId, source, objectId }: ObjectRef): ObjectName | undefined {
  return db.get<ObjectName>(
    `SELECT e.event_id AS eventId, h.key,
       CASE WHEN h.kind IN ('issue', 'pull_request', 'document') THEN json_extract(e.payload_json, '$.title') END AS title
     ${LIVE} AND h.object_id = ?`,
    accountId,
    source,
    objectId
  )
}

export function liveObject(db: Db, { accountId, source, objectId }: ObjectRef): LiveMember | undefined {
  const row = db.get<Flagged<LiveMember>>(`SELECT ${MEMBER_COLUMNS} ${LIVE} AND h.object_id = ?`, accountId, source, objectId)
  return row === undefined ? undefined : unflag(row)
}

/** The live object with this id and every live object that names it as its parent. */
export function liveThread(db: Db, ref: ObjectRef): LiveMember[] {
  // Two lookups, each by its own index: asked for either in one condition, the engine reads every head of the source.
  const root = liveObject(db, ref)
  const replies = db
    .all<Flagged<LiveMember>>(
      `SELECT ${MEMBER_COLUMNS} ${LIVE} AND h.parent_id = ? AND h.object_id <> ?`,
      ref.accountId,
      ref.source,
      ref.objectId,
      ref.objectId
    )
    .map(unflag)
  return root === undefined ? replies : [root, ...replies]
}

/** The live messages of a container that were created at or after `from` and before `before`, replies left out. */
export function liveMessagesCreated(
  db: Db,
  range: { accountId: string; source: string; containerId: string; from: string; before: string }
): LiveMember[] {
  return db
    .all<Flagged<LiveMember>>(
      `SELECT ${MEMBER_COLUMNS} ${LIVE} AND h.container_id = ? AND h.kind = 'message' AND h.created_at >= ? AND h.created_at < ?
         AND h.parent_id IS NULL`,
      range.accountId,
      range.source,
      range.containerId,
      range.from,
      range.before
    )
    .map(unflag)
}

/** The live transcript lines of a meeting whose sequence numbers lie at or after `fromSeq` and before `beforeSeq`. */
export function liveTranscriptLines(
  db: Db,
  range: { accountId: string; source: string; meetingId: string; fromSeq: number; beforeSeq: number }
): LiveMember[] {
  return db
    .all<Flagged<LiveMember>>(
      `SELECT ${MEMBER_COLUMNS} ${LIVE} AND h.container_id = ? AND h.kind = 'transcript_segment'
         AND json_extract(e.payload_json, '$.seq') >= ? AND json_extract(e.payload_json, '$.seq') < ?`,
      range.accountId,
      range.source,
      range.meetingId,
      range.fromSeq,
      range.beforeSeq
    )
    .map(unflag)
}

/** Where each live comment on an object sits. */
export function liveComments(db: Db, { accountId, source, objectId }: ObjectRef): Placement[] {
  return db
    .all<Flagged<Placement>>(`SELECT ${PLACEMENT_COLUMNS} ${LIVE} AND h.parent_id = ? AND h.kind = 'comment'`, accountId, source, objectId)
    .map(unflag)
}

/** The newest version of each live comment on an object, with the comment's id, in the order of the ids. */
export function liveCommentVersions(db: Db, { accountId, source, objectId }: ObjectRef): (NewestVersion & Pick<ObjectRef, "objectId">)[] {
  const comments = db.all<NewestVersion & Pick<ObjectRef, "objectId">>(
    `SELECT h.object_id AS objectId, h.kind, h.op, h.occurred_at AS occurredAt, h.source_version AS sourceVersion, e.visibility
     ${LIVE} AND h.parent_id = ? AND h.kind = 'comment'`,
    accountId,
    source,
    objectId
  )
  // Sorted here: asked to sort by the id, the engine may walk every head of the source in that order to find the few.
  return comments.sort((one, other) => (sortsAfter(one.objectId, other.objectId) ? 1 : -1))
}

// SQLite has no boolean: EXISTS answers 0 or 1.
function unflag<T extends Placement>(row: Flagged<T>): Omit<T, "hasReplies"> & { hasReplies: boolean } {
  return { ...row, hasReplies: row.hasReplies === 1 }
}
