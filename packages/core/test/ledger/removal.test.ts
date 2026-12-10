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
import { insert, rowsOf, TIMELINE_TABLES } from "../store/migrations/support"
import { ACCOUNT, believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said, type Said } from "./support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** A question that came up in the chat: a subject of no account. */
const TOPIC = "topic-retries"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
/** The time every step is handed, after everything a test stored before it. */
const AFTER = "2026-12-01T00:00:00.000Z"
/** What a step says when it found nothing to take. */
const NOTHING: TimelineStep = { taken: false, subjectIds: [] }
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** A message of the chat: an object of its own, which a model reads claims from. */
function message(id: string): ObjectRef {
  return { accountId: CHAT, source: "slack", objectId: `message:${id}` }
}

/** What written text decided, about the topic unless another key is given. */
function decided(value: string, at: string, object: ObjectRef, key = DECISION): Said {
  return { value, at, tier: 2, kind: "text", key, object }
}

/** Stores a topic, which is of no account. */
function topic(db: Db, id: string, label: string): void {
  insert(db, "entity", { id, type: "topic", label, created_at: CREATED })
}

/** The database with the chat's account beside the tracker's, and a topic that belongs to neither. */
function withTopic(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  topic(db, TOPIC, "What is the cap on retries?")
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

/** Stores the note that an extraction ran for one unit of an account. */
function extractionRun(db: Db, accountId: string, unit: string): void {
  insert(db, "extraction_run", {
    derivation_id: `${accountId}/${unit}`,
    account_id: accountId,
    source: "slack",
    unit_key: `thread:${unit}`,
    model: "made-up-model",
    prompt_version: "made-up-prompt-1",
    proposed: 1,
    kept: 0,
    at: CREATED
  })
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
    const db = withTopic()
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
    // A message of the chat proposes another owner for the first issue, and a model read a name of the topic from it.
    const proposal = said({ value: "ines", at: CHANGED, tier: 2, object: message("9") })
    insertClaim(db, proposal)
    name(db, "entity", TOPIC, "ines takes it", proposal.id)
    recomputeKey(db, OWNER, RECORDED)
    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(TIMELINE_STEP.entities).toBe(2)
    expect(held(db)).toEqual([6, 6, 6, 6])

    const told: string[][] = []
    const left = [1, 2, 3].map(() => {
      const step = removeTimelineStep(db, ACCOUNT, AFTER)
      expect(step.taken).toBe(true)
      told.push(step.subjectIds)
      return count(db, "entity WHERE account_id = ?", ACCOUNT)
    })

    expect(left).toEqual([3, 1, 0])
    expect(told.map((subjectIds) => subjectIds.length)).toEqual([2, 2, 1])
    expect(told).toEqual(told.map((subjectIds) => subjectIds.toSorted()))
    expect(told.flat().toSorted()).toEqual(issues.toSorted())
    // What the chat's message said of the first issue went with the issue, and the name read from it before that.
    expect(held(db)).toEqual([0, 0, 0, 0])
    expect(db.all("SELECT id FROM entity")).toEqual([{ id: TOPIC }])
    expect(removeTimelineStep(db, ACCOUNT, AFTER)).toEqual(NOTHING)
  })

  test("then erases, two objects to a step, what its other objects said of a topic and of another account's item, and folds those again", () => {
    const db = withTopic()
    const topicOwner: FactKey = { subjectId: TOPIC, predicate: "owner" }
    const reviewer: FactKey = { subjectId: "topic-other", predicate: "decision" }
    topic(db, "topic-other", "Who reviews?")
    name(db, "entity", "topic-other", "review duty")
    // The tracker's own word on its issue and on the topic, which a comment decided first.
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said(decided("3", CREATED, { ...ISSUE_OBJECT, objectId: "comment:c-1" })))
    // Three messages of the chat. The first by its id speaks of the subject that is last by its id, the second of that
    // subject and of the issue, and the third of a topic that nothing else speaks of.
    insertClaim(db, said(decided("5", CHANGED, message("1"))))
    insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, object: message("2") }))
    insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, key: topicOwner, object: message("2") }))
    insertClaim(db, said(decided("sam", CREATED, message("3"), reviewer)))
    for (const key of [OWNER, DECISION, topicOwner, reviewer]) recomputeKey(db, key, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open) ines[10-10T10:05,open):proposed")
    expect(believedOf(db, DECISION)).toBe("3[10-01T09:30,10-10T10:05) 5[10-10T10:05,open)")
    setAccountStatus(db, CHAT, "disconnected")
    expect(TIMELINE_STEP.objects).toBe(2)

    const first = removeTimelineStep(db, CHAT, AFTER)
    const between = count(db, "claim WHERE account_id = ?", CHAT)
    const second = removeTimelineStep(db, CHAT, AFTER)

    expect(first).toEqual({ taken: true, subjectIds: [ISSUE, TOPIC] })
    expect(between).toBe(1)
    expect(second).toEqual({ taken: true, subjectIds: ["topic-other"] })
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
    expect(believedOf(db, DECISION)).toBe("3[10-01T09:30,open)")
    expect(count(db, "fact WHERE value_key IN ('ines', '5', 'sam') OR valid_to = ?", CHANGED)).toBe(0)
    // Each key the chat had spoken of was written again from the tracker's word, at the time the step was handed.
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    // The topic that the chat alone spoke of went with its name, and the one the tracker's comment decided stays.
    expect(db.all("SELECT id FROM entity WHERE type = 'topic'")).toEqual([{ id: TOPIC }])
    expect(names(db)).toEqual([])
  })

  test("then takes its people, four to a step: an identity with its names, and a person no source knows any more with the names the user gave", () => {
    const db = withTopic()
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
      expect(removeTimelineStep(db, CHAT, AFTER)).toEqual({ taken: true, subjectIds: [] })
      return [count(db, "identity"), count(db, "principal"), count(db, "alias")]
    })

    expect(left).toEqual([
      [5, 5, 15],
      [1, 1, 3],
      [0, 0, 0]
    ])
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)
    expect(found(db, "made")).toBe(0)
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("a person another account still knows stays, with the names of the identity that stays and the user's, and is named again from the identities that are left", () => {
    const db = withTopic()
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

    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual({ taken: true, subjectIds: [] })
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)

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
    const db = withTopic()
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
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual({ taken: true, subjectIds: [] })
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)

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

  test("last takes the notes that an extraction ran for the account's units, a hundred to a step", () => {
    const db = withTopic()
    for (let n = 0; n < 201; n += 1) extractionRun(db, CHAT, `m${n}`)
    extractionRun(db, ACCOUNT, "m0")
    setAccountStatus(db, CHAT, "disconnected")
    expect(TIMELINE_STEP.extractionRuns).toBe(100)

    const left = [1, 2, 3].map(() => {
      expect(removeTimelineStep(db, CHAT, AFTER)).toEqual({ taken: true, subjectIds: [] })
      return count(db, "extraction_run WHERE account_id = ?", CHAT)
    })

    expect(left).toEqual([101, 1, 0])
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)
    expect(db.all("SELECT account_id AS accountId FROM extraction_run")).toEqual([{ accountId: ACCOUNT }])
  })

  test("takes of one kind in a step and of no second, the kinds in turn, and after the last nothing of the account is in any table of the timeline", () => {
    const db = withTopic()
    // One of each kind, all of the chat's account: a document that states its own status, a message that decides the
    // topic, a person, and the note of an extraction.
    const document: ObjectRef = { accountId: CHAT, source: "gdrive", objectId: "document:7" }
    const id = ensureEntity(db, { ...document, type: "document", label: "Quokka census plan" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    name(db, "entity", id, "Quokka census plan")
    insertClaim(db, said({ value: "draft", at: CREATED, kind: "category", text: "Quokka draft", key: status, object: document }))
    insertClaim(db, said({ ...decided("quokka-5", CREATED, message("2")), text: "The quokka cap is 5" }))
    recomputeKey(db, status, RECORDED)
    recomputeKey(db, DECISION, RECORDED)
    person(db, "wren", "Wren Quokka")
    identity(db, "wren-chat", CHAT, "wren", "Wren Quokka")
    name(db, "identity", "wren-chat", "Wren Quokka")
    extractionRun(db, CHAT, "quokka")
    insert(db, "identity_decision", {
      at: CREATED,
      identity_id: "wren-chat",
      from_principal: "wren",
      to_principal: "wren-2",
      action: "merge"
    })
    setAccountStatus(db, CHAT, "disconnected")
    const ofTheChat = (): number[] =>
      ["entity", "claim", "identity", "extraction_run"].map((table) => count(db, `${table} WHERE account_id = ?`, CHAT))
    expect(found(db, "quokka")).toBe(2)

    // Four steps, one for each kind, and a fifth that finds nothing more.
    const left = [ofTheChat()]
    for (let step = 1; step <= 4; step += 1) {
      removeTimelineStep(db, CHAT, AFTER)
      left.push(ofTheChat())
    }

    expect(left).toEqual([
      [1, 2, 1, 1],
      [0, 1, 1, 1],
      [0, 0, 1, 1],
      [0, 0, 0, 1],
      [0, 0, 0, 0]
    ])
    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)
    const rows = JSON.stringify(rowsOf(db, TIMELINE_TABLES))
    expect(rows.toLowerCase()).not.toContain("quokka")
    expect(rows).not.toContain(CHAT)
    expect(found(db, "quokka")).toBe(0)
    // What the user decided of the account's people goes with them.
    expect(db.all("SELECT identity_id AS identityId FROM identity_decision")).toEqual([])
    // The topic lost the last word that was said of it, and the tracker's issue is as it was.
    expect(db.all("SELECT id FROM entity")).toEqual([{ id: ISSUE }])
  })

  test("goes past an object that said something under a name the table no longer has, step by step, and the last leaves nothing of the account", () => {
    const db = withTopic()
    insertClaim(db, said(decided("5", CREATED, message("1"))))
    insertClaim(db, said(decided("sam", CREATED, message("1"), { subjectId: TOPIC, predicate: "reviewer" })))
    recomputeKey(db, DECISION, RECORDED)
    person(db, "wren", "Wren Okafor")
    identity(db, "wren-chat", CHAT, "wren", "Wren Okafor")
    extractionRun(db, CHAT, "m1")
    setAccountStatus(db, CHAT, "disconnected")

    const steps = [1, 2, 3, 4].map(() => removeTimelineStep(db, CHAT, AFTER))

    expect(steps).toEqual([{ taken: true, subjectIds: [TOPIC] }, { taken: true, subjectIds: [] }, { taken: true, subjectIds: [] }, NOTHING])
    expect(JSON.stringify(rowsOf(db, TIMELINE_TABLES))).not.toContain(CHAT)
    expect(held(db)).toEqual([0, 0, 0, 0])
    expect(db.all("SELECT id FROM entity")).toEqual([{ id: ISSUE }])
  })

  test("takes nothing of another account, and gives nothing for an account the timeline holds nothing of", () => {
    const db = withTopic()
    // Everything here is the tracker's: an issue with its name and its owner, a person, and the note of an extraction.
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, RECORDED)
    name(db, "entity", ISSUE, "ENG-101")
    person(db, "theo", "Theo Brandt")
    identity(db, "theo-tracker", ACCOUNT, "theo", "Theo Brandt")
    extractionRun(db, ACCOUNT, "m0")
    setAccountStatus(db, CHAT, "disconnected")
    const written = changes(db)

    expect(removeTimelineStep(db, CHAT, AFTER)).toEqual(NOTHING)
    expect(removeTimelineStep(db, "acct-nobody", AFTER)).toEqual(NOTHING)

    expect(changes(db) - written).toBe(0)
  })

  test("a step that fails takes nothing", () => {
    const db = withTopic()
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

    expect(() => removeTimelineStep(db, CHAT, AFTER)).toThrow("refused by the test")

    expect([count(db, "identity"), count(db, "principal"), count(db, "alias")]).toEqual([2, 2, 2])
  })
})
