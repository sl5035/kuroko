import { describe, expect, test } from "vitest"
import { openStore, removeOrphanVectors, writeVectors } from "../../../src/store"
import type { Db, SqlValue } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import { FakeClock, MemoryLogger } from "../../../src/testing/index"
import { embeddings, fullVectorRows, storedVectors, wordIndex, wordVector } from "../../index/support"
import { ownTempHome } from "../../platform/support"
import { closing } from "../support"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  insert,
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  TIME
} from "./support"

const NAME = "removed_objects_chunks"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema of the build that left a removed object's chunks to a cut: the rows here are written as that build wrote them.
const LEFT_AT = MIGRATIONS.findIndex((migration) => migration.name === "chunk_objects")
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const ACCOUNT = "acct-work"
const SIDE_ACCOUNT = "acct-side"
// The tables the migration takes rows from or changes rows of. The full-text index keeps tables of its own, which follow the chunks.
const TOUCHED = ["chunk", "chunk_embedding", "chunk_object", "embed_queue", "job"]
const ROTATE_THE_KEYS = { source: "linear", unitKey: "object:issue-1", unitKind: "issue", title: "ENG-142 Rotate the signing keys" }
const FIX_THE_LOGIN = { source: "linear", unitKey: "object:issue-7", unitKind: "issue", title: "ENG-148 Fix the login page" }

type Op = "upsert" | "tombstone" | "absent"
type Content = Record<string, string>
type Row = Record<string, SqlValue>
type JobStatus = "pending" | "running" | "done" | "failed"

/** Names one object of a source, with its kind: an object of the helpers' account unless it says another. */
interface SourceObject {
  accountId?: string
  source: string
  kind: string
  objectId: string
}

interface Unit {
  source: string
  unitKey: string
  unitKind: string
  title: string
}

interface Cut extends Unit {
  id: string
  ordinal?: number
  text?: string
}

/** An object a chunk's span names, with the place in the log of the version it was cut from. */
type CutFrom = [objectId: string, eventSeq: number]

function issue(objectId: string): SourceObject {
  return { source: "linear", kind: "issue", objectId }
}

function comment(objectId: string): SourceObject {
  return { source: "linear", kind: "comment", objectId }
}

function message(objectId: string): SourceObject {
  return { source: "slack", kind: "message", objectId }
}

function line(objectId: string): SourceObject {
  return { source: "meeting", kind: "transcript_segment", objectId }
}

function account(id: string): Row {
  return { id, source: "fixture", label: "A made-up workspace", config_json: "{}", status: "connected", created_at: TIME }
}

/**
 * Stores one version of an object as the log holds it, and returns its place there. `said` is its content: null for a removal,
 * which has none, and for a version whose content a deletion has erased. The migration reads no time: all are given the same.
 */
function logged(db: Db, { accountId = ACCOUNT, source, kind, objectId }: SourceObject, op: Op, said: Content | null): number {
  const seq = (db.get<{ last: number }>("SELECT coalesce(max(seq), 0) AS last FROM source_event")?.last ?? 0) + 1
  insert(db, "source_event", {
    seq,
    event_id: `event-${seq}`,
    account_id: accountId,
    source,
    kind,
    object_id: objectId,
    source_version: `v${seq}`,
    op,
    via: "poll",
    occurred_at: TIME,
    received_at: TIME,
    actor_ref: null,
    content_hash: said === null ? "" : "none",
    visibility: "public",
    payload_json: said === null ? null : JSON.stringify(said)
  })
  return seq
}

/** Says which version of an object is its newest, and what that is: one it is live in, a deletion or an absence. */
function newest(db: Db, { accountId = ACCOUNT, source, kind, objectId }: SourceObject, op: Op, latestSeq: number): void {
  insert(db, "object_head", {
    account_id: accountId,
    source,
    object_id: objectId,
    kind,
    latest_seq: latestSeq,
    op,
    occurred_at: TIME,
    source_version: `v${latestSeq}`,
    created_at: TIME,
    parent_id: null,
    container_id: null,
    key: null
  })
}

/** An object that is live in the one version the log holds of it; returns that version's place in the log. */
function live(db: Db, of: SourceObject, said: Content): number {
  const seq = logged(db, of, "upsert", said)
  newest(db, of, "upsert", seq)
  return seq
}

/** An object deleted at its source: its newest version is the deletion, and the one before, whose place is returned, lost its content. */
function deleted(db: Db, of: SourceObject): number {
  const seq = logged(db, of, "upsert", null)
  newest(db, of, "tombstone", logged(db, of, "tombstone", null))
  return seq
}

/** An object out of sight: its newest version is the absence, and the one before, whose place is returned, keeps its content. */
function outOfSight(db: Db, of: SourceObject, said: Content): number {
  const seq = logged(db, of, "upsert", said)
  newest(db, of, "absent", logged(db, of, "absent", null))
  return seq
}

/** Stores a chunk as that build's cut wrote it, with no word on what its title was taken from: the migration before this one says that. */
function cut(db: Db, chunk: Cut, ...cutFrom: CutFrom[]): void {
  const spans = cutFrom.map(([objectId, eventSeq], index) => ({ objectId, eventSeq, start: index * 20, end: index * 20 + 19 }))
  insert(db, "chunk", {
    id: chunk.id,
    account_id: ACCOUNT,
    source: chunk.source,
    unit_key: chunk.unitKey,
    ordinal: chunk.ordinal ?? 0,
    unit_kind: chunk.unitKind,
    title: chunk.title,
    text: chunk.text ?? `What the chunk ${chunk.id} says.`,
    spans_json: JSON.stringify(spans),
    text_hash: "text-hash",
    meta_hash: "meta-hash",
    url: null,
    ts: TIME,
    visibility: "public",
    derivation_id: "derivation-1"
  })
}

/** Stores a job as the queue holds it: one that waits, one a runner holds, one given up at its fifth failure, or one marked as done. */
function queued(db: Db, job: { id: string; kind: string; key: string; payload: unknown }, status: JobStatus): void {
  insert(db, "job", {
    id: job.id,
    kind: job.kind,
    key: job.key,
    payload_json: JSON.stringify(job.payload),
    status,
    attempts: status === "failed" ? 5 : 0,
    run_at: TIME,
    locked_until: status === "running" ? "2026-10-10T09:05:00.000Z" : null,
    last_error: status === "failed" ? "ERR_SQLITE_ERROR" : null,
    created_at: TIME,
    updated_at: TIME
  })
}

/** Stores the cut of a unit in the queue, under the key and with the payload a cut has. */
function cutQueued(db: Db, id: string, { source, unitKey }: Unit, status: JobStatus): void {
  const unit = { accountId: ACCOUNT, source, unitKey }
  queued(db, { id, kind: "derive", key: JSON.stringify([ACCOUNT, source, unitKey]), payload: unit }, status)
}

/** Notes a vector of a chunk in the helpers' index and has the chunk wait for another, as one does whose text changed since. */
function embeddedAndQueued(db: Db, chunkId: string): void {
  const chunkRowid = db.get<{ rowid: number }>("SELECT rowid FROM chunk WHERE id = ?", chunkId)?.rowid ?? null
  const ofIndex = { chunk_rowid: chunkRowid, index_name: "chunk_vec_1" }
  insert(db, "chunk_embedding", { ...ofIndex, text_hash: "text-hash", embedded_at: TIME })
  insert(db, "embed_queue", { ...ofIndex, text_hash: "newer-text-hash", attempts: 0, next_at: TIME, last_error: null })
}

/** An item deleted at its source, whose chunk that build left to the cut of its unit: the cut waits, or was given up. */
function deletedItem(db: Db, cutIs: "pending" | "failed" = "pending"): void {
  const said = deleted(db, issue("issue-1"))
  cut(db, { ...ROTATE_THE_KEYS, id: "deleted-item", text: "The signing keys are rotated in the vault on Friday." }, ["issue-1", said])
  cutQueued(db, "cut-of-deleted-item", ROTATE_THE_KEYS, cutIs)
}

/** An item that went out of sight, and so keeps its content in the log: its chunk was left to the cut of its unit. */
function itemOutOfSight(db: Db): void {
  const unit = { source: "linear", unitKey: "object:issue-2", unitKind: "issue", title: "ENG-143 Order the new badges" }
  const said = outOfSight(db, issue("issue-2"), { title: "Order the new badges" })
  cut(db, { ...unit, id: "item-out-of-sight" }, ["issue-2", said])
  cutQueued(db, "cut-of-item-out-of-sight", unit, "pending")
}

/**
 * A stretch of a channel in one chunk of three messages, the second of which went out of sight. It keeps its content in the
 * log, so no version the chunk was cut from has lost any: the chunk goes for the object its second span names alone.
 */
function stretchWithMessageOutOfSight(db: Db): void {
  const unit = { source: "slack", unitKey: `window:C-desk:${TIME}`, unitKind: "window", title: "#desk, 2026-10-10 09:00" }
  const beside = live(db, message("m80"), { text: "The desks are booked." })
  const hidden = outOfSight(db, message("m81"), { text: "The door code is on the board." })
  const after = live(db, message("m82"), { text: "The lift is mended." })
  cut(db, { ...unit, id: "stretch-with-message-out-of-sight" }, ["m80", beside], ["m81", hidden], ["m82", after])
  cutQueued(db, "cut-of-stretch-with-message-out-of-sight", unit, "pending")
}

/** A comment that is live, cut while the item it was made on was: that item is deleted since, and the comment's own cut waits. */
function commentOnDeletedItem(db: Db): void {
  const unit = { source: "linear", unitKey: "object:c1", unitKind: "comment", title: "Comment on ENG-144 Move the standup" }
  deleted(db, issue("issue-3"))
  const said = live(db, comment("c1"), { parentId: "issue-3", text: "Ten o'clock suits everyone." })
  cut(db, { ...unit, id: "comment-on-deleted-item" }, ["c1", said])
  cutQueued(db, "cut-of-comment-on-deleted-item", unit, "pending")
}

/** A thread of two chunks whose first message is deleted since: the second holds a reply's words alone, under a title taken from it. */
function threadOfDeletedMessage(db: Db): void {
  const unit = { source: "slack", unitKey: "thread:m10", unitKind: "thread", title: "#launch: When does the rollout start?" }
  const opening = deleted(db, message("m10"))
  const reply = live(db, message("m11"), { text: "On Monday." })
  const later = live(db, message("m12"), { text: "Monday it is." })
  cut(db, { ...unit, id: "thread/0", ordinal: 0 }, ["m10", opening], ["m11", reply])
  cut(db, { ...unit, id: "thread/1", ordinal: 1 }, ["m12", later])
  cutQueued(db, "cut-of-thread", unit, "pending")
}

/** A stretch of a channel in two chunks, with a message of the first deleted since: the second holds another message's words alone. */
function stretchWithDeletedMessage(db: Db): void {
  const unit = { source: "slack", unitKey: `window:C-launch:${TIME}`, unitKind: "window", title: "#launch, 2026-10-10 09:00" }
  const gone = deleted(db, message("m20"))
  const beside = live(db, message("m21"), { text: "Lunch is at noon." })
  const after = live(db, message("m22"), { text: "The demo is at three." })
  cut(db, { ...unit, id: "stretch/0", ordinal: 0 }, ["m20", gone], ["m21", beside])
  cut(db, { ...unit, id: "stretch/1", ordinal: 1 }, ["m22", after])
  cutQueued(db, "cut-of-stretch", unit, "pending")
}

/**
 * A comment deleted and written anew since it was cut: the version its chunk was cut from has lost its content, so nothing says
 * which item the chunk's title was taken from. That item is deleted too, and the comment is live again.
 */
function commentCutFromErasedVersion(db: Db): void {
  const unit = { source: "linear", unitKey: "object:c2", unitKind: "comment", title: "Comment on ENG-145 Renew the certificate" }
  deleted(db, issue("issue-4"))
  const cutFrom = logged(db, comment("c2"), "upsert", null)
  logged(db, comment("c2"), "tombstone", null)
  newest(db, comment("c2"), "upsert", logged(db, comment("c2"), "upsert", { parentId: "issue-4", text: "It runs out in March." }))
  cut(db, { ...unit, id: "comment-cut-from-erased-version" }, ["c2", cutFrom])
  cutQueued(db, "cut-of-comment-cut-from-erased-version", unit, "pending")
}

/**
 * A stretch of a channel in one chunk of three messages, each live. The second was deleted and written anew since the cut: of
 * the versions the chunk was cut from, that one has lost its content, and it is neither the first of them nor the last.
 */
function stretchCutFromErasedVersion(db: Db): void {
  const unit = { source: "slack", unitKey: `window:C-ops:${TIME}`, unitKind: "window", title: "#ops, 2026-10-10 09:00" }
  const before = live(db, message("m70"), { text: "The pager is quiet." })
  const erased = logged(db, message("m71"), "upsert", null)
  logged(db, message("m71"), "tombstone", null)
  newest(db, message("m71"), "upsert", logged(db, message("m71"), "upsert", { text: "Written again." }))
  const after = live(db, message("m72"), { text: "The rota is out." })
  cut(db, { ...unit, id: "stretch-cut-from-erased-version" }, ["m70", before], ["m71", erased], ["m72", after])
  cutQueued(db, "cut-of-stretch-cut-from-erased-version", unit, "pending")
}

/**
 * Two items that each have a deletion behind their newest version, which erased the version before it. The chunk of the first
 * was cut from that older version, and the cut its newest version asked for still waits; the chunk of the second was cut from the newest.
 */
function deletionsBehindNewerVersions(db: Db): void {
  const venue = { source: "linear", unitKey: "object:issue-5", unitKind: "issue", title: "ENG-146 Pick the venue" }
  const caterer = { source: "linear", unitKey: "object:issue-6", unitKind: "issue", title: "ENG-147 Book the caterer" }
  const erased = logged(db, issue("issue-5"), "upsert", null)
  newest(db, issue("issue-5"), "upsert", logged(db, issue("issue-5"), "upsert", { title: "Pick the venue" }))
  logged(db, issue("issue-5"), "tombstone", null)
  cut(db, { ...venue, id: "cut-from-erased-version" }, ["issue-5", erased])
  cutQueued(db, "cut-of-erased-version", venue, "pending")
  logged(db, issue("issue-6"), "upsert", null)
  logged(db, issue("issue-6"), "tombstone", null)
  const kept = live(db, issue("issue-6"), { title: "Book the caterer" })
  cut(db, { ...caterer, id: "cut-from-newest-version" }, ["issue-6", kept])
}

/**
 * An object deleted and written anew: the version before the deletion lost its content, and the one after it is live. Returns
 * the place of each in the log.
 */
function writtenAnew(db: Db, of: SourceObject, said: Content): { erased: number; anew: number } {
  const erased = logged(db, of, "upsert", null)
  logged(db, of, "tombstone", null)
  const anew = logged(db, of, "upsert", said)
  newest(db, of, "upsert", anew)
  return { erased, anew }
}

/**
 * A thread of two chunks whose first message was deleted and written anew since the thread was cut: the second chunk holds a
 * reply's words alone, under a title taken from the version that lost its content. The cut the newer version asked for waits.
 */
function threadOfMessageWrittenAnew(db: Db): void {
  const unit = { source: "slack", unitKey: "thread:m30", unitKind: "thread", title: "#launch: Who holds the vault key?" }
  const opening = writtenAnew(db, message("m30"), { text: "Who waters the plants?" }).erased
  const reply = live(db, message("m31"), { text: "Maya does." })
  const later = live(db, message("m32"), { text: "Since Monday." })
  cut(db, { ...unit, id: "anew/0", ordinal: 0 }, ["m30", opening], ["m31", reply])
  cut(db, { ...unit, id: "anew/1", ordinal: 1 }, ["m32", later])
  cutQueued(db, "cut-of-thread-written-anew", unit, "pending")
}

/** The same of a thread whose first message was never read: its oldest reply stood in for it in the title, and was written anew. */
function threadOfStandInWrittenAnew(db: Db): void {
  const unit = { source: "slack", unitKey: "thread:m40", unitKind: "thread", title: "#launch: The vault key is under the mat." }
  const standIn = writtenAnew(db, message("m41"), { text: "Ask Maya for it." }).erased
  const later = live(db, message("m42"), { text: "Will do." })
  cut(db, { ...unit, id: "stand-in/0", ordinal: 0 }, ["m41", standIn])
  cut(db, { ...unit, id: "stand-in/1", ordinal: 1 }, ["m42", later])
  cutQueued(db, "cut-of-thread-of-stand-in", unit, "pending")
}

/** A thread whose first message was deleted and written anew before the thread was cut: its title is the newest version's. */
function threadCutFromNewestVersion(db: Db): void {
  const unit = { source: "slack", unitKey: "thread:m50", unitKind: "thread", title: "#launch: Who waters the plants?" }
  const opening = writtenAnew(db, message("m50"), { text: "Who waters the plants?" }).anew
  const reply = live(db, message("m51"), { text: "Theo does." })
  const later = live(db, message("m52"), { text: "On Fridays." })
  cut(db, { ...unit, id: "newest/0", ordinal: 0 }, ["m50", opening], ["m51", reply])
  cut(db, { ...unit, id: "newest/1", ordinal: 1 }, ["m52", later])
}

/**
 * A thread of two chunks with a reply in the first that was written anew since the thread was cut: the second is titled after
 * the first message, which is live.
 */
function threadWithReplyWrittenAnew(db: Db): void {
  const unit = { source: "slack", unitKey: "thread:m60", unitKind: "thread", title: "#launch: Where is the demo?" }
  const opening = live(db, message("m60"), { text: "Where is the demo?" })
  const reply = writtenAnew(db, message("m61"), { text: "In the big room." }).erased
  const later = live(db, message("m62"), { text: "At three." })
  cut(db, { ...unit, id: "reply-anew/0", ordinal: 0 }, ["m60", opening], ["m61", reply])
  cut(db, { ...unit, id: "reply-anew/1", ordinal: 1 }, ["m62", later])
  cutQueued(db, "cut-of-thread-with-reply-anew", unit, "pending")
}

/** What is live: an item, a comment made on it under a title that names it, and a stretch of a meeting of two lines. */
function whatIsLive(db: Db): void {
  const item = live(db, issue("issue-7"), { title: "Fix the login page" })
  const said = live(db, comment("c3"), { parentId: "issue-7", text: "The fix is merged." })
  const asked = live(db, line("meeting-1:0"), { text: "When does the rollout start?" })
  const answered = live(db, line("meeting-1:1"), { text: "On Monday." })
  const ofComment = { source: "linear", unitKey: "object:c3", unitKind: "comment", title: "Comment on ENG-148 Fix the login page" }
  const ofMeeting = { source: "meeting", unitKey: "meeting:meeting-1:0", unitKind: "meeting", title: "Launch review, 2026-10-10" }
  cut(db, { ...FIX_THE_LOGIN, id: "live-item" }, ["issue-7", item])
  cut(db, { ...ofComment, id: "comment-on-live-item" }, ["c3", said])
  cut(db, { ...ofMeeting, id: "meeting" }, ["meeting-1:0", asked], ["meeting-1:1", answered])
}

/** Objects that share the live item's id and are removed: one under another source of its account, one under another account. */
function removedElsewhere(db: Db): void {
  insert(db, "source_account", account(SIDE_ACCOUNT))
  deleted(db, { ...issue("issue-7"), source: "github" })
  outOfSight(db, { ...issue("issue-7"), accountId: SIDE_ACCOUNT }, { title: "Fix the login page" })
}

const EVERY_SCENE = [
  deletedItem,
  itemOutOfSight,
  stretchWithMessageOutOfSight,
  commentOnDeletedItem,
  threadOfDeletedMessage,
  stretchCutFromErasedVersion,
  stretchWithDeletedMessage,
  commentCutFromErasedVersion,
  deletionsBehindNewerVersions,
  threadOfMessageWrittenAnew,
  threadOfStandInWrittenAnew,
  threadCutFromNewestVersion,
  threadWithReplyWrittenAnew,
  whatIsLive,
  removedElsewhere
]

/**
 * A database as the build that left a removed object's chunks to a cut wrote it: the rows of the helpers, taken on to that
 * build's schema, then the rows of the scenes, and from there whatever migrations stand before this one, which name its chunks.
 */
function leftBy(...scenes: ((db: Db) => void)[]): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, LEFT_AT)
  for (const scene of scenes) scene(db)
  migrateTo(db, BEFORE)
  return db
}

/** The ids of the chunks the database holds, in the order they were stored. The helpers' own, `chunk-1`, is the first. */
function chunkIds(db: Db): string[] {
  return db.all<{ id: string }>("SELECT id FROM chunk ORDER BY rowid").map((chunk) => chunk.id)
}

/** Every row of the objects chunks name, each with the id of its chunk, which is null for a row whose chunk is gone. */
function names(db: Db): unknown[] {
  return db.all(
    `SELECT c.id AS chunk, o.account_id, o.source, o.object_id FROM chunk_object o LEFT JOIN chunk c ON c.rowid = o.chunk_rowid
     ORDER BY o.chunk_rowid, o.object_id`
  )
}

/** The rows that say a chunk of the helpers' account names these objects. */
function named(chunk: string, source: string, ...objectIds: string[]): unknown[] {
  return objectIds.map((object_id) => ({ chunk, account_id: ACCOUNT, source, object_id }))
}

/** The chunk of each row the full-text index holds, by its id: null for a row whose chunk is gone. */
function indexed(db: Db): (string | null)[] {
  return db
    .all<{ id: string | null }>("SELECT c.id FROM chunk_fts_docsize d LEFT JOIN chunk c ON c.rowid = d.id ORDER BY d.id")
    .map((row) => row.id)
}

/** The rows the full-text index finds by a word. It is asked alone, and answers from its own tables whether or not the chunk is there. */
function foundBy(db: Db, word: string): number[] {
  return db.all<{ rowid: number }>("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid", word).map((row) => row.rowid)
}

/** The chunk each row of a table that refers to chunks names, by its id: null for a row whose chunk is gone. */
function referredTo(db: Db, table: "chunk_embedding" | "embed_queue"): (string | null)[] {
  return db
    .all<{ id: string | null }>(`SELECT c.id FROM ${table} r LEFT JOIN chunk c ON c.rowid = r.chunk_rowid ORDER BY r.chunk_rowid`)
    .map((row) => row.id)
}

function job(db: Db, id: string): Row | undefined {
  return db.get<Row>("SELECT * FROM job WHERE id = ?", id)
}

/** The rows the full-text index keeps for itself: its segments, their directory and the length of each indexed row. */
function indexRows(db: Db): unknown[][] {
  return ["chunk_fts_data", "chunk_fts_idx", "chunk_fts_docsize"].map((table) => db.all(`SELECT * FROM ${table}`))
}

describe("the migration that rids a database of the chunks a removal had left to a cut", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of the tables that hold neither chunks, nor what refers to them, nor jobs", () => {
    const db = leftBy(...EVERY_SCENE)
    const others = tableNames(db).filter((table) => !TOUCHED.includes(table))
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("leaves a database in which no chunk is a removed object's as it was, the full-text index's own rows too", () => {
    const db = leftBy(whatIsLive)
    const tables = tableNames(db)
    const before = { rows: rowsOf(db, tables), index: indexRows(db) }

    migrateTo(db, BEFORE + 1)

    expect(chunkIds(db)).toEqual(["chunk-1", "live-item", "comment-on-live-item", "meeting"])
    expect(rowsOf(db, tables)).toEqual(before.rows)
    expect(indexRows(db)).toEqual(before.index)
  })

  test("adds no table, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = leftBy(...EVERY_SCENE)
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables)
    expect(strictTableNames(db)).toEqual(tables)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
  })

  test("takes away the chunk of a deleted item, with its names and its row of the full-text index, and leaves the cut that waits for its unit", () => {
    const db = leftBy(deletedItem)
    const before = { chunks: chunkIds(db), names: names(db), indexed: indexed(db), found: foundBy(db, "vault") }
    const jobs = rowsOf(db, ["job"])

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "deleted-item"],
      names: named("deleted-item", "linear", "issue-1"),
      indexed: ["chunk-1", "deleted-item"],
      found: [2]
    })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
    expect(indexed(db)).toEqual(["chunk-1"])
    expect(foundBy(db, "vault")).toEqual([])
    expect(rowsOf(db, ["job"])).toEqual(jobs)
    expect(job(db, "cut-of-deleted-item")).toMatchObject({ status: "pending", attempts: 0 })
  })

  test("takes away the chunk of an item whose cut was given up after five failures, and has that cut wait again with no failure counted", () => {
    const db = leftBy((left) => deletedItem(left, "failed"))
    const before = job(db, "cut-of-deleted-item")

    migrateTo(db, BEFORE + 1)

    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(before).toMatchObject({ status: "failed", attempts: 5, last_error: "ERR_SQLITE_ERROR" })
    expect(job(db, "cut-of-deleted-item")).toEqual({ ...before, status: "pending", attempts: 0, last_error: null })
  })

  test("leaves a given-up cut as it is beside a cut of its unit that waits or runs, and leaves a cut marked as done and a given-up job of another kind", () => {
    const db = leftBy((left) => {
      cutQueued(left, "cut-1-given-up", ROTATE_THE_KEYS, "failed")
      cutQueued(left, "cut-2-waiting", ROTATE_THE_KEYS, "pending")
      cutQueued(left, "cut-3-given-up", FIX_THE_LOGIN, "failed")
      cutQueued(left, "cut-4-running", FIX_THE_LOGIN, "running")
      // No build marks a job as done, it deletes the row: but the table allows the mark, and it is not a cut that was given up.
      cutQueued(left, "cut-5-done", { ...FIX_THE_LOGIN, unitKey: "object:issue-8" }, "done")
      queued(
        left,
        { id: "read-given-up", kind: "sync", key: `${ACCOUNT}:issues`, payload: { accountId: ACCOUNT, stream: "issues" } },
        "failed"
      )
    })
    const before = rowsOf(db, ["job"])

    migrateTo(db, BEFORE + 1)

    expect(before.job).toHaveLength(7)
    expect(rowsOf(db, ["job"])).toEqual(before)
  })

  test("has one cut wait again of two that were given up for one unit, the one asked for last: the queue holds one open job to a key", () => {
    const db = leftBy((left) => {
      // A job's id sorts by when the job was asked for.
      cutQueued(left, "cut-1-given-up", ROTATE_THE_KEYS, "failed")
      cutQueued(left, "cut-2-given-up", ROTATE_THE_KEYS, "failed")
    })
    const before = [job(db, "cut-1-given-up"), job(db, "cut-2-given-up")]

    migrateTo(db, BEFORE + 1)

    expect(job(db, "cut-1-given-up")).toEqual(before[0])
    expect(job(db, "cut-2-given-up")).toEqual({ ...before[1], status: "pending", attempts: 0, last_error: null })
  })

  test("has the cuts given up for two units both wait again, each with no failure counted", () => {
    const db = leftBy((left) => {
      cutQueued(left, "cut-1-given-up", ROTATE_THE_KEYS, "failed")
      cutQueued(left, "cut-2-given-up", FIX_THE_LOGIN, "failed")
    })
    const before = [job(db, "cut-1-given-up"), job(db, "cut-2-given-up")]

    migrateTo(db, BEFORE + 1)

    expect(job(db, "cut-1-given-up")).toEqual({ ...before[0], status: "pending", attempts: 0, last_error: null })
    expect(job(db, "cut-2-given-up")).toEqual({ ...before[1], status: "pending", attempts: 0, last_error: null })
  })

  test("takes away the chunk of an item that is out of sight, which keeps its content in the log", () => {
    const db = leftBy(itemOutOfSight)
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({ chunks: ["chunk-1", "item-out-of-sight"], names: named("item-out-of-sight", "linear", "issue-2") })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
    expect(db.all("SELECT payload_json FROM source_event WHERE object_id = 'issue-2' AND op = 'upsert'")).toEqual([
      { payload_json: '{"title":"Order the new badges"}' }
    ])
  })

  test("takes away a chunk of three messages when the second went out of sight, though no version it was cut from has lost its content", () => {
    const db = leftBy(stretchWithMessageOutOfSight)
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "stretch-with-message-out-of-sight"],
      names: named("stretch-with-message-out-of-sight", "slack", "m80", "m81", "m82")
    })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
    expect(db.all("SELECT object_id FROM source_event WHERE op = 'upsert' AND payload_json IS NULL")).toEqual([])
  })

  test("takes away a comment's chunk titled after a deleted item, and every chunk of a thread whose first message is deleted", () => {
    const db = leftBy(commentOnDeletedItem, threadOfDeletedMessage)
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "comment-on-deleted-item", "thread/0", "thread/1"],
      names: [
        ...named("comment-on-deleted-item", "linear", "c1", "issue-3"),
        ...named("thread/0", "slack", "m10", "m11"),
        // The words of this chunk are the second reply's alone: its title says how the thread opened.
        ...named("thread/1", "slack", "m10", "m12")
      ]
    })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
    expect(indexed(db)).toEqual(["chunk-1"])
  })

  test("takes away the chunk of a stretch of a channel that holds a deleted message's words, and leaves the stretch's other chunk with what refers to it", () => {
    const db = leftBy(stretchWithDeletedMessage, (left) => {
      for (const id of ["stretch/0", "stretch/1"]) embeddedAndQueued(left, id)
    })
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "stretch/0", "stretch/1"],
      names: [...named("stretch/0", "slack", "m20", "m21"), ...named("stretch/1", "slack", "m22")]
    })
    expect(chunkIds(db)).toEqual(["chunk-1", "stretch/1"])
    expect(names(db)).toEqual(named("stretch/1", "slack", "m22"))
    expect(referredTo(db, "chunk_embedding")).toEqual(["chunk-1", "stretch/1"])
    expect(referredTo(db, "embed_queue")).toEqual(["chunk-1", "stretch/1"])
    expect(job(db, "cut-of-stretch")).toMatchObject({ status: "pending", attempts: 0 })
  })

  test("takes away a comment's chunk cut from a version that has lost its content, though the comment is live again and nothing names its title's item", () => {
    const db = leftBy(commentCutFromErasedVersion)
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    // Nothing says any more that the title was taken from the deleted item, so no look for that item's chunks finds this one.
    expect(before).toEqual({
      chunks: ["chunk-1", "comment-cut-from-erased-version"],
      names: named("comment-cut-from-erased-version", "linear", "c2")
    })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
  })

  test("takes away a chunk of several messages when one of the versions it was cut from, and not the first, has lost its content, though each message is live", () => {
    const db = leftBy(stretchCutFromErasedVersion)
    const before = { chunks: chunkIds(db), names: names(db), removed: db.all("SELECT object_id FROM object_head WHERE op <> 'upsert'") }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "stretch-cut-from-erased-version"],
      names: named("stretch-cut-from-erased-version", "slack", "m70", "m71", "m72"),
      removed: []
    })
    expect(chunkIds(db)).toEqual(["chunk-1"])
    expect(names(db)).toEqual([])
    expect(job(db, "cut-of-stretch-cut-from-erased-version")).toMatchObject({ status: "pending", attempts: 0 })
  })

  test("takes away a chunk cut from a version that a deletion behind a newer version erased, and leaves a chunk cut from the newest version", () => {
    const db = leftBy(deletionsBehindNewerVersions)
    const before = { chunks: chunkIds(db), jobs: rowsOf(db, ["job"]) }

    migrateTo(db, BEFORE + 1)

    expect(before.chunks).toEqual(["chunk-1", "cut-from-erased-version", "cut-from-newest-version"])
    expect(chunkIds(db)).toEqual(["chunk-1", "cut-from-newest-version"])
    expect(names(db)).toEqual(named("cut-from-newest-version", "linear", "issue-6"))
    expect(rowsOf(db, ["job"])).toEqual(before.jobs)
  })

  test("takes away every chunk of a thread whose title was taken from a version that has lost its content, the first message's or that of the reply that stood in for it, and leaves a chunk whose title is a live version's", () => {
    const db = leftBy(threadOfMessageWrittenAnew, threadOfStandInWrittenAnew, threadCutFromNewestVersion, threadWithReplyWrittenAnew)
    const before = { chunks: chunkIds(db), names: names(db) }
    const kept = [...named("newest/0", "slack", "m50", "m51"), ...named("newest/1", "slack", "m50", "m52")]
    // The chunk that held the words of the reply's erased version goes: the one beside it holds another reply's, under the first message's.
    const besideErased = named("reply-anew/1", "slack", "m60", "m62")

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "anew/0", "anew/1", "stand-in/0", "stand-in/1", "newest/0", "newest/1", "reply-anew/0", "reply-anew/1"],
      names: [
        ...named("anew/0", "slack", "m30", "m31"),
        // The words of this chunk are the second reply's alone: its title says how the thread opened before the deletion.
        ...named("anew/1", "slack", "m30", "m32"),
        ...named("stand-in/0", "slack", "m41"),
        ...named("stand-in/1", "slack", "m41", "m42"),
        ...kept,
        ...named("reply-anew/0", "slack", "m60", "m61"),
        ...besideErased
      ]
    })
    expect(chunkIds(db)).toEqual(["chunk-1", "newest/0", "newest/1", "reply-anew/1"])
    expect(names(db)).toEqual([...kept, ...besideErased])
    expect(indexed(db)).toEqual(["chunk-1", "newest/0", "newest/1", "reply-anew/1"])
    expect(job(db, "cut-of-thread-written-anew")).toMatchObject({ status: "pending", attempts: 0 })
    expect(job(db, "cut-of-thread-of-stand-in")).toMatchObject({ status: "pending", attempts: 0 })
  })

  test("takes away the note of a vector and the place in the embedding queue of each chunk that went, and leaves those of the others", () => {
    const db = leftBy(deletedItem, itemOutOfSight, whatIsLive, (left) => {
      for (const id of ["deleted-item", "item-out-of-sight", "live-item"]) embeddedAndQueued(left, id)
    })
    const before = { embedded: referredTo(db, "chunk_embedding"), queued: referredTo(db, "embed_queue") }

    migrateTo(db, BEFORE + 1)

    // The helpers' chunk has a vector noted and waits for another as well.
    expect(before.embedded).toEqual(["chunk-1", "deleted-item", "item-out-of-sight", "live-item"])
    expect(before.queued).toEqual(before.embedded)
    expect(referredTo(db, "chunk_embedding")).toEqual(["chunk-1", "live-item"])
    expect(referredTo(db, "embed_queue")).toEqual(["chunk-1", "live-item"])
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
  })

  test("leaves what is live with its names: an item's chunk, a comment's on it and a meeting's, also where another source or account holds the item's id as removed", () => {
    const db = leftBy(whatIsLive, removedElsewhere)
    const before = { chunks: chunkIds(db), names: names(db) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({
      chunks: ["chunk-1", "live-item", "comment-on-live-item", "meeting"],
      names: [
        ...named("live-item", "linear", "issue-7"),
        ...named("comment-on-live-item", "linear", "c3", "issue-7"),
        ...named("meeting", "meeting", "meeting-1:0", "meeting-1:1")
      ]
    })
    expect(chunkIds(db)).toEqual(before.chunks)
    expect(names(db)).toEqual(before.names)
    expect(indexed(db)).toEqual(before.chunks)
  })

  test("leaves the vectors of the chunks that went to the start, which removes every vector whose chunk is gone: none of theirs is left then", () => {
    const { paths } = ownTempHome()
    const seams = { paths, clock: new FakeClock(Date.parse(TIME)), logger: new MemoryLogger() }
    // The store of the build from before, with the vector extension loaded as a core loads it.
    const left = closing(openStore({ ...seams, migrations: MIGRATIONS.slice(0, LEFT_AT) }))
    insert(left, "source_account", account(ACCOUNT))
    deletedItem(left)
    whatIsLive(left)
    const index = wordIndex(left)
    const vectors = [1, 2, 3, 4].map((chunkRowid) => ({
      chunkRowid,
      textHash: "text-hash",
      vector: wordVector(`the chunk in row ${chunkRowid}`)
    }))
    const written = writeVectors(left, index, vectors, TIME)
    left.close()

    // Opened by this build, as a core's start opens it: the migration runs, with every one after it.
    const db = closing(openStore(seams))
    const vectorRows = (): number[] => storedVectors(db, index).map((vector) => vector.rowid)
    const afterMigration = { chunks: chunkIds(db), vectors: vectorRows(), whole: fullVectorRows(db, index) }
    const removed = removeOrphanVectors(db)

    expect(written).toBe(4)
    // The migration cannot reach the extension's tables: the deleted item's vector, in the first row, is still in both.
    expect(afterMigration).toEqual({ chunks: ["live-item", "comment-on-live-item", "meeting"], vectors: [1, 2, 3, 4], whole: [1, 2, 3, 4] })
    expect(removed).toBe(1)
    expect(vectorRows()).toEqual([2, 3, 4])
    expect(fullVectorRows(db, index)).toEqual([2, 3, 4])
    expect(embeddings(db).map((noted) => noted.chunkRowid)).toEqual([2, 3, 4])
  })
})
