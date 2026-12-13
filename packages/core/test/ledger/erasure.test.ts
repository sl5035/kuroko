import { describe, expect, test } from "vitest"
import { eraseTimelineOf } from "../../src/ledger/erasure"
import { ensureEntity, recomputeKey, replaceObjectClaims, type ObjectClaim } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import type { AliasTarget } from "../../src/store/aliases"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { insert } from "../store/migrations/support"
import { ACCOUNT, believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said, type Said } from "./support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** When a deletion is received, after everything a test stored before it. */
const AFTER = "2026-12-01T00:00:00.000Z"
/** A document of the chat's account: an object that is itself something facts are about. */
const DOCUMENT: ObjectRef = { accountId: CHAT, source: "gdrive", objectId: "document:7" }
/** Another issue of the tracker, which another object can speak of. */
const OTHER_ISSUE = "entity-eng-102"
const OTHER_ISSUE_OBJECT: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }
const OTHER_OWNER: FactKey = { subjectId: OTHER_ISSUE, predicate: "owner" }
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** A comment of the tracker: an object of its own, which speaks of the issue it is on. */
function comment(id: string): ObjectRef {
  return { ...ISSUE_OBJECT, objectId: `comment:${id}` }
}

/** A claim as whoever read it from an object hands it on: what `said` makes of it, without the object. */
function read(claim: Said): ObjectClaim {
  const { accountId: _accountId, source: _source, objectId: _objectId, ...rest } = said(claim)
  return rest
}

/** The database with the chat's account beside the tracker's. */
function withChat(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Stores a name of a target. */
function name(db: Db, target: AliasTarget, id: string, alias: string): void {
  insert(db, "alias", { target_kind: target, target_id: id, alias, alias_norm: alias.toLowerCase(), kind: "phrase", origin: "code" })
}

/** Every stored name, in the order of the names. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count(db: Db, rows: string, ...params: SqlValue[]): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`, ...params)?.total ?? -1
}

/** How many names hold these letters in a row, as the index of name parts finds them. */
function found(db: Db, letters: string): number {
  return count(db, "alias_tri WHERE alias_tri MATCH ?", `"${letters}"`)
}

/** How many rows the timeline holds of each kind: facts, claims, the links between them, and names. */
function held(db: Db): number[] {
  return ["fact", "claim", "fact_claim", "alias"].map((table) => count(db, table))
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** The database of `withChat` with the second issue in it. */
function withOtherIssue(): Db {
  const db = withChat()
  insert(db, "entity", {
    id: OTHER_ISSUE,
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: OTHER_ISSUE_OBJECT.objectId,
    label: "ENG-102",
    created_at: CREATED
  })
  return db
}

/** Every key an object is named as having spoken of, as "subject predicate". */
function keysNamed(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  return db
    .all<{ key: string }>(
      `SELECT subject_id || ' ' || predicate AS key FROM object_key WHERE account_id = ? AND source = ? AND object_id = ?
       ORDER BY subject_id, predicate`,
      accountId,
      source,
      objectId
    )
    .map(({ key }) => key)
}

describe("eraseTimelineOf", () => {
  test("after a deletion the earlier value stands open again, no row holds the deleted value or the moment it was said, and no link is left", () => {
    const db = timelineDatabase()
    // The issue's own record says Maya had it from the start, and a comment on the tracker that Theo took it over.
    const comment: ObjectRef = { ...ISSUE_OBJECT, objectId: "comment:c-7" }
    const takeover = said({ value: "theo", at: CHANGED, object: comment })
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, takeover)
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")

    expect(eraseTimelineOf(db, comment, "2026-10-11T00:00:00.000Z")).toEqual([ISSUE])

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
    expect(count(db, "fact WHERE value_key = 'theo'")).toBe(0)
    expect(count(db, "fact WHERE valid_to = ?", CHANGED)).toBe(0)
    expect(count(db, "fact_claim WHERE claim_id = ?", takeover.id)).toBe(0)
    expect(count(db, "claim WHERE value_key = 'theo'")).toBe(0)
  })

  test("the same where a later change had closed the deleted value's stretch: no version holds it or its moment, believed or not, and the issue's other key is as it was", () => {
    const db = timelineDatabase()
    const comment: ObjectRef = { ...ISSUE_OBJECT, objectId: "comment:c-7" }
    const takeover = said({ value: "theo", at: CHANGED, object: comment })
    const status: FactKey = { subjectId: ISSUE, predicate: "status" }
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, "2026-10-01T09:31:00.000Z")
    insertClaim(db, takeover)
    recomputeKey(db, OWNER, RECORDED)
    // Sam takes over ten days later. Folded as each change came in, the key holds a version of Theo's stretch that is believed no longer.
    insertClaim(db, said({ value: "sam", at: "2026-10-20T08:00:00.000Z", ordinal: 1 }))
    recomputeKey(db, OWNER, "2026-10-20T08:01:00.000Z")
    insertClaim(db, said({ value: "state-2", at: CREATED, key: status, kind: "category", text: "In Review", category: "started" }))
    recomputeKey(db, status, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T08:00) sam[10-20T08:00,open)")
    expect(count(db, "fact WHERE retracted_at IS NOT NULL AND value_key = 'theo'")).toBe(1)
    const statusBefore = db.all("SELECT * FROM fact WHERE predicate = 'status'")

    expect(eraseTimelineOf(db, comment, AFTER)).toEqual([ISSUE])

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")
    expect(count(db, "fact WHERE value_key = 'theo' OR value_text = 'theo'")).toBe(0)
    expect(count(db, "fact WHERE valid_from = ?1 OR valid_to = ?1", CHANGED)).toBe(0)
    expect(count(db, "fact_claim WHERE claim_id = ?", takeover.id)).toBe(0)
    expect(count(db, "claim WHERE id = ?", takeover.id)).toBe(0)
    // Every version of the key was written again from the claims that are left, and none of them is retracted.
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact WHERE predicate = 'owner'")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    expect(statusBefore).toHaveLength(1)
    expect(db.all("SELECT * FROM fact WHERE predicate = 'status'")).toEqual(statusBefore)
  })

  test("two values at one instant, the one that stood erased: no row holds it, nor the hash that names its stretch", () => {
    const db = timelineDatabase()
    const instant = "2026-11-02T05:00:00.000Z"
    insertClaim(db, said({ value: "5", at: "2026-10-05T14:00:00.000Z", object: comment("A") }))
    insertClaim(db, said({ value: "3", at: instant, object: comment("B") }))
    insertClaim(db, said({ value: "4", at: instant, object: comment("C") }))
    recomputeKey(db, OWNER, "2026-11-02T10:00:00.000Z")
    // Of two words as strong as each other at one instant, the fold lets the one whose claim has the later id stand.
    const stood =
      db.get<{ value: string }>("SELECT value_key AS value FROM fact WHERE retracted_at IS NULL AND valid_to IS NULL")?.value ?? ""
    expect(["3", "4"]).toContain(stood)
    const other = stood === "3" ? "4" : "3"
    const hash = episodeIdOf(OWNER, stood, instant)
    // The five's stretch names the one that ended it by that hash, and rests on no claim of the comment that is to go.
    expect(count(db, "fact WHERE closed_by = ?", hash)).toBe(1)

    expect(eraseTimelineOf(db, comment(stood === "3" ? "B" : "C"), AFTER)).toEqual([ISSUE])

    expect(count(db, "fact WHERE closed_by = ?1 OR episode_id = ?1 OR value_key = ?2 OR value_text = ?2", hash, stood)).toBe(0)
    expect(believedOf(db, OWNER)).toBe(`5[10-05T14:00,11-02T05:00) ${other}[11-02T05:00,open)`)
  })

  test("a deleted document: no fact, claim, entity, name or link is left and no part of its title is found, also of what another object said of it", () => {
    const db = withChat()
    const id = ensureEntity(db, { ...DOCUMENT, type: "document", label: "Webhook retry policy (draft)" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    name(db, "entity", id, "Webhook retry policy (draft)")
    insertClaim(db, said({ value: "draft", at: "2026-10-05T14:00:00.000Z", kind: "category", key: status, object: DOCUMENT }))
    // A comment says the document is done.
    insertClaim(db, said({ value: "done", at: "2026-10-06T14:00:00.000Z", kind: "category", key: status, object: comment("9") }))
    recomputeKey(db, status, "2026-10-06T14:01:00.000Z")
    expect(held(db)).toEqual([2, 2, 3, 1])
    expect(found(db, "webhook")).toBe(1)

    expect(eraseTimelineOf(db, DOCUMENT, AFTER)).toEqual([id])

    expect(held(db)).toEqual([0, 0, 0, 0])
    expect(found(db, "webhook")).toBe(0)
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
    // The issue, which the document never spoke of, is as it was.
    expect(db.all("SELECT id FROM entity ORDER BY id")).toEqual([{ id: ISSUE }])
  })

  test("what the object said of another subject is folded again, and what it said of itself goes with its entity unfolded", () => {
    const db = withChat()
    const id = ensureEntity(db, { ...DOCUMENT, type: "document", label: "Retry policy" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    insertClaim(db, said({ value: "draft", at: CREATED, kind: "category", key: status, object: DOCUMENT }))
    insertClaim(db, said({ value: "5", at: "2026-10-05T14:00:00.000Z", object: DOCUMENT }))
    insertClaim(db, said({ value: "3", at: "2026-11-02T05:00:00.000Z", object: comment("B") }))
    recomputeKey(db, status, RECORDED)
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("5[10-05T14:00,11-02T05:00) 3[11-02T05:00,open)")

    expect(eraseTimelineOf(db, DOCUMENT, AFTER)).toEqual([id, ISSUE].sort())

    expect(believedOf(db, OWNER)).toBe("3[11-02T05:00,open)")
    expect(count(db, "fact WHERE subject_id = ?", id)).toBe(0)
    expect(count(db, "fact WHERE value_key = '5'")).toBe(0)
  })

  test("leaves an object of the same id under another source or in another account whole: its claims, its entity and the names read from it", () => {
    const db = withChat()
    insertAccount(db, {
      id: "acct-side",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // Two comments called as the deleted one is, in a second workspace and under another source: each says who owns the
    // issue, is something facts can be about, and has a name.
    const namesakes: [object: ObjectRef, value: string, at: string][] = [
      [{ ...comment("A"), accountId: "acct-side" }, "3", CHANGED],
      [{ ...comment("A"), source: "github" }, "4", "2026-11-02T05:00:00.000Z"]
    ]
    insertClaim(db, said({ value: "5", at: CREATED, object: comment("A") }))
    for (const [object, value, at] of namesakes) {
      insertClaim(db, said({ value, at, object }))
      const id = ensureEntity(db, { ...object, type: "document", label: `The one that says ${value}` }, CREATED)
      name(db, "entity", id, `The one that says ${value}`)
    }
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("5[10-01T09:30,10-10T10:05) 3[10-10T10:05,11-02T05:00) 4[11-02T05:00,open)")

    expect(eraseTimelineOf(db, comment("A"), AFTER)).toEqual([ISSUE])

    expect(believedOf(db, OWNER)).toBe("3[10-10T10:05,11-02T05:00) 4[11-02T05:00,open)")
    expect(count(db, "claim")).toBe(2)
    expect(names(db)).toEqual(["The one that says 3", "The one that says 4"])
    expect(db.all("SELECT label FROM entity WHERE type = 'document' ORDER BY label")).toEqual([
      { label: "The one that says 3" },
      { label: "The one that says 4" }
    ])
  })

  test("an entity of a source's object stays when nothing speaks of it any more", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "ines", at: CHANGED, object: comment("9") }))
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("ines[10-10T10:05,open)")

    expect(eraseTimelineOf(db, comment("9"), AFTER)).toEqual([ISSUE])

    expect(db.all("SELECT id FROM entity ORDER BY id")).toEqual([{ id: ISSUE }])
    expect(count(db, "fact")).toBe(0)
  })

  test("names the subjects in the order of their ids, the object's own entity among them, each once", () => {
    const db = withOtherIssue()
    // The issue says nothing of itself here, and two things of the second issue, whose id comes after its own.
    insertClaim(db, said({ value: "5", at: CREATED, key: OTHER_OWNER }))
    insertClaim(db, said({ value: "maya", at: CHANGED, key: { subjectId: OTHER_ISSUE, predicate: "status" }, ordinal: 1 }))
    recomputeKey(db, OTHER_OWNER, RECORDED)

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE, OTHER_ISSUE])
  })

  test("writes no version of what the object said of itself only to delete it with its entity", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "ines", at: CHANGED, object: comment("9") }))
    recomputeKey(db, OWNER, RECORDED)
    // From here on the table refuses every new version: folded again, the owner's key would store what the comment said.
    db.exec("CREATE TRIGGER refuse_new_facts BEFORE INSERT ON fact BEGIN SELECT RAISE(ABORT, 'no version may be written'); END")

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE])

    expect(count(db, "fact")).toBe(0)
  })

  test("gives nothing and writes nothing for an object the timeline holds nothing of", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "5", at: CREATED, object: comment("A") }))
    recomputeKey(db, OWNER, RECORDED)
    const written = changes(db)

    expect(eraseTimelineOf(db, comment("never read"), AFTER)).toEqual([])

    expect(changes(db) - written).toBe(0)
  })

  test("an entity with no claim and no fact yet goes with its names all the same", () => {
    const db = timelineDatabase()
    name(db, "entity", ISSUE, "ENG-101")
    expect(found(db, "eng")).toBe(1)

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE])

    expect([count(db, "entity"), count(db, "alias"), found(db, "eng")]).toEqual([0, 0, 0])
  })

  test("the key of a subject whose account is on its way out is emptied and not folded again", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "ines", at: CHANGED, object: comment("9") }))
    recomputeKey(db, OWNER, RECORDED)
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(eraseTimelineOf(db, comment("9"), AFTER)).toEqual([ISSUE])

    expect(count(db, "fact")).toBe(0)
    // The tracker's own claim waits for the step of the removal that takes the issue.
    expect(db.all("SELECT object_id FROM claim")).toEqual([{ object_id: "issue:ENG-101" }])
  })

  test("deletes every version of a key under a name the table no longer has and folds it no more, and folds the object's other keys again", () => {
    const db = timelineDatabase()
    const reviewer: FactKey = { subjectId: ISSUE, predicate: "reviewer" }
    insertClaim(db, said({ value: "5", at: CREATED, object: comment("A") }))
    insertClaim(db, said({ value: "3", at: CHANGED, object: comment("B") }))
    insertClaim(db, said({ value: "maya", at: CREATED, kind: "text", key: reviewer, object: comment("B") }))
    insertClaim(db, said({ value: "theo", at: CHANGED, kind: "text", key: reviewer, object: comment("C") }))
    recomputeKey(db, OWNER, RECORDED)
    // A version the key was given while its name was in the table.
    insert(db, "fact", {
      episode_id: "reviewer-maya",
      subject_id: ISSUE,
      predicate: "reviewer",
      single: 1,
      value_kind: "text",
      value_key: "maya",
      value_text: "maya",
      valid_from: CREATED,
      status: "asserted",
      tier: 1,
      recorded_at: CREATED
    })
    expect(believedOf(db, OWNER)).toBe("5[10-01T09:30,10-10T10:05) 3[10-10T10:05,open)")

    expect(eraseTimelineOf(db, comment("B"), AFTER)).toEqual([ISSUE])

    expect(count(db, "claim WHERE object_id = ?", comment("B").objectId)).toBe(0)
    expect(count(db, "fact WHERE predicate = 'reviewer'")).toBe(0)
    expect(believedOf(db, OWNER)).toBe("5[10-01T09:30,open)")
    expect(db.all("SELECT DISTINCT recorded_at AS recorded FROM fact")).toEqual([{ recorded: AFTER }])
    // Another comment's claim under that name is no word of the deleted one: it waits for the migration that takes the name.
    expect(db.all("SELECT object_id AS objectId FROM claim WHERE predicate = 'reviewer'")).toEqual([{ objectId: comment("C").objectId }])
  })

  test("stores nothing of what it did when a statement of it fails", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "5", at: CREATED, object: comment("A") }))
    insertClaim(db, said({ value: "x", at: CREATED, kind: "text", key: { subjectId: ISSUE, predicate: "reviewer" }, object: comment("A") }))
    recomputeKey(db, OWNER, RECORDED)
    // The table refuses to give up a version, which it is asked to once the claims of the comment are gone.
    db.exec("CREATE TRIGGER refuse_fact BEFORE DELETE ON fact BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => eraseTimelineOf(db, comment("A"), AFTER)).toThrow("refused by the test")

    expect(count(db, "claim")).toBe(2)
    expect(believedOf(db, OWNER)).toBe("5[10-01T09:30,open)")
    db.exec("DROP TRIGGER refuse_fact")
  })
})

describe("eraseTimelineOf, for an object that was read again since", () => {
  test("reaches every key the object ever spoke of: no version, believed or not, holds what it said before it was last read, and no key of it stays named", () => {
    const db = timelineDatabase()
    const stated = "2026-11-02T05:00:00.000Z"
    replaceObjectClaims(db, comment("A"), [read({ value: "5", at: "2026-10-05T14:00:00.000Z", object: comment("A") })], RECORDED)
    replaceObjectClaims(db, comment("B"), [read({ value: "3", at: stated, object: comment("B") })], "2026-11-02T05:01:00.000Z")
    // The second comment is read again and says nothing any more: it was edited, or it went out of sight.
    replaceObjectClaims(db, comment("B"), [], "2026-11-03T00:00:00.000Z")
    // The second holds the value the comment gave, and the third the time it stated.
    const retracted = db.all(
      "SELECT value_key AS value, valid_to AS until, retract_reason AS reason FROM fact WHERE retracted_at IS NOT NULL ORDER BY id"
    )

    expect(eraseTimelineOf(db, comment("B"), AFTER)).toEqual([ISSUE])

    expect(retracted).toEqual([
      { value: "5", until: null, reason: "closed" },
      { value: "3", until: null, reason: "gone" },
      { value: "5", until: stated, reason: "rebounded" }
    ])
    expect(believedOf(db, OWNER)).toBe("5[10-05T14:00,open)")
    expect(count(db, "fact WHERE value_key = '3' OR value_text = '3' OR valid_from = ?1 OR valid_to = ?1", stated)).toBe(0)
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    expect(keysNamed(db, comment("B"))).toEqual([])
    expect(keysNamed(db, comment("A"))).toEqual([`${ISSUE} owner`])
  })
})
