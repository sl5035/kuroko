import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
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

const NAME = "chunk_objects"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const ACCOUNT = "acct-work"
const NO_OBJECT = /NOT NULL constraint failed: chunk_object.object_id/

interface Cut {
  id: string
  accountId?: string
  source: string
  unitKey: string
  ordinal?: number
  unitKind: string
  title: string
  /** What the title was taken from, for a chunk written under the schema that knows of it. */
  titleObjectId?: string | null
}

/** An object a chunk's span names, with the place in the log of the version it was cut from. */
type CutFrom = [objectId: string, eventSeq: number]

/**
 * A database as the build before this migration left it, holding the rows of the helpers: filled at the schema they were
 * written for, and taken on from there by whatever migrations stand between that schema and this one.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, BEFORE)
  return db
}

/** A chunk's row as a cut wrote it: without a word on its title's object, as a build from before did, unless the chunk has one. */
function rowOf(chunk: Cut, cutFrom: CutFrom[]): Record<string, SqlValue> {
  const spans = cutFrom.map(([objectId, eventSeq], index) => ({ objectId, eventSeq, start: index * 20, end: index * 20 + 19 }))
  return {
    id: chunk.id,
    account_id: chunk.accountId ?? ACCOUNT,
    source: chunk.source,
    unit_key: chunk.unitKey,
    ordinal: chunk.ordinal ?? 0,
    unit_kind: chunk.unitKind,
    title: chunk.title,
    text: `What the chunk ${chunk.id} says.`,
    spans_json: JSON.stringify(spans),
    text_hash: "text-hash",
    meta_hash: "meta-hash",
    url: null,
    ts: TIME,
    visibility: "public",
    derivation_id: "derivation-1",
    ...(chunk.titleObjectId === undefined ? {} : { title_object_id: chunk.titleObjectId })
  }
}

function cut(db: Db, chunk: Cut, ...cutFrom: CutFrom[]): void {
  insert(db, "chunk", rowOf(chunk, cutFrom))
}

/** Stores the one version of a comment, with its content or with none left of it, and returns its place in the log. */
function commented(db: Db, objectId: string, payload: { parentId: string; text: string } | null): number {
  insert(db, "source_event", {
    event_id: `event-of-${objectId}`,
    account_id: ACCOUNT,
    source: "linear",
    kind: "comment",
    object_id: objectId,
    source_version: "v1",
    op: "upsert",
    via: "poll",
    occurred_at: TIME,
    received_at: TIME,
    actor_ref: null,
    content_hash: payload === null ? "" : "none",
    visibility: "public",
    payload_json: payload === null ? null : JSON.stringify(payload)
  })
  return db.get<{ seq: number }>("SELECT max(seq) AS seq FROM source_event")?.seq ?? 0
}

/**
 * That database with chunks of every kind, as a build from before cut them. Of the versions they were cut from, the log holds
 * the comments' alone: the migration reads no other.
 */
function cutDatabase(): Db {
  const db = filledDatabase()
  const onItem = commented(db, "c1", { parentId: "issue-1", text: "The staging keys are done." })
  const onNothing = commented(db, "c2", { parentId: "issue-9", text: "Is anyone on this?" })
  const erased = commented(db, "c3", null)
  const thread = { source: "slack", unitKey: "thread:m10", unitKind: "thread", title: "#launch: When does the rollout start?" }
  const replies = { source: "slack", unitKey: "thread:m20", unitKind: "thread", title: "#launch: Sooner." }
  const comment = { source: "linear", unitKind: "comment" }
  const issue = { source: "linear", unitKey: "object:issue-1", unitKind: "issue", title: "ENG-142 Rotate the signing keys" }
  const stretch = { source: "slack", unitKey: `window:C-launch:${TIME}`, unitKind: "window", title: "#launch, 2026-10-10 09:00" }
  const meeting = { source: "meeting", unitKey: "meeting:meeting-1:0", unitKind: "meeting", title: "Launch review, 2026-10-10" }
  // Two replies dated before the first message sort before it: one fills the first chunk, the other opens the second. The
  // first message, m10, is in the second chunk of three alone, and neither opens nor closes it.
  cut(db, { ...thread, id: "thread/0", ordinal: 0 }, ["m08", 20])
  cut(db, { ...thread, id: "thread/1", ordinal: 1 }, ["m09", 21], ["m10", 22], ["m11", 23])
  cut(db, { ...thread, id: "thread/2", ordinal: 2 }, ["m12", 32])
  // The first message of this thread, m20, was gone when it was cut: its oldest reply stood in.
  cut(db, { ...replies, id: "replies/0", ordinal: 0 }, ["m21", 24], ["m22", 25])
  cut(db, { ...replies, id: "replies/1", ordinal: 1 }, ["m22", 25])
  cut(db, { ...comment, id: "comment-on-item", unitKey: "object:c1", title: "Comment on ENG-142 Rotate the signing keys" }, ["c1", onItem])
  cut(db, { ...comment, id: "comment-bare", unitKey: "object:c2", title: "Comment" }, ["c2", onNothing])
  cut(db, { ...comment, id: "comment-erased", unitKey: "object:c3", title: "Comment on ENG-150 Order the new badges" }, ["c3", erased])
  cut(db, { ...issue, id: "issue/0", ordinal: 0 }, ["issue-1", 26])
  cut(db, { ...issue, id: "issue/1", ordinal: 1 }, ["issue-1", 26])
  cut(db, { id: "document", source: "gdrive", unitKey: "doc:doc-1", unitKind: "document", title: "Launch plan › Goals" }, ["doc-1", 27])
  // Cut while m20 was still in this stretch, before it left for that thread: no cut has run here since.
  cut(db, { ...stretch, id: "stretch" }, ["m20", 28], ["m31", 29])
  cut(db, { ...meeting, id: "meeting" }, ["meeting-1:0", 30], ["meeting-1:1", 31])
  return db
}

function chunkColumns(db: Db): string[] {
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info('chunk') ORDER BY cid").map((column) => column.name)
}

/** What each chunk says its title was taken from, in the order the chunks were stored. */
function titleObjects(db: Db): [id: string, titleObjectId: string | null][] {
  return db
    .all<{ id: string; titleObjectId: string | null }>("SELECT id, title_object_id AS titleObjectId FROM chunk ORDER BY rowid")
    .map(({ id, titleObjectId }) => [id, titleObjectId])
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

/** The rows the full-text index keeps for itself: its segments, their directory and the length of each indexed row. */
function indexRows(db: Db): unknown[][] {
  return ["chunk_fts_data", "chunk_fts_idx", "chunk_fts_docsize"].map((table) => db.all(`SELECT * FROM ${table}`))
}

describe("the migration that has each chunk name the objects it holds words of", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = cutDatabase()
    const others = tableNames(db).filter((table) => table !== "chunk")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("a chunk stored before it gains a place for the object its title was taken from, and is otherwise what it was", () => {
    const db = cutDatabase()
    const columns = chunkColumns(db)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const chunks = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM chunk ORDER BY rowid`)
    const before = chunks()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(14)
    expect(chunks()).toEqual(before)
    expect(chunkColumns(db)).toEqual([...columns, "title_object_id"])
  })

  test("adds one table, chunk_object, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = cutDatabase()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual([...tables, "chunk_object"].sort())
    expect(strictTableNames(db)).toEqual([...tables, "chunk_object"].sort())
    expect(db.all("SELECT name FROM pragma_index_info('chunk_object_object') ORDER BY seqno")).toEqual([
      { name: "account_id" },
      { name: "source" },
      { name: "object_id" }
    ])
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("says of each chunk stored before it what its title was taken from: a thread's first message or the reply that stood in, what a comment was made on, and of every other chunk nothing", () => {
    const db = cutDatabase()

    migrateTo(db, BEFORE + 1)

    expect(titleObjects(db)).toEqual([
      // The helpers' chunk, a thread's that names no object at all.
      ["chunk-1", null],
      ["thread/0", "m10"],
      ["thread/1", "m10"],
      ["thread/2", "m10"],
      ["replies/0", "m21"],
      ["replies/1", "m21"],
      ["comment-on-item", "issue-1"],
      // Under the bare title a comment names nothing, whatever it was made on.
      ["comment-bare", null],
      // The version it was cut from holds no content any more, and nothing else says what it was made on.
      ["comment-erased", null],
      ["issue/0", null],
      ["issue/1", null],
      ["document", null],
      ["stretch", null],
      ["meeting", null]
    ])
  })

  test("names for each chunk stored before it the objects of its spans and the one its title was taken from, none twice", () => {
    const db = cutDatabase()

    migrateTo(db, BEFORE + 1)

    expect(names(db)).toEqual([
      ...named("thread/0", "slack", "m08", "m10"),
      ...named("thread/1", "slack", "m09", "m10", "m11"),
      ...named("thread/2", "slack", "m10", "m12"),
      ...named("replies/0", "slack", "m21", "m22"),
      ...named("replies/1", "slack", "m21", "m22"),
      ...named("comment-on-item", "linear", "c1", "issue-1"),
      ...named("comment-bare", "linear", "c2"),
      ...named("comment-erased", "linear", "c3"),
      ...named("issue/0", "linear", "issue-1"),
      ...named("issue/1", "linear", "issue-1"),
      ...named("document", "gdrive", "doc-1"),
      ...named("stretch", "slack", "m20", "m31"),
      ...named("meeting", "meeting", "meeting-1:0", "meeting-1:1")
    ])
  })

  test("keeps accounts and sources apart, though their threads share a key: each is named after its own", () => {
    const db = filledDatabase()
    insert(db, "source_account", {
      id: "acct-side",
      source: "fixture",
      label: "A made-up workspace",
      config_json: "{}",
      status: "connected",
      created_at: TIME
    })
    const thread = { source: "slack", unitKey: "thread:m20", unitKind: "thread", title: "#launch: Sooner." }
    // Two threads that were cut with their first message, and one of the same key cut with a reply standing in. It is stored
    // last, and its account and its source sort last: a look for its unit that left either out would come upon another's chunk first.
    cut(db, { ...thread, id: "of-another-account", accountId: "acct-side" }, ["m20", 24])
    cut(db, { ...thread, id: "of-another-source", source: "discord" }, ["m20", 25])
    cut(db, { ...thread, id: "replies" }, ["m21", 26])

    migrateTo(db, BEFORE + 1)

    expect(titleObjects(db).slice(1)).toEqual([
      ["of-another-account", "m20"],
      ["of-another-source", "m20"],
      ["replies", "m21"]
    ])
    expect(names(db)).toEqual([
      { chunk: "of-another-account", account_id: "acct-side", source: "slack", object_id: "m20" },
      ...named("of-another-source", "discord", "m20"),
      ...named("replies", "slack", "m21")
    ])
  })

  test("leaves the full-text index's own rows as they were: no chunk's title or text is written again", () => {
    const db = cutDatabase()
    const before = indexRows(db)

    migrateTo(db, BEFORE + 1)

    expect(before.every((rows) => rows.length > 0)).toBe(true)
    expect(indexRows(db)).toEqual(before)
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
  })

  test("a chunk written after it gets its names from the triggers: as it is stored, as its spans or its title's object change, and none once it is gone", () => {
    const db = filledDatabase()
    migrateTo(db, BEFORE + 1)
    const thread = { source: "slack", unitKey: "thread:m40", unitKind: "thread", title: "#launch: Later." }
    // The helpers' chunk, which names nothing, is in the first row: this one takes the second.
    const later = (...objectIds: string[]): unknown[] =>
      objectIds.map((object_id) => ({ chunk_rowid: 2, account_id: ACCOUNT, source: "slack", object_id }))
    const held = (): unknown[] | undefined => rowsOf(db, ["chunk_object"]).chunk_object

    cut(db, { ...thread, id: "later", titleObjectId: "m40" }, ["m41", 41], ["m42", 42])
    const stored = held()
    db.run("UPDATE chunk SET spans_json = ? WHERE id = 'later'", JSON.stringify([{ objectId: "m43", eventSeq: 43, start: 0, end: 19 }]))
    const cutAgain = held()
    db.run("UPDATE chunk SET title_object_id = NULL WHERE id = 'later'")
    const untitled = held()
    db.run("DELETE FROM chunk WHERE id = 'later'")

    expect(stored).toEqual(later("m40", "m41", "m42"))
    expect(cutAgain).toEqual(later("m40", "m43"))
    expect(untitled).toEqual(later("m43"))
    expect(held()).toEqual([])
  })

  test("refuses a chunk with a span that names no object, as it is stored and as its spans are renewed", () => {
    const db = filledDatabase()
    migrateTo(db, BEFORE + 1)
    const nameless = JSON.stringify([{ eventSeq: 44, start: 0, end: 19 }])
    const thread = { source: "slack", unitKey: "thread:m40", unitKind: "thread", title: "#launch: Later." }
    cut(db, { ...thread, id: "later" }, ["m41", 41])

    expect(() => insert(db, "chunk", { ...rowOf({ ...thread, id: "nameless", ordinal: 1 }, []), spans_json: nameless })).toThrow(NO_OBJECT)
    expect(() => db.run("UPDATE chunk SET spans_json = ? WHERE id = 'later'", nameless)).toThrow(NO_OBJECT)
    expect(db.all("SELECT id FROM chunk ORDER BY rowid")).toEqual([{ id: "chunk-1" }, { id: "later" }])
    expect(names(db)).toEqual(named("later", "slack", "m41"))
  })
})
