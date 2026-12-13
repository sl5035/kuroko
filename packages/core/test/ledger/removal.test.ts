import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { removeTimelineStep, TIMELINE_STEP, type TimelineStep } from "../../src/ledger/removal"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import type { AliasTarget } from "../../src/store/aliases"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { appendIdentityDecision } from "../../src/store/identityDecisions"
import { readPrincipal } from "../../src/store/people"
import { insert, rowsOf, TIMELINE_TABLES_NOW } from "../store/migrations/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said } from "./support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** What a step says when it found nothing to take. */
const NOTHING: TimelineStep = { taken: false, subjectIds: [] }
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"
/** The tables of the timeline, with the one that names the keys an object spoke of. */
const EVERY_TABLE = [...TIMELINE_TABLES_NOW, "object_key"]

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

/** Stores a name the user gave a person: the one kind of name that is the person's own, and no identity's. */
function nameByUser(db: Db, principalId: string, alias: string): void {
  insert(db, "alias", {
    target_kind: "principal",
    target_id: principalId,
    alias,
    alias_norm: alias.toLowerCase(),
    kind: "given",
    origin: "user"
  })
}

/** Stores a person under the name they go by, or under none. */
function person(db: Db, id: string, displayName: string | null): void {
  insert(db, "principal", { id, display_name: displayName, created_at: CREATED })
}

/** Stores a person as one account knows them, under the name that account has for them, or under none. */
function identity(db: Db, id: string, accountId: string, principalId: string, displayName: string | null): void {
  insert(db, "identity", {
    id,
    account_id: accountId,
    source: accountId === CHAT ? "slack" : "linear",
    external_id: `user:${id}`,
    display_name: displayName,
    kind: "person",
    principal_id: principalId,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED
  })
}

/** Stores that the user moved an identity from one person to another, by a merge or by its undo, and returns the row's number. */
function movedByUser(db: Db, identityId: string, from: string, to: string, action: "merge" | "undo"): number {
  return appendIdentityDecision(db, { at: CHANGED, identityId, fromPrincipal: from, toPrincipal: to, action })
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

describe("removeTimelineStep", () => {
  test("takes the account's entities first, two to a step, each with its names and with every claim and fact about it", () => {
    const db = withChat()
    // Five issues of the tracker, each with its key as a name and an owner on the tracker's own word.
    const issues = [ISSUE]
    for (const n of [2, 3, 4, 5]) {
      issues.push(ensureEntity(db, { ...ISSUE_OBJECT, objectId: `issue:ENG-10${n}`, type: "issue", label: `ENG-10${n}` }, CREATED))
    }
    for (const [n, subjectId] of issues.entries()) {
      const key: FactKey = { subjectId, predicate: "owner" }
      name(db, "entity", subjectId, `ENG-10${n + 1}`)
      insertClaim(db, said({ value: "maya", at: CREATED, key, object: { ...ISSUE_OBJECT, objectId: `issue:ENG-10${n + 1}` } }))
      recomputeKey(db, key, RECORDED)
    }
    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(TIMELINE_STEP.entities).toBe(2)
    expect(held(db)).toEqual([5, 5, 5, 5])

    const told: string[][] = []
    const left = [1, 2, 3].map(() => {
      const step = removeTimelineStep(db, ACCOUNT)
      expect(step.taken).toBe(true)
      told.push(step.subjectIds)
      return count(db, "entity WHERE account_id = ?", ACCOUNT)
    })

    expect(left).toEqual([3, 1, 0])
    expect(told.map((subjectIds) => subjectIds.length)).toEqual([2, 2, 1])
    expect(told).toEqual(told.map((subjectIds) => subjectIds.toSorted()))
    expect(told.flat().toSorted()).toEqual(issues.toSorted())
    expect(held(db)).toEqual([0, 0, 0, 0])
    expect(db.all("SELECT id FROM entity")).toEqual([])
    expect(removeTimelineStep(db, ACCOUNT)).toEqual(NOTHING)
  })

  test("then takes its people, four to a step: an identity with its names, and a person no source knows any more with the names the user gave", () => {
    const db = withChat()
    // Nine people the chat alone knows, each under a name and a handle, and each with a name the user gave them.
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      person(db, `person-${n}`, `Made-up Person ${n}`)
      identity(db, `chat-${n}`, CHAT, `person-${n}`, `Made-up Person ${n}`)
      name(db, "identity", `chat-${n}`, `Made-up Person ${n}`)
      name(db, "identity", `chat-${n}`, `handle${n}`)
      nameByUser(db, `person-${n}`, `The ${n}th`)
    }
    setAccountStatus(db, CHAT, "disconnected")
    expect(TIMELINE_STEP.identities).toBe(4)
    expect(found(db, "made")).toBe(9)

    const left = [1, 2, 3].map(() => {
      expect(removeTimelineStep(db, CHAT)).toEqual({ taken: true, subjectIds: [] })
      return [count(db, "identity"), count(db, "principal"), count(db, "alias")]
    })

    expect(left).toEqual([
      [5, 5, 15],
      [1, 1, 3],
      [0, 0, 0]
    ])
    expect(removeTimelineStep(db, CHAT)).toEqual(NOTHING)
    expect(found(db, "made")).toBe(0)
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("a person another account still knows stays, with the names of the identity that stays and the user's, and is named again from the identities that are left", () => {
    const db = withChat()
    // Three people both accounts know. Theo goes by the name the tracker has for him, Maya by the chat's, and Sam by none.
    person(db, "theo", "Theo Brandt")
    identity(db, "theo-tracker", ACCOUNT, "theo", "Theo Brandt")
    identity(db, "theo-chat", CHAT, "theo", "theo-b")
    person(db, "maya", "mayao")
    identity(db, "maya-tracker", ACCOUNT, "maya", "Maya Okafor")
    identity(db, "maya-chat", CHAT, "maya", "mayao")
    person(db, "sam", null)
    identity(db, "sam-tracker", ACCOUNT, "sam", null)
    identity(db, "sam-chat", CHAT, "sam", null)
    name(db, "identity", "theo-tracker", "Theo Brandt")
    name(db, "identity", "theo-chat", "theo-b")
    nameByUser(db, "theo", "Teddy")
    setAccountStatus(db, CHAT, "disconnected")
    expect(found(db, "theo-b")).toBe(1)

    expect(removeTimelineStep(db, CHAT)).toEqual({ taken: true, subjectIds: [] })
    expect(removeTimelineStep(db, CHAT)).toEqual(NOTHING)

    // Maya's name was the chat's word alone: she is called what the tracker, the one account that still knows her, calls her.
    expect(db.all("SELECT id, display_name AS name FROM principal ORDER BY id")).toEqual([
      { id: "maya", name: "Maya Okafor" },
      { id: "sam", name: null },
      { id: "theo", name: "Theo Brandt" }
    ])
    expect(db.all("SELECT id FROM identity ORDER BY id")).toEqual([{ id: "maya-tracker" }, { id: "sam-tracker" }, { id: "theo-tracker" }])
    expect(names(db)).toEqual(["Teddy", "Theo Brandt"])
    expect(found(db, "theo-b")).toBe(0)
  })

  test("takes with each identity what the user decided of it, and leaves what they decided of another account's identity", () => {
    const db = withChat()
    // Maya of the chat, whom the user joined to Maya of the tracker.
    person(db, "maya", "mayao")
    identity(db, "maya-tracker", ACCOUNT, "maya", "Maya Okafor")
    identity(db, "maya-chat", CHAT, "maya", "mayao")
    movedByUser(db, "maya-chat", "maya-of-chat", "maya", "merge")
    // The person made for Theo of the chat, whom the user joined Theo of the tracker to.
    person(db, "theo", "theo-b")
    identity(db, "theo-chat", CHAT, "theo", "theo-b")
    identity(db, "theo-tracker", ACCOUNT, "theo", "Theo Brandt")
    const theosMerge = movedByUser(db, "theo-tracker", "theo-of-tracker", "theo", "merge")
    // Sam of the chat, whom the user joined to Sam of the tracker and parted again, and Ines, of whom the user decided nothing.
    person(db, "sam", "Sam Lee")
    identity(db, "sam-tracker", ACCOUNT, "sam", "Sam Lee")
    person(db, "sam-of-chat", "saml")
    identity(db, "sam-chat", CHAT, "sam-of-chat", "saml")
    movedByUser(db, "sam-chat", "sam-of-chat", "sam", "merge")
    movedByUser(db, "sam-chat", "sam", "sam-of-chat", "undo")
    person(db, "ines", "Ines Ito")
    identity(db, "ines-chat", CHAT, "ines", "Ines Ito")
    setAccountStatus(db, CHAT, "disconnected")
    expect(TIMELINE_STEP.identities).toBe(4)

    // The chat's four identities are one step, as they are when the user decided nothing of them.
    expect(removeTimelineStep(db, CHAT)).toEqual({ taken: true, subjectIds: [] })
    expect(removeTimelineStep(db, CHAT)).toEqual(NOTHING)

    expect(db.all("SELECT seq, identity_id AS identityId FROM identity_decision")).toEqual([
      { seq: theosMerge, identityId: "theo-tracker" }
    ])
    expect(db.all("SELECT id, principal_id AS principalId FROM identity ORDER BY id")).toEqual([
      { id: "maya-tracker", principalId: "maya" },
      { id: "sam-tracker", principalId: "sam" },
      { id: "theo-tracker", principalId: "theo" }
    ])
    // Theo's person, made for the chat's identity, stays by the tracker's, and is called what the tracker calls him, read and stored alike.
    expect(readPrincipal(db, "theo")?.displayName).toBe("Theo Brandt")
    expect(db.all("SELECT id, display_name AS name FROM principal ORDER BY id")).toEqual([
      { id: "maya", name: "Maya Okafor" },
      { id: "sam", name: "Sam Lee" },
      { id: "theo", name: "Theo Brandt" }
    ])
  })

  test("takes of one kind in a step and of no second, the kinds in turn, and after the last nothing of the account is in any table of the timeline", () => {
    const db = withChat()
    // One of each kind, all of the chat's account: a document that states its own status, and a person.
    const document: ObjectRef = { accountId: CHAT, source: "gdrive", objectId: "document:7" }
    const id = ensureEntity(db, { ...document, type: "document", label: "Quokka census plan" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    name(db, "entity", id, "Quokka census plan")
    insertClaim(db, said({ value: "draft", at: CREATED, kind: "category", text: "Quokka draft", key: status, object: document }))
    recomputeKey(db, status, RECORDED)
    person(db, "wren", "Wren Quokka")
    identity(db, "wren-chat", CHAT, "wren", "Wren Quokka")
    name(db, "identity", "wren-chat", "Wren Quokka")
    insert(db, "identity_decision", {
      at: CREATED,
      identity_id: "wren-chat",
      from_principal: "wren",
      to_principal: "wren-2",
      action: "merge"
    })
    setAccountStatus(db, CHAT, "disconnected")
    const ofTheChat = (): number[] => ["entity", "claim", "identity"].map((table) => count(db, `${table} WHERE account_id = ?`, CHAT))
    expect(found(db, "quokka")).toBe(2)

    // Two steps, one for each kind, and a third that finds nothing more.
    const left = [ofTheChat()]
    for (let step = 1; step <= 2; step += 1) {
      removeTimelineStep(db, CHAT)
      left.push(ofTheChat())
    }

    expect(left).toEqual([
      [1, 1, 1],
      [0, 0, 1],
      [0, 0, 0]
    ])
    expect(removeTimelineStep(db, CHAT)).toEqual(NOTHING)
    const rows = JSON.stringify(rowsOf(db, EVERY_TABLE))
    expect(rows.toLowerCase()).not.toContain("quokka")
    expect(rows).not.toContain(CHAT)
    expect(found(db, "quokka")).toBe(0)
    expect(count(db, "claim")).toBe(0)
    // What the user decided of the account's people goes with them.
    expect(db.all("SELECT identity_id AS identityId FROM identity_decision")).toEqual([])
    // The tracker's issue is as it was.
    expect(db.all("SELECT id FROM entity")).toEqual([{ id: ISSUE }])
  })

  test("takes nothing of another account, and gives nothing for an account the timeline holds nothing of", () => {
    const db = withChat()
    // Everything here is the tracker's: an issue with its name and its owner, and a person.
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, RECORDED)
    name(db, "entity", ISSUE, "ENG-101")
    person(db, "theo", "Theo Brandt")
    identity(db, "theo-tracker", ACCOUNT, "theo", "Theo Brandt")
    setAccountStatus(db, CHAT, "disconnected")
    const written = changes(db)

    expect(removeTimelineStep(db, CHAT)).toEqual(NOTHING)
    expect(removeTimelineStep(db, "acct-nobody")).toEqual(NOTHING)

    expect(changes(db) - written).toBe(0)
  })

  test("a step that fails takes nothing", () => {
    const db = withChat()
    for (const n of [1, 2]) {
      person(db, `person-${n}`, `Made-up Person ${n}`)
      identity(db, `chat-${n}`, CHAT, `person-${n}`, `Made-up Person ${n}`)
      name(db, "identity", `chat-${n}`, `Made-up Person ${n}`)
    }
    setAccountStatus(db, CHAT, "disconnected")
    // The table lets one person go and refuses the second, when the first is already taken with their identity and its name.
    db.exec(
      `CREATE TRIGGER refuse_the_last BEFORE DELETE ON principal WHEN (SELECT count(*) FROM principal) = 1
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    expect(() => removeTimelineStep(db, CHAT)).toThrow("refused by the test")

    expect([count(db, "identity"), count(db, "principal"), count(db, "alias")]).toEqual([2, 2, 2])
  })
})
