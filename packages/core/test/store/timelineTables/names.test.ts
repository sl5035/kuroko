import fs from "node:fs"
import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { insert } from "../migrations/support"
import { ACCOUNT, CREATED, timelineDatabase } from "./support"

// The identity the tests' names are stored against: Maya as the tracker knows her.
const IDENTITY = "identity-maya"
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

type Row = Record<string, SqlValue>

/** Stores a thing a fact can be about, which is a topic and so of no account unless the test says otherwise. */
function entity(db: Db, id: string, more: Row = {}): void {
  insert(db, "entity", { id, type: "topic", label: "Billing migration", created_at: CREATED, ...more })
}

// As written, a name here shares no three letters in a row with its folded form. The index folds case itself: were
// the two forms to differ in case alone, a lookup would find the name whichever of them a trigger had handed the index.
function spelledOut(folded: string): string {
  return folded.split("").join("-")
}

/** Stores a name, given as it is folded and looked up, which code read for the identity unless the test says otherwise. */
function name(db: Db, folded: string, more: Row = {}): void {
  insert(db, "alias", {
    target_kind: "identity",
    target_id: IDENTITY,
    alias: spelledOut(folded),
    alias_norm: folded,
    kind: "name",
    origin: "code",
    ...more
  })
}

/** The row ids of the names that hold these letters in a row, as the index of name parts finds them. */
function found(db: Db, letters: string): number[] {
  // Left single, a double quote among the letters breaks the term, and the engine's refusal can repeat a part of the name.
  return db
    .all<{ rowid: number }>("SELECT rowid FROM alias_tri WHERE alias_tri MATCH ? ORDER BY rowid", `"${letters.replaceAll('"', '""')}"`)
    .map((row) => row.rowid)
}

/** Whether the database file holds each of these runs of letters, anywhere in it. */
function fileHolds(db: Db, letters: string[]): boolean[] {
  const file = fs.readFileSync(db.file)
  return letters.map((run) => file.includes(run))
}

describe("the timeline's tables of what a name refers to", () => {
  test.each([
    ["entity", "type", ["issue", "pull_request", "document", "project", "repository", "channel", "topic"], "team"],
    ["alias", "target_kind", ["principal", "identity", "entity"], "team"],
    ["alias", "kind", ["key", "name", "given", "handle", "title", "phrase"], "nickname"],
    ["alias", "origin", ["code", "llm", "user"], "guess"]
  ])("%s.%s takes each of the values it has a meaning for, and no other", (table, column, values, other) => {
    const db = timelineDatabase()
    // A row of its own for each value, called after it: the value is the entity's id, or the name itself.
    const store = table === "entity" ? entity : name

    for (const value of values) expect(() => store(db, value, { [column]: value }), value).not.toThrow()
    // The engine names the check as the table writes it: the column, then its list in order.
    const list = values.map((value) => `'${value}'`).join(", ")
    expect(() => store(db, other, { [column]: other })).toThrow(new RegExp(`^CHECK constraint failed: ${column} IN \\(${list}\\)$`))
  })

  test("one entity per object of an account, and topics side by side", () => {
    const db = timelineDatabase()
    const issue = { type: "issue", account_id: ACCOUNT, source: "linear", object_id: "issue:ENG-101", label: "ENG-101" }

    expect(() => entity(db, "entity-again", issue)).toThrow(
      /^UNIQUE constraint failed: entity\.account_id, entity\.source, entity\.object_id$/
    )
    expect(() => entity(db, "topic-billing")).not.toThrow()
    expect(() => entity(db, "topic-webhooks", { label: "Webhook retries" })).not.toThrow()
  })

  test("an entity of an account that does not exist is refused", () => {
    const db = timelineDatabase()
    const issue = { type: "issue", source: "linear", object_id: "issue:ENG-102", label: "ENG-102" }

    expect(() => entity(db, "entity-eng-102", { ...issue, account_id: "acct-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => entity(db, "entity-eng-102", { ...issue, account_id: ACCOUNT })).not.toThrow()
  })

  test("one row per target and name, and one name for two targets", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")

    expect(() => name(db, "maya okafor")).toThrow(/^UNIQUE constraint failed: alias\.target_kind, alias\.target_id, alias\.alias_norm$/)
    expect(() => name(db, "maya okafor", { target_id: "identity-maya-chat" })).not.toThrow()
  })
})

describe("the timeline's index of name parts", () => {
  test("a stored name is found by three letters of it, and by two it is not", () => {
    const db = timelineDatabase()

    name(db, "maya okafor")

    expect(found(db, "oka")).toEqual([1])
    expect(found(db, "ok")).toEqual([])
  })

  test("a name with a double quote in it is found by three letters that include the quote", () => {
    const db = timelineDatabase()

    name(db, 'maya "mo" okafor')

    expect(found(db, '"mo')).toEqual([1])
    expect(found(db, 'mo"')).toEqual([1])
  })

  test("a deleted name is found no more", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")
    name(db, "theo brandt")

    db.run("DELETE FROM alias WHERE alias_norm = ?", "maya okafor")

    expect(found(db, "oka")).toEqual([])
    expect(found(db, "bra")).toEqual([2])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("a name that changes is found by its new letters and no more by its old", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")

    db.run("UPDATE alias SET alias_norm = ?", "maya whitlock")

    expect(found(db, "oka")).toEqual([])
    expect(found(db, "whi")).toEqual([1])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test.each(["rowid", "_rowid_", "oid"])("the index follows a row whose id is set as %s", (column) => {
    const db = timelineDatabase()
    name(db, "maya okafor")

    db.run(`UPDATE alias SET ${column} = 41`)

    expect(found(db, "oka")).toEqual([41])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("an update of another column leaves the index as it was", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")

    db.run("UPDATE alias SET alias = 'Maya O.', kind = 'given', origin = 'user'")

    expect(found(db, "oka")).toEqual([1])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  // What REPLACE removes fires the table's delete trigger only because the connection is set to: opened any
  // other way, the index would keep the old row.
  test("a row that REPLACE removes leaves the index too", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")
    name(db, "theo brandt")

    db.run(
      `INSERT OR REPLACE INTO alias (target_kind, target_id, alias, alias_norm, kind, origin)
       VALUES ('identity', ?, 'Maya O.', 'maya okafor', 'name', 'user')`,
      IDENTITY
    )

    expect(db.all("SELECT rowid, alias FROM alias ORDER BY rowid")).toEqual([
      { rowid: 2, alias: spelledOut("theo brandt") },
      { rowid: 3, alias: "Maya O." }
    ])
    expect(found(db, "oka")).toEqual([3])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("an upsert on a target's name changes the row and keeps the index", () => {
    const db = timelineDatabase()
    name(db, "maya okafor")

    db.run(
      `INSERT INTO alias (target_kind, target_id, alias, alias_norm, kind, origin)
       VALUES ('identity', ?, 'Maya O.', 'maya okafor', 'name', 'code')
       ON CONFLICT (target_kind, target_id, alias_norm) DO UPDATE SET alias = excluded.alias`,
      IDENTITY
    )

    expect(db.all("SELECT rowid, alias FROM alias")).toEqual([{ rowid: 1, alias: "Maya O." }])
    expect(found(db, "oka")).toEqual([1])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  // The tests above take this check's silence as their word that the index agrees with the table: here it speaks.
  test("the index's own check fails once the index holds a name the table does not, and once it lacks one the table holds", () => {
    const kept = timelineDatabase()
    name(kept, "maya okafor")
    kept.exec("DROP TRIGGER alias_tri_after_delete")
    kept.run("DELETE FROM alias")
    const missed = timelineDatabase()
    missed.exec("DROP TRIGGER alias_tri_after_insert")
    name(missed, "maya okafor")

    expect(() => kept.exec(CHECK_INDEX)).toThrow(/^database disk image is malformed$/)
    expect(() => missed.exec(CHECK_INDEX)).toThrow(/^database disk image is malformed$/)
  })

  // The changed name changes in both columns: left as it was written, it would rightly still be in the table's own row.
  test("a deleted name and a changed one are overwritten in their row and in their entries in the table's indexes and in the index of name parts, once the log has been copied into the database file", () => {
    const db = timelineDatabase()
    // No promise for a whole file: among thousands of names, a page of an index that was split can keep a copy of a name
    // that is no entry of it, and the index of name parts up to three letters a page of its own began with. No delete reaches either.
    name(db, "qzxjv")
    name(db, "wkqpf")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    // Three letters of each name as it is folded, which the index holds too, and then as it is written.
    const runs = ["zxj", "kqp", spelledOut("zxj"), spelledOut("kqp")]
    const before = fileHolds(db, runs)

    // The name stored first is changed, to a longer row, before the other is deleted. Were any of the three otherwise, the engine would
    // write the new row over the old one or over the deleted one, and that row's letters would be gone whatever the connection is set to.
    db.run("UPDATE alias SET alias = 'r-e-n-a-m-e-d', alias_norm = 'renamed' WHERE alias_norm = ?", "qzxjv")
    db.run("DELETE FROM alias WHERE alias_norm = ?", "wkqpf")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")

    expect(before).toEqual([true, true, true, true])
    expect(fileHolds(db, runs)).toEqual([false, false, false, false])
  })
})
