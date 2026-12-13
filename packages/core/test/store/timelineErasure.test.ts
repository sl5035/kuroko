import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { deleteAliases, type AliasTarget } from "../../src/store/aliases"
import { insertClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { accountEntityIds, deleteEntity, objectEntityId, readEntity } from "../../src/store/entities"
import { deleteKeyFacts } from "../../src/store/facts"
import { accountIdentities, deleteIdentity, deletePrincipal, hasIdentity } from "../../src/store/people"
import { ISSUE_OBJECT, OWNER, said } from "../ledger/support"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, insertFact, ISSUE, plainChange, RECORDED, retract, timelineDatabase } from "./timelineTables/support"

/** A second workspace of the same tracker. */
const SIDE = "acct-side"
/** An issue of the second workspace, under the first one's key. */
const SIDE_ISSUE = "entity-side-eng-101"
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** The database with the second workspace in it. */
function withSide(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: SIDE, source: "linear", label: "Another made-up workspace", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Stores an issue of the second workspace under the first one's key. */
function sideIssue(db: Db): void {
  insert(db, "entity", {
    id: SIDE_ISSUE,
    type: "issue",
    account_id: SIDE,
    source: "linear",
    object_id: "issue:ENG-101",
    label: "ENG-101",
    created_at: CREATED
  })
}

/** Stores a name of a target. */
function name(db: Db, target: AliasTarget, id: string, alias: string): void {
  insert(db, "alias", { target_kind: target, target_id: id, alias, alias_norm: alias.toLowerCase(), kind: "phrase", origin: "code" })
}

/** Every stored name, in the order of the names. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

/** Stores a person under the name they go by, or under none. */
function person(db: Db, id: string, displayName: string | null): void {
  insert(db, "principal", { id, display_name: displayName, created_at: CREATED })
}

/** Stores a person as one workspace of the tracker knows them, under the name it has for them, or under none. */
function identity(db: Db, id: string, accountId: string, principalId: string, displayName: string | null): void {
  insert(db, "identity", {
    id,
    account_id: accountId,
    source: "linear",
    external_id: `user:${id}`,
    display_name: displayName,
    kind: "person",
    principal_id: principalId,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED
  })
}

function count(db: Db, table: "claim" | "fact" | "fact_claim"): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${table}`)?.total ?? -1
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
})

describe("an entity", () => {
  test("of an object is found by its account, its source and its id, all three, whatever the state of its account", () => {
    const db = withSide()
    sideIssue(db)

    setAccountStatus(db, ACCOUNT, "disconnected")

    // The read of an entity gives the issue no more: an erasure has to find it all the same.
    expect(readEntity(db, ISSUE)).toBeUndefined()
    expect(objectEntityId(db, ISSUE_OBJECT)).toBe(ISSUE)
    expect(objectEntityId(db, { ...ISSUE_OBJECT, accountId: SIDE })).toBe(SIDE_ISSUE)
    expect(objectEntityId(db, { ...ISSUE_OBJECT, source: "github" })).toBeUndefined()
    expect(objectEntityId(db, { ...ISSUE_OBJECT, objectId: "issue:ENG-999" })).toBeUndefined()
  })

  test("goes with every claim and every fact about it and their links, and takes nothing of another entity", () => {
    const db = withSide()
    sideIssue(db)
    const owner = said({ value: "theo", at: CREATED })
    insertClaim(db, owner)
    const sideObject = { ...ISSUE_OBJECT, accountId: SIDE }
    insertClaim(db, said({ value: "maya", at: CREATED, key: { subjectId: SIDE_ISSUE, predicate: "owner" }, object: sideObject }))
    const fact = insertFact(db, { episode: "theo-1", value: "theo", from: CREATED })
    insert(db, "fact_claim", { fact_id: fact, claim_id: owner.id, role: "basis" })

    deleteEntity(db, ISSUE)

    expect(db.all("SELECT id FROM entity")).toEqual([{ id: SIDE_ISSUE }])
    expect(db.all("SELECT subject_id FROM claim")).toEqual([{ subject_id: SIDE_ISSUE }])
    expect([count(db, "fact"), count(db, "fact_claim")]).toEqual([0, 0])
  })

  test("of an account is listed for its removal, so many at most, and none of another account or of none", () => {
    const db = withSide()
    // Two more issues of the workspace, and one of the second workspace under the first one's key.
    const issues: [id: string, accountId: string, key: string][] = [
      ["entity-eng-102", ACCOUNT, "ENG-102"],
      ["entity-eng-103", ACCOUNT, "ENG-103"],
      [SIDE_ISSUE, SIDE, "ENG-101"]
    ]
    for (const [id, accountId, key] of issues) {
      insert(db, "entity", {
        id,
        type: "issue",
        account_id: accountId,
        source: "linear",
        object_id: `issue:${key}`,
        label: key,
        created_at: CREATED
      })
    }
    // A removal lists them once the account is marked, which is when the read of an entity gives them no more.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(accountEntityIds(db, ACCOUNT, 2)).toHaveLength(2)
    expect(accountEntityIds(db, ACCOUNT, 50).toSorted()).toEqual([ISSUE, "entity-eng-102", "entity-eng-103"])
    expect(accountEntityIds(db, SIDE, 50)).toEqual([SIDE_ISSUE])
    expect(accountEntityIds(db, "acct-nobody", 50)).toEqual([])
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

describe("the people", () => {
  test("an account knows are listed for its removal with the person each is, so many at most, and none of another account", () => {
    const db = withSide()
    person(db, "theo", "Theo Brandt")
    person(db, "maya", "Maya Okafor")
    identity(db, "theo-work", ACCOUNT, "theo", "Theo Brandt")
    identity(db, "maya-work", ACCOUNT, "maya", "Maya Okafor")
    identity(db, "theo-side", SIDE, "theo", "theo-b")

    expect(accountIdentities(db, ACCOUNT, 1)).toHaveLength(1)
    expect(accountIdentities(db, ACCOUNT, 50).toSorted((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
      { id: "maya-work", principalId: "maya" },
      { id: "theo-work", principalId: "theo" }
    ])
    expect(accountIdentities(db, SIDE, 50)).toEqual([{ id: "theo-side", principalId: "theo" }])
    expect(accountIdentities(db, "acct-nobody", 50)).toEqual([])
  })

  test("a person is known while an identity names them, and the table refuses to let the person go before the last one has", () => {
    const db = withSide()
    person(db, "theo", "Theo Brandt")
    identity(db, "theo-work", ACCOUNT, "theo", "Theo Brandt")
    identity(db, "theo-side", SIDE, "theo", "theo-b")
    // Somebody else, whom a source goes on knowing throughout.
    person(db, "maya", "Maya Okafor")
    identity(db, "maya-work", ACCOUNT, "maya", "Maya Okafor")

    expect(hasIdentity(db, "theo")).toBe(true)
    deleteIdentity(db, "theo-side")
    expect(hasIdentity(db, "theo")).toBe(true)
    expect(() => deletePrincipal(db, "theo")).toThrow(/^FOREIGN KEY constraint failed$/)
    deleteIdentity(db, "theo-work")
    expect(hasIdentity(db, "theo")).toBe(false)
    deletePrincipal(db, "theo")

    expect(db.all("SELECT id, principal_id AS principalId FROM identity")).toEqual([{ id: "maya-work", principalId: "maya" }])
    expect(db.all("SELECT id FROM principal")).toEqual([{ id: "maya" }])
  })
})

describe("the statements of an erasure and of a removal", () => {
  // Each statement is its function's own, explained as the function runs it. The one that names a person again after a
  // removal puts that person's identities in order, and is held with the tests of a person's name.
  const STATEMENTS: [what: string, work: (db: Db) => unknown, index: string][] = [
    ["the names of a target", (db) => deleteAliases(db, "entity", ISSUE), "sqlite_autoindex_alias_1 (target_kind=? AND target_id=?)"],
    [
      "the entity of an object",
      (db) => objectEntityId(db, ISSUE_OBJECT),
      "sqlite_autoindex_entity_2 (account_id=? AND source=? AND object_id=?)"
    ],
    ["every version of a key", (db) => deleteKeyFacts(db, OWNER), "fact_key (subject_id=? AND predicate=?)"],
    ["an entity's own row", (db) => deleteEntity(db, ISSUE), "sqlite_autoindex_entity_1 (id=?)"],
    ["an account's entities", (db) => accountEntityIds(db, ACCOUNT, 2), "sqlite_autoindex_entity_2 (account_id=?)"],
    ["an account's identities", (db) => accountIdentities(db, ACCOUNT, 4), "sqlite_autoindex_identity_2 (account_id=?)"],
    ["whether a person is known", (db) => hasIdentity(db, "principal-theo"), "identity_principal (principal_id=?)"],
    ["an identity's own row", (db) => deleteIdentity(db, "identity-theo"), "sqlite_autoindex_identity_1 (id=?)"],
    ["a person's own row", (db) => deletePrincipal(db, "principal-theo"), "sqlite_autoindex_principal_1 (id=?)"]
  ]

  test.each(STATEMENTS)("%s: found through an index, and no table is read whole or sorted for it", (_what, work, index) => {
    const steps = planOf(timelineDatabase(), work)

    expect(steps).toContain(index)
    expect(steps).not.toContain("SCAN")
    expect(steps).not.toContain("TEMP B-TREE")
  })
})
