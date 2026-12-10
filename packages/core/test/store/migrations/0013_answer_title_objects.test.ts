import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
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

const NAME = "answer_title_objects"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const ACCOUNT = "acct-work"
const SIDE_ACCOUNT = "acct-side"
// The tables the migration adds rows to or changes rows of.
const TOUCHED = ["answer", "answer_object"]

type Op = "upsert" | "tombstone" | "absent"
type Content = Record<string, string | null>

/** Names one object of a source, with its kind: an object of the helpers' account unless it says another. */
interface SourceObject {
  accountId?: string
  source: string
  kind: string
  objectId: string
}

function issue(objectId: string): SourceObject {
  return { source: "linear", kind: "issue", objectId }
}

function comment(objectId: string): SourceObject {
  return { source: "linear", kind: "comment", objectId }
}

function message(objectId: string): SourceObject {
  return { source: "slack", kind: "message", objectId }
}

function document(objectId: string): SourceObject {
  return { source: "gdrive", kind: "document", objectId }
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

/** An object that is live in the one version the log holds of it. */
function live(db: Db, of: SourceObject, said: Content): void {
  newest(db, of, "upsert", logged(db, of, "upsert", said))
}

/** An object deleted at its source: its newest version is the deletion, and the one before it has lost its content. */
function deleted(db: Db, of: SourceObject): void {
  logged(db, of, "upsert", null)
  newest(db, of, "tombstone", logged(db, of, "tombstone", null))
}

/**
 * Stores an answer that has ended, as a build from before stored it: what it said, the objects the excerpts its model was sent
 * were cut from, and the one of them it cites, which is the first unless another is named. `text` is null for one erased since.
 */
function answered(db: Db, id: string, sent: SourceObject[], rest: { cites?: SourceObject; text?: string | null } = {}): void {
  const cites = rest.cites ?? sent[0]
  insert(db, "answer", {
    id,
    meeting_id: null,
    asked_at: TIME,
    trigger: "typed",
    question: "Are the staging keys done?",
    state: "cited",
    reason: null,
    text: rest.text === undefined ? saidBy(id) : rest.text,
    prompt_version: "made-up-prompt-1",
    timings_json: '{"totalMs":1900}'
  })
  for (const { accountId = ACCOUNT, source, objectId } of sent) {
    insert(db, "answer_object", { answer_id: id, account_id: accountId, source, object_id: objectId })
  }
  if (cites === undefined) return
  const version = db.get<{ seq: number | null }>(
    "SELECT max(seq) AS seq FROM source_event WHERE account_id = ? AND source = ? AND object_id = ?",
    cites.accountId ?? ACCOUNT,
    cites.source,
    cites.objectId
  )
  const citation = { answer_id: id, n: 1, chunk_id: `chunk-of-${cites.objectId}`, source: cites.source }
  insert(db, "answer_citation", { ...citation, object_id: cites.objectId, event_seq: version?.seq ?? null })
}

/** What the answer with this id said when it was stored. */
function saidBy(id: string): string {
  return `What the answer ${id} said [E1]`
}

/** A comment on an item that is live, edited once: both versions say which item it was made on. */
function commentOnLiveItem(db: Db): void {
  live(db, issue("issue-1"), { key: "OPS-1", title: "Zebrafinch quorum" })
  logged(db, comment("c1"), "upsert", { parentId: "issue-1", text: "The staging keys are done" })
  newest(db, comment("c1"), "upsert", logged(db, comment("c1"), "upsert", { parentId: "issue-1", text: "The staging keys are done." }))
  answered(db, "from-comment-on-live-item", [comment("c1")])
}

/** An answer written from a comment whose item has been deleted since: the deletion found no answer that named the item. */
function commentOnDeletedItem(db: Db): void {
  deleted(db, issue("issue-2"))
  live(db, comment("c2"), { parentId: "issue-2", text: "Ten o'clock suits everyone." })
  answered(db, "from-comment-on-deleted-item", [comment("c2")])
}

/** The same, with the item written anew under its id since its deletion: its newest version is one it is live in. */
function commentOnItemWrittenAnew(db: Db): void {
  logged(db, issue("issue-3"), "upsert", null)
  logged(db, issue("issue-3"), "tombstone", null)
  newest(db, issue("issue-3"), "upsert", logged(db, issue("issue-3"), "upsert", { key: "OPS-3", title: "Wombat quorum" }))
  live(db, comment("c3"), { parentId: "issue-3", text: "It runs out in March." })
  answered(db, "from-comment-on-item-written-anew", [comment("c3")])
}

/** An answer that was sent a comment's excerpt and a document's, and whose one line cites the document: the item is deleted since. */
function commentSentAndNotCited(db: Db): void {
  deleted(db, issue("issue-4"))
  live(db, comment("c4"), { parentId: "issue-4", text: "The fix is merged." })
  live(db, document("doc-4"), { title: "Launch plan", text: "We launch in two steps." })
  answered(db, "sent-a-comment-it-does-not-cite", [comment("c4"), document("doc-4")], { cites: document("doc-4") })
}

/** Two answers that each cite a reply of a thread: the first message of the one thread is live, that of the other deleted since. */
function repliesInThreads(db: Db): void {
  live(db, message("m-first"), { parentId: null, text: "When does the rollout start?" })
  live(db, message("m-reply"), { parentId: "m-first", text: "On Monday." })
  answered(db, "from-reply", [message("m-reply")])
  deleted(db, message("m-gone"))
  live(db, message("m-left"), { parentId: "m-gone", text: "Monday it is." })
  answered(db, "from-reply-to-deleted-message", [message("m-left")])
}

/** An answer written from an item, a document and the first message of a thread: none of them was made on, or in reply to, anything. */
function whatHasNoParent(db: Db): void {
  live(db, issue("issue-6"), { key: "OPS-6", title: "Order the new badges" })
  live(db, document("doc-6"), { title: "Badge policy", text: "Badges are renewed in March." })
  live(db, message("m-6"), { parentId: null, text: "Lunch is at noon." })
  answered(db, "from-what-has-no-parent", [issue("issue-6"), document("doc-6"), message("m-6")])
}

/** An answer erased with the comment it was written from: no version the log holds of the comment says what it was made on. */
function commentWithNoContentLeft(db: Db): void {
  live(db, issue("issue-7"), { key: "OPS-7", title: "Renew the certificate" })
  deleted(db, comment("c7"))
  answered(db, "from-comment-with-no-content-left", [comment("c7")], { text: null })
}

/** A comment that was moved from one item to another, both live: an answer was sent it under the title of either. */
function commentThatWasMoved(db: Db): void {
  live(db, issue("issue-8"), { key: "OPS-8", title: "Pick the venue" })
  live(db, issue("issue-9"), { key: "OPS-9", title: "Book the caterer" })
  logged(db, comment("c8"), "upsert", { parentId: "issue-8", text: "The hall is free in May." })
  newest(db, comment("c8"), "upsert", logged(db, comment("c8"), "upsert", { parentId: "issue-9", text: "The hall is free in May." }))
  answered(db, "from-comment-that-was-moved", [comment("c8")])
}

/** A comment on an item that went out of sight, and so keeps its content in the log. */
function commentOnItemOutOfSight(db: Db): void {
  logged(db, issue("issue-10"), "upsert", { key: "OPS-10", title: "Move the standup" })
  newest(db, issue("issue-10"), "absent", logged(db, issue("issue-10"), "absent", null))
  live(db, comment("c10"), { parentId: "issue-10", text: "Half past nine, then." })
  answered(db, "from-comment-on-item-out-of-sight", [comment("c10")])
}

/**
 * Objects that share an id with those of the comment on a live item, under another source and under another account: a
 * comment and a message that name other parents, and two deleted items.
 */
function sameIdsElsewhere(db: Db): void {
  insert(db, "source_account", {
    id: SIDE_ACCOUNT,
    source: "fixture",
    label: "A made-up workspace",
    config_json: "{}",
    status: "connected",
    created_at: TIME
  })
  live(db, { ...comment("c1"), accountId: SIDE_ACCOUNT }, { parentId: "issue-99", text: "Not this one." })
  live(db, { ...message("c1"), source: "github" }, { parentId: "m-99", text: "Nor this one." })
  deleted(db, { ...issue("issue-1"), accountId: SIDE_ACCOUNT })
  deleted(db, { ...issue("issue-1"), source: "github" })
}

const EVERY_SCENE = [
  commentOnLiveItem,
  commentOnDeletedItem,
  commentOnItemWrittenAnew,
  commentSentAndNotCited,
  repliesInThreads,
  whatHasNoParent,
  commentWithNoContentLeft,
  commentThatWasMoved,
  commentOnItemOutOfSight,
  sameIdsElsewhere
]

/**
 * A database as the build before this migration left it: the rows of the helpers, filled at the schema they were written for
 * and taken on to the schema before this one, and then the rows of the scenes, as that build stored them.
 */
function leftBy(...scenes: ((db: Db) => void)[]): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, BEFORE)
  for (const scene of scenes) scene(db)
  return db
}

/** The objects an answer names, by source and id. */
function objectsOf(db: Db, answerId: string): unknown[] {
  return db.all("SELECT account_id, source, object_id FROM answer_object WHERE answer_id = ? ORDER BY source, object_id", answerId)
}

/** The rows that say an answer names these objects of the helpers' account. */
function named(source: string, ...objectIds: string[]): unknown[] {
  return objectIds.map((object_id) => ({ account_id: ACCOUNT, source, object_id }))
}

/** What the answer with this id says now: null for one that has lost it. */
function textOf(db: Db, answerId: string): string | null | undefined {
  return db.get<{ text: string | null }>("SELECT text FROM answer WHERE id = ?", answerId)?.text
}

/** The newest version of an object of the helpers' account: what it is. */
function headOf(db: Db, { source, objectId }: SourceObject): string | undefined {
  return db.get<{ op: string }>(
    "SELECT op FROM object_head WHERE account_id = ? AND source = ? AND object_id = ?",
    ACCOUNT,
    source,
    objectId
  )?.op
}

describe("the migration that has the answers stored before it name what the titles of their excerpts were taken from", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of the tables that hold neither answers nor the objects they name", () => {
    const db = leftBy(...EVERY_SCENE)
    const others = tableNames(db).filter((table) => !TOUCHED.includes(table))
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("changes nothing of an answer but what it said, and takes no object from one", () => {
    const db = leftBy(...EVERY_SCENE)
    const butText = (): unknown[] =>
      db.all("SELECT id, meeting_id, asked_at, trigger, question, state, reason, prompt_version, timings_json FROM answer ORDER BY id")
    const before = { answers: butText(), objects: rowsOf(db, ["answer_object"]).answer_object ?? [] }

    migrateTo(db, BEFORE + 1)

    // The helpers' one answer, and the ten of the scenes.
    expect(before.answers).toHaveLength(11)
    expect(butText()).toEqual(before.answers)
    expect(rowsOf(db, ["answer_object"]).answer_object).toEqual(expect.arrayContaining(before.objects))
  })

  test("adds no table, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = leftBy(...EVERY_SCENE)
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables)
    expect(strictTableNames(db)).toEqual(tables)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("leaves a database as it was in which no answer names a comment or a reply", () => {
    const db = leftBy(whatHasNoParent)
    const tables = tableNames(db)
    const before = rowsOf(db, tables)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-what-has-no-parent")).toEqual([
      ...named("gdrive", "doc-6"),
      ...named("linear", "issue-6"),
      ...named("slack", "m-6")
    ])
    expect(rowsOf(db, tables)).toEqual(before)
  })

  test("names the item a comment was made on for an answer that was sent the comment, once though two versions of the comment say it, and leaves the answer what it said while the item is live", () => {
    const db = leftBy(commentOnLiveItem)
    const before = objectsOf(db, "from-comment-on-live-item")

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual(named("linear", "c1"))
    expect(objectsOf(db, "from-comment-on-live-item")).toEqual(named("linear", "c1", "issue-1"))
    expect(textOf(db, "from-comment-on-live-item")).toBe(saidBy("from-comment-on-live-item"))
  })

  test("erases what an answer said that cites a comment whose item has been deleted since, and keeps the answer and what it cites", () => {
    const db = leftBy(commentOnDeletedItem)
    const before = textOf(db, "from-comment-on-deleted-item")

    migrateTo(db, BEFORE + 1)

    expect(before).toBe(saidBy("from-comment-on-deleted-item"))
    expect(objectsOf(db, "from-comment-on-deleted-item")).toEqual(named("linear", "c2", "issue-2"))
    expect(db.get("SELECT state, question, text FROM answer WHERE id = 'from-comment-on-deleted-item'")).toEqual({
      state: "cited",
      question: "Are the staging keys done?",
      text: null
    })
    expect(db.all("SELECT n, object_id FROM answer_citation WHERE answer_id = 'from-comment-on-deleted-item'")).toEqual([
      { n: 1, object_id: "c2" }
    ])
  })

  test("erases what such an answer said when the item was deleted and written anew under its id since: its newest version is one it is live in", () => {
    const db = leftBy(commentOnItemWrittenAnew)
    const before = { text: textOf(db, "from-comment-on-item-written-anew"), newest: headOf(db, issue("issue-3")) }

    migrateTo(db, BEFORE + 1)

    expect(before).toEqual({ text: saidBy("from-comment-on-item-written-anew"), newest: "upsert" })
    expect(objectsOf(db, "from-comment-on-item-written-anew")).toEqual(named("linear", "c3", "issue-3"))
    expect(textOf(db, "from-comment-on-item-written-anew")).toBeNull()
  })

  test("names the comment's item for an answer that was sent a comment it does not cite, and erases what it said when that item has been deleted since", () => {
    const db = leftBy(commentSentAndNotCited)
    const before = textOf(db, "sent-a-comment-it-does-not-cite")

    migrateTo(db, BEFORE + 1)

    expect(before).toBe(saidBy("sent-a-comment-it-does-not-cite"))
    expect(db.all("SELECT object_id FROM answer_citation WHERE answer_id = 'sent-a-comment-it-does-not-cite'")).toEqual([
      { object_id: "doc-4" }
    ])
    expect(objectsOf(db, "sent-a-comment-it-does-not-cite")).toEqual([...named("gdrive", "doc-4"), ...named("linear", "c4", "issue-4")])
    expect(textOf(db, "sent-a-comment-it-does-not-cite")).toBeNull()
  })

  test("names the first message of a thread for an answer that cites a reply, and erases what the answer said when that message has been deleted since", () => {
    const db = leftBy(repliesInThreads)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-reply")).toEqual(named("slack", "m-first", "m-reply"))
    expect(textOf(db, "from-reply")).toBe(saidBy("from-reply"))
    expect(objectsOf(db, "from-reply-to-deleted-message")).toEqual(named("slack", "m-gone", "m-left"))
    expect(textOf(db, "from-reply-to-deleted-message")).toBeNull()
  })

  test("adds nothing for a comment whose versions have all lost their content: nothing says what it was made on", () => {
    const db = leftBy(commentWithNoContentLeft)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-comment-with-no-content-left")).toEqual(named("linear", "c7"))
    expect(textOf(db, "from-comment-with-no-content-left")).toBeNull()
  })

  test("names every item the versions the log still holds of a comment say it was made on: an answer may have been sent it under the title of either", () => {
    const db = leftBy(commentThatWasMoved)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-comment-that-was-moved")).toEqual(named("linear", "c8", "issue-8", "issue-9"))
    expect(textOf(db, "from-comment-that-was-moved")).toBe(saidBy("from-comment-that-was-moved"))
  })

  test("leaves an answer what it said when the item its comment was made on only went out of sight", () => {
    const db = leftBy(commentOnItemOutOfSight)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-comment-on-item-out-of-sight")).toEqual(named("linear", "c10", "issue-10"))
    expect(textOf(db, "from-comment-on-item-out-of-sight")).toBe(saidBy("from-comment-on-item-out-of-sight"))
  })

  test("tells objects apart by account and by source: one of the same id elsewhere gives an answer no name, and its deletion takes nothing an answer said", () => {
    const db = leftBy(commentOnLiveItem, sameIdsElsewhere)

    migrateTo(db, BEFORE + 1)

    expect(objectsOf(db, "from-comment-on-live-item")).toEqual(named("linear", "c1", "issue-1"))
    expect(textOf(db, "from-comment-on-live-item")).toBe(saidBy("from-comment-on-live-item"))
  })
})
