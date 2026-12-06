import { describe, expect, test } from "vitest"
import { deleteAccount, insertAccount } from "../../../src/store/accounts"
import type { Db, SqlValue } from "../../../src/store/database"
import { insert, rowsOf, TIMELINE_TABLES } from "../migrations/support"
import { ACCOUNT, CREATED, ISSUE, timelineDatabase } from "./support"

const THEO = "principal-theo"
// A claim as a model makes one: with what kind of statement its quote is, and where in the stored text the quote lies.
const QUOTED = { method: "llm", tier: 2, speech_act: "states", quote_start: 0, quote_end: 10 }
const QUOTE_RULE =
  /^CHECK constraint failed: \(method = 'llm'\) = \(quote_start IS NOT NULL AND quote_end IS NOT NULL AND speech_act IS NOT NULL\)$/

type Row = Record<string, SqlValue>

/** Stores a claim that Maya owns the issue, which code read from the tracker's own record of it unless the test says otherwise. */
function claim(db: Db, id: string, more: Row = {}): void {
  insert(db, "claim", {
    id,
    account_id: ACCOUNT,
    source: "linear",
    object_id: "issue:ENG-101",
    event_seq: 1,
    ordinal: 0,
    subject_id: ISSUE,
    predicate: "owner",
    op: "set",
    value_kind: "identity",
    value_key: "identity-maya",
    value_text: "Maya Okafor",
    effective_from: CREATED,
    effective_basis: "created",
    asserted_at: CREATED,
    tier: 1,
    method: "code",
    derivation_id: "derivation-1",
    ...more
  })
}

/** Stores a proposed, open fact that Maya owns the issue, which the rules on a key's current value leave alone, and returns its row id. */
function proposed(db: Db, episode: string, more: Row = {}): number {
  insert(db, "fact", {
    episode_id: episode,
    subject_id: ISSUE,
    predicate: "owner",
    single: 1,
    value_kind: "identity",
    value_key: "identity-maya",
    value_text: "Maya Okafor",
    valid_from: CREATED,
    status: "proposed",
    tier: 2,
    recorded_at: CREATED,
    ...more
  })
  return db.get<{ id: number }>("SELECT id FROM fact WHERE episode_id = ?", episode)?.id ?? -1
}

/** Records that a made-up model read one state of the issue, for the tracker's account unless the test says otherwise. */
function extraction(db: Db, derivationId: string, more: Row = {}): void {
  insert(db, "extraction_run", {
    derivation_id: derivationId,
    account_id: ACCOUNT,
    source: "linear",
    unit_key: "object:issue:ENG-101",
    model: "made-up-model",
    prompt_version: "made-up-prompt-1",
    proposed: 1,
    kept: 0,
    at: CREATED,
    ...more
  })
}

/** Stores Theo as one account knows him, under a short name: the tracker's account unless the test says otherwise. */
function identity(db: Db, key: string, more: Row = {}): void {
  insert(db, "identity", {
    id: `identity-${key}`,
    account_id: ACCOUNT,
    source: "linear",
    external_id: `user-${key}`,
    kind: "person",
    principal_id: THEO,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED,
    ...more
  })
}

describe("the timeline's tables of claims and of evidence", () => {
  test("a claim read by code or made by the user carries no quote, and a model's carries its quote and its act", () => {
    const db = timelineDatabase()

    expect(() => claim(db, "claim-code")).not.toThrow()
    expect(() => claim(db, "claim-user", { method: "user", tier: 0 })).not.toThrow()
    expect(() => claim(db, "claim-model", QUOTED)).not.toThrow()
    for (const missing of ["speech_act", "quote_start", "quote_end"]) {
      expect(() => claim(db, `claim-no-${missing}`, { ...QUOTED, [missing]: null }), missing).toThrow(QUOTE_RULE)
    }
    expect(() => claim(db, "claim-code-quoting", { ...QUOTED, method: "code" })).toThrow(QUOTE_RULE)
  })

  test("a tier is 0, 1, 2 or 3", () => {
    const db = timelineDatabase()
    const tiered = (tier: number): void => claim(db, `claim-tier-${tier}`, { tier })

    for (const tier of [0, 1, 2, 3]) expect(() => tiered(tier), `tier ${tier}`).not.toThrow()
    for (const tier of [-1, 4]) expect(() => tiered(tier), `tier ${tier}`).toThrow(/^CHECK constraint failed: tier BETWEEN 0 AND 3$/)
  })

  test.each([
    ["op", ["set", "add", "remove"], "replace"],
    ["value_kind", ["none", "identity", "category", "date", "text"], "number"],
    ["effective_basis", ["recorded", "created", "observed", "stated", "said"], "guessed"],
    ["method", ["code", "llm", "user"], "human"]
  ])("claim.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = timelineDatabase()

    // A model's claim is taken only with its quote and its act, so that one value comes with them.
    for (const value of values) {
      expect(() => claim(db, `claim-${value}`, value === "llm" ? QUOTED : { [column]: value }), value).not.toThrow()
    }
    // The engine names the check as the table writes it: the column, then its list in order.
    const list = values.map((value) => `'${value}'`).join(", ")
    expect(() => claim(db, `claim-${other}`, { [column]: other })).toThrow(
      new RegExp(`^CHECK constraint failed: ${column} IN \\(${list}\\)$`)
    )
  })

  test("a claim about no entity, or of no account, is refused", () => {
    const db = timelineDatabase()

    expect(() => claim(db, "claim-maya", { subject_id: "entity-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => claim(db, "claim-maya", { account_id: "acct-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => claim(db, "claim-maya")).not.toThrow()
  })

  // A text column takes a number and stores it as text, so what it is seen to refuse is a blob.
  test("a column refuses a value of another kind", () => {
    const db = timelineDatabase()

    expect(() => claim(db, "claim-maya", { event_seq: "first" })).toThrow(/^cannot store TEXT value in INTEGER column claim\.event_seq$/)
    expect(() => insert(db, "principal", { id: THEO, display_name: new Uint8Array([1, 2]), created_at: CREATED })).toThrow(
      /^cannot store BLOB value in TEXT column principal\.display_name$/
    )
  })

  test("an extraction is recorded once for a derivation", () => {
    const db = timelineDatabase()
    extraction(db, "derivation-1")

    expect(() => extraction(db, "derivation-1")).toThrow(/^UNIQUE constraint failed: extraction_run\.derivation_id$/)
    expect(() => extraction(db, "derivation-2", { account_id: "acct-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => extraction(db, "derivation-2")).not.toThrow()
  })

  test("a link names its role, and one claim backs one version in two roles but not twice in one", () => {
    const db = timelineDatabase()
    claim(db, "claim-maya")
    const fact = proposed(db, "maya-1")
    const link = (more: Row = {}): void => insert(db, "fact_claim", { fact_id: fact, claim_id: "claim-maya", role: "basis", ...more })

    for (const role of ["basis", "corroborates", "closes", "disputes"]) expect(() => link({ role }), role).not.toThrow()
    expect(() => link({ role: "proof" })).toThrow(/^CHECK constraint failed: role IN \('basis', 'corroborates', 'closes', 'disputes'\)$/)
    expect(() => link()).toThrow(/^UNIQUE constraint failed: fact_claim\.fact_id, fact_claim\.claim_id, fact_claim\.role$/)
    expect(() => link({ fact_id: fact + 1 })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => link({ claim_id: "claim-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
  })
})

describe("what goes with a row of the timeline's tables", () => {
  test("a claim that goes takes its links and leaves the fact, with its text and no evidence", () => {
    const db = timelineDatabase()
    claim(db, "claim-maya")
    const fact = proposed(db, "maya-1")
    insert(db, "fact_claim", { fact_id: fact, claim_id: "claim-maya", role: "basis" })

    db.run("DELETE FROM claim WHERE id = ?", "claim-maya")

    expect(db.all("SELECT claim_id FROM fact_claim")).toEqual([])
    expect(db.all("SELECT id, value_text FROM fact")).toEqual([{ id: fact, value_text: "Maya Okafor" }])
  })

  test("a fact that goes takes its links and leaves the claim", () => {
    const db = timelineDatabase()
    claim(db, "claim-maya")
    const fact = proposed(db, "maya-1")
    insert(db, "fact_claim", { fact_id: fact, claim_id: "claim-maya", role: "basis" })

    db.run("DELETE FROM fact WHERE id = ?", fact)

    expect(db.all("SELECT claim_id FROM fact_claim")).toEqual([])
    expect(db.all("SELECT id FROM claim")).toEqual([{ id: "claim-maya" }])
  })

  test("an entity that goes takes its claims, its facts and their links", () => {
    const db = timelineDatabase()
    claim(db, "claim-maya")
    insert(db, "fact_claim", { fact_id: proposed(db, "maya-1"), claim_id: "claim-maya", role: "basis" })

    db.run("DELETE FROM entity WHERE id = ?", ISSUE)

    expect(rowsOf(db, ["claim", "fact", "fact_claim"])).toEqual({ claim: [], fact: [], fact_claim: [] })
  })

  test("an account's row that goes takes what refers to it, and leaves the people, every name, the user's decisions and a topic with the facts about it", () => {
    const db = timelineDatabase()
    insert(db, "principal", { id: THEO, display_name: "Theo Brandt", created_at: CREATED })
    identity(db, "theo")
    insert(db, "alias", { target_kind: "principal", target_id: THEO, alias: "Theo", alias_norm: "theo", kind: "given", origin: "user" })
    insert(db, "alias", { target_kind: "entity", target_id: ISSUE, alias: "ENG-101", alias_norm: "eng-101", kind: "key", origin: "code" })
    insert(db, "identity_decision", {
      at: CREATED,
      identity_id: "identity-theo",
      from_principal: "principal-tbrandt",
      to_principal: THEO,
      action: "merge"
    })
    extraction(db, "derivation-1")
    claim(db, "claim-issue")
    insert(db, "fact_claim", { fact_id: proposed(db, "issue-1"), claim_id: "claim-issue", role: "basis" })
    // A topic is of no account. What is known of this one was read from the account's issue.
    const topic = { subject_id: "topic-billing" }
    insert(db, "entity", { id: "topic-billing", type: "topic", label: "Billing migration", created_at: CREATED })
    claim(db, "claim-topic", topic)
    insert(db, "fact_claim", { fact_id: proposed(db, "topic-1", topic), claim_id: "claim-topic", role: "basis" })

    expect(deleteAccount(db, ACCOUNT)).toBe(true)

    const left = Object.entries(rowsOf(db, TIMELINE_TABLES)).map(([table, rows]) => [table, rows.length])
    expect(Object.fromEntries(left)).toEqual({
      alias: 2,
      claim: 0,
      entity: 1,
      extraction_run: 0,
      fact: 1,
      fact_claim: 0,
      identity: 0,
      identity_decision: 1,
      principal: 1
    })
  })

  test("an account's row that goes leaves a person another account knows, the names its own identity gave, and a fact about the other account's item", () => {
    const db = timelineDatabase()
    insertAccount(db, { id: "acct-chat", source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
    insert(db, "principal", { id: THEO, display_name: "Theo Brandt", created_at: CREATED })
    identity(db, "theo-tracker")
    identity(db, "theo-chat", { account_id: "acct-chat", source: "slack", link_method: "email" })
    const handle = { target_kind: "identity", kind: "handle", origin: "code" }
    insert(db, "alias", { ...handle, target_id: "identity-theo-tracker", alias: "tbrandt", alias_norm: "tbrandt" })
    insert(db, "alias", { ...handle, target_id: "identity-theo-chat", alias: "theo-b", alias_norm: "theo-b" })
    // What a model read in a message of the chat is a claim of the chat's account, about the tracker's issue.
    claim(db, "claim-said", { ...QUOTED, account_id: "acct-chat", source: "slack", object_id: "message:m1" })
    insert(db, "fact_claim", { fact_id: proposed(db, "maya-1"), claim_id: "claim-said", role: "basis" })

    expect(deleteAccount(db, "acct-chat")).toBe(true)

    expect(db.all("SELECT id FROM identity")).toEqual([{ id: "identity-theo-tracker" }])
    expect(db.all("SELECT id FROM principal")).toEqual([{ id: THEO }])
    expect(db.all("SELECT target_id, alias FROM alias ORDER BY rowid")).toEqual([
      { target_id: "identity-theo-tracker", alias: "tbrandt" },
      { target_id: "identity-theo-chat", alias: "theo-b" }
    ])
    expect(db.all("SELECT id FROM claim")).toEqual([])
    expect(db.all("SELECT subject_id, value_text FROM fact")).toEqual([{ subject_id: ISSUE, value_text: "Maya Okafor" }])
    expect(db.all("SELECT claim_id FROM fact_claim")).toEqual([])
  })

  test("every reference is followed through an index and never by a scan", () => {
    const db = timelineDatabase()
    const references = TIMELINE_TABLES.flatMap((table) =>
      db
        .all<{ from: string }>('SELECT "from" FROM pragma_foreign_key_list(?)', table)
        .map((reference) => ({ table, column: reference.from }))
    )

    const scanned = references.filter(({ table, column }) => {
      const steps = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE ${column} = ?`, "any")
      const plan = steps.map((step) => step.detail).join(" | ")
      return !plan.includes("SEARCH") || plan.includes("SCAN")
    })

    expect(references).toHaveLength(9)
    expect(scanned).toEqual([])
  })
})
