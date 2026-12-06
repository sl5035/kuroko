import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { deleteAliases, deleteAliasesReadAbout, deleteAliasesReadFrom, type AliasTarget } from "../../src/store/aliases"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import { deleteEntity, deleteUnspokenTopic, objectEntityId, readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { deleteKeyFacts } from "../../src/store/facts"
import { ISSUE_OBJECT, OWNER, said } from "../ledger/support"
import { insert } from "./migrations/support"
import { ACCOUNT, CHANGED, CREATED, insertFact, ISSUE, plainChange, RECORDED, retract, timelineDatabase } from "./timelineTables/support"

/** A second workspace of the same tracker. */
const SIDE = "acct-side"
/** A question that came up: a subject of no account. */
const TOPIC = "topic-retries"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** The database with the second workspace and the topic in it. */
function withSideAndTopic(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: SIDE, source: "linear", label: "Another made-up workspace", config: {}, status: "connected", createdAt: CREATED })
  insert(db, "entity", { id: TOPIC, type: "topic", label: "What is the cap?", created_at: CREATED })
  return db
}

/** Stores a name of a target, which a model read from a claim when the claim's id is given. */
function name(db: Db, target: AliasTarget, id: string, alias: string, claimId: string | null = null): void {
  insert(db, "alias", {
    target_kind: target,
    target_id: id,
    alias,
    alias_norm: alias.toLowerCase(),
    kind: "phrase",
    origin: claimId === null ? "code" : "llm",
    claim_id: claimId
  })
}

/** Every stored name, in the order of the names. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

function count(db: Db, table: "claim" | "fact" | "fact_claim"): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${table}`)?.total ?? -1
}

/** The steps the engine takes for a statement, as one line. */
function plan(db: Db, sql: string, ...params: SqlValue[]): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
    .map((step) => step.detail)
    .join(" | ")
}

describe("the names", () => {
  test("of one target go together, and those of a target of another kind under the same id stay", () => {
    const db = timelineDatabase()
    name(db, "entity", "x-1", "ENG-101")
    name(db, "entity", "x-1", "Billing move")
    name(db, "identity", "x-1", "Theo Brandt")
    name(db, "principal", "x-1", "Teddy")
    name(db, "entity", "x-2", "ENG-102")
    // One of the target's two names is the user's own for it: a name refers to nothing, so it goes with the others.
    db.run("UPDATE alias SET origin = 'user' WHERE alias = 'Billing move'")

    expect(deleteAliases(db, "entity", "x-1")).toBe(2)

    expect(names(db)).toEqual(["ENG-102", "Teddy", "Theo Brandt"])
    expect(deleteAliases(db, "entity", "x-1")).toBe(0)
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("read from an object's claims go, and a name read from the same id in another account, or under another source, stays", () => {
    const db = withSideAndTopic()
    const comment: ObjectRef = { ...ISSUE_OBJECT, objectId: "comment:c-1" }
    // Three comments of one id, each with a claim a name was read from: the tracker's, and two that only share its id.
    const readFrom: [alias: string, object: ObjectRef][] = [
      ["read from the comment", comment],
      ["read in another account", { ...comment, accountId: SIDE }],
      ["read under another source", { ...comment, source: "github" }]
    ]
    for (const [alias, object] of readFrom) {
      const claim = said({ value: "theo", at: CREATED, object })
      insertClaim(db, claim)
      name(db, "entity", TOPIC, alias, claim.id)
    }
    name(db, "entity", TOPIC, "read from no claim")

    expect(deleteAliasesReadFrom(db, comment)).toBe(1)

    expect(names(db)).toEqual(["read from no claim", "read in another account", "read under another source"])
  })

  test("read from the claims about a subject go, whoever made the claims, and a name read from a claim about another subject stays", () => {
    const db = withSideAndTopic()
    const own = said({ value: "theo", at: CREATED })
    const fromSide = said({ value: "maya", at: CHANGED, object: { accountId: SIDE, source: "linear", objectId: "comment:c-2" } })
    const ofTopic = said({ value: "5", at: CREATED, kind: "text", key: DECISION })
    for (const claim of [own, fromSide, ofTopic]) insertClaim(db, claim)
    // Whose name it is does not decide: two names of the topic were read from claims about the issue, and one the other way round.
    name(db, "entity", TOPIC, "about the issue", own.id)
    name(db, "entity", TOPIC, "about it from another account", fromSide.id)
    name(db, "entity", ISSUE, "about the topic", ofTopic.id)

    expect(deleteAliasesReadAbout(db, ISSUE)).toBe(2)

    expect(names(db)).toEqual(["about the topic"])
  })
})

describe("an entity", () => {
  test("of an object is found by its account, its source and its id, all three, whatever the state of its account", () => {
    const db = withSideAndTopic()
    insert(db, "entity", {
      id: "entity-side-eng-101",
      type: "issue",
      account_id: SIDE,
      source: "linear",
      object_id: "issue:ENG-101",
      label: "ENG-101",
      created_at: CREATED
    })

    setAccountStatus(db, ACCOUNT, "disconnected")

    // The read of an entity gives the issue no more: an erasure has to find it all the same.
    expect(readEntity(db, ISSUE)).toBeUndefined()
    expect(objectEntityId(db, ISSUE_OBJECT)).toBe(ISSUE)
    expect(objectEntityId(db, { ...ISSUE_OBJECT, accountId: SIDE })).toBe("entity-side-eng-101")
    expect(objectEntityId(db, { ...ISSUE_OBJECT, source: "github" })).toBeUndefined()
    expect(objectEntityId(db, { ...ISSUE_OBJECT, objectId: "issue:ENG-999" })).toBeUndefined()
  })

  test("goes with every claim and every fact about it and their links, and takes nothing of another entity", () => {
    const db = withSideAndTopic()
    const owner = said({ value: "theo", at: CREATED })
    insertClaim(db, owner)
    insertClaim(db, said({ value: "5", at: CREATED, kind: "text", key: DECISION }))
    const fact = insertFact(db, { episode: "theo-1", value: "theo", from: CREATED })
    insert(db, "fact_claim", { fact_id: fact, claim_id: owner.id, role: "basis" })

    deleteEntity(db, ISSUE)

    expect(db.all("SELECT id FROM entity")).toEqual([{ id: TOPIC }])
    expect(db.all("SELECT subject_id FROM claim")).toEqual([{ subject_id: TOPIC }])
    expect([count(db, "fact"), count(db, "fact_claim")]).toEqual([0, 0])
  })

  test("that is a topic goes once no claim speaks of it, and not before; an entity of another kind stays whatever speaks of it", () => {
    const db = withSideAndTopic()
    const decision = said({ value: "5", at: CREATED, kind: "text", key: DECISION })
    insertClaim(db, decision)

    expect(deleteUnspokenTopic(db, TOPIC)).toBe(false)
    db.run("DELETE FROM claim WHERE id = ?", decision.id)
    // Nothing speaks of the issue either, and it is no topic.
    expect(deleteUnspokenTopic(db, ISSUE)).toBe(false)
    expect(deleteUnspokenTopic(db, TOPIC)).toBe(true)
    expect(deleteUnspokenTopic(db, TOPIC)).toBe(false)

    expect(db.all("SELECT id FROM entity")).toEqual([{ id: ISSUE }])
  })
})

describe("the versions of a key", () => {
  test("all go, believed or not, with their links, and the versions of the subject's other keys stay", () => {
    const db = timelineDatabase()
    // A change of owner: three versions of one key, the first of them believed no longer. Each rests on the one claim.
    plainChange(db)
    const theo = said({ value: "theo", at: CHANGED })
    insertClaim(db, theo)
    db.run("INSERT INTO fact_claim (fact_id, claim_id, role) SELECT id, ?, 'basis' FROM fact", theo.id)
    // And a state the issue had, which is believed no longer either.
    const state = insertFact(db, { episode: "state-1", value: "state-1", from: CREATED, predicate: "status", kind: "category" })
    retract(db, state, RECORDED, "gone")
    expect([count(db, "fact"), count(db, "fact_claim")]).toEqual([4, 3])

    expect(deleteKeyFacts(db, OWNER)).toBe(3)

    expect(db.all("SELECT predicate FROM fact")).toEqual([{ predicate: "status" }])
    expect([count(db, "fact_claim"), count(db, "claim")]).toEqual([0, 1])
    expect(deleteKeyFacts(db, OWNER)).toBe(0)
  })
})

describe("the statements of an erasure and of a removal", () => {
  // Each statement as its function holds it: one that changes takes its copy here with it.
  const STATEMENTS: [what: string, sql: string, params: SqlValue[], index: string][] = [
    [
      "the names of a target",
      "DELETE FROM alias WHERE target_kind = ? AND target_id = ?",
      ["entity", ISSUE],
      "sqlite_autoindex_alias_1 (target_kind=? AND target_id=?)"
    ],
    [
      "the names read from an object",
      "DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE account_id = ? AND source = ? AND object_id = ?)",
      [ACCOUNT, "linear", "issue:ENG-101"],
      "alias_claim (claim_id=?)"
    ],
    [
      "the names read about a subject",
      "DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE subject_id = ?)",
      [ISSUE],
      "alias_claim (claim_id=?)"
    ],
    [
      "the entity of an object",
      "SELECT id FROM entity WHERE account_id = ? AND source = ? AND object_id = ?",
      [ACCOUNT, "linear", "issue:ENG-101"],
      "sqlite_autoindex_entity_2 (account_id=? AND source=? AND object_id=?)"
    ],
    [
      "every version of a key",
      "DELETE FROM fact WHERE subject_id = ? AND predicate = ?",
      [ISSUE, "owner"],
      "fact_key (subject_id=? AND predicate=?)"
    ]
  ]

  test.each(STATEMENTS)("%s: found through an index, and no table is read whole or sorted for it", (_what, sql, params, index) => {
    const steps = plan(timelineDatabase(), sql, ...params)

    expect(steps).toContain(index)
    expect(steps).not.toContain("SCAN")
    expect(steps).not.toContain("TEMP B-TREE")
  })
})
