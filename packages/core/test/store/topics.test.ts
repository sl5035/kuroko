import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { deleteObjectClaims, insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { deleteEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { foundTopic, keepQuestions, objectDecisionClaims, topicDecisionClaims, type DecisionClaim } from "../../src/store/topics"
import { said } from "../ledger/support"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** The question a team decided, and another. */
const RETRIES = "topic-retries"
const CUTOVER = "topic-cutover"
const DECIDED: FactKey = { subjectId: RETRIES, predicate: "decision" }
/** A message of the chat and a document of the tracker, each of which a model read a decision from. */
const MESSAGE: ObjectRef = { accountId: CHAT, source: "slack", objectId: "message:m1" }
const DOCUMENT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "project:billing" }

/** The database with the chat's account and both topics in it. */
function withTopics(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  foundTopic(db, { id: RETRIES, createdAt: CREATED })
  foundTopic(db, { id: CUTOVER, createdAt: CREATED })
  return db
}

/** A decision a model read from an object, stored: on the retries' topic, from the 0th character to the 10th, unless told otherwise. */
function decided(db: Db, value: string, object: ObjectRef, rest: Partial<NewClaim> = {}): NewClaim {
  const claim = { ...said({ value, at: CHANGED, tier: 2, kind: "text", key: DECIDED, object }), ...rest }
  insertClaim(db, claim)
  return claim
}

/** What a plan reads of a stored decision claim, with the question it was read with. */
function asRead(claim: NewClaim, question: DecisionClaim["question"]): DecisionClaim {
  const { id, op, valueKind, valueKey, valueText, valueCategory, effectiveFrom, tier, ordinal } = claim
  const { accountId, source, objectId, subjectId, eventSeq, derivationId, quote } = claim
  if (quote === null) throw new Error(`claim ${id} holds no quote`)
  return {
    id,
    op,
    valueKind,
    valueKey,
    valueText,
    valueCategory,
    effectiveFrom,
    tier,
    ordinal,
    accountId,
    source,
    objectId,
    subjectId,
    eventSeq,
    quoteStart: quote.start,
    quoteEnd: quote.end,
    derivationId,
    question
  }
}

/** The rows of the questions kept, by their claim. */
function questionRows(db: Db): unknown[] {
  return db.all("SELECT claim_id, question, question_norm, names FROM decision_question ORDER BY claim_id")
}

/** Sorts what a read gives in no order. */
function byId(claims: DecisionClaim[]): DecisionClaim[] {
  return claims.toSorted((one, other) => one.id.localeCompare(other.id))
}

describe("a topic a statement founds", () => {
  test("is a topic of no account, source or object, whose row holds no word", () => {
    const db = timelineDatabase()

    foundTopic(db, { id: RETRIES, createdAt: CREATED })

    expect(db.all("SELECT * FROM entity WHERE type = 'topic'")).toEqual([
      { id: RETRIES, type: "topic", account_id: null, source: null, object_id: null, label: "", created_at: CREATED }
    ])
  })

  test("that is already there keeps its row and its date, and is not written again", () => {
    const db = timelineDatabase()
    foundTopic(db, { id: RETRIES, createdAt: CREATED })
    const before = db.get<{ total: number }>("SELECT total_changes() AS total")?.total

    foundTopic(db, { id: RETRIES, createdAt: RECORDED })

    expect(db.get<{ total: number }>("SELECT total_changes() AS total")?.total).toBe(before)
    expect(db.all("SELECT id, label, created_at FROM entity WHERE type = 'topic'")).toEqual([
      { id: RETRIES, label: "", created_at: CREATED }
    ])
  })
})

describe("the questions decision claims were read with", () => {
  test("are each kept beside its claim as given, with its folded form and whether it names the claim's topic", () => {
    const db = withTopics()
    const named = decided(db, "3", MESSAGE)
    const apart = decided(db, "5", DOCUMENT, { subjectId: CUTOVER })

    keepQuestions(db, [
      { claimId: named.id, question: "What is the webhook retry cap?", names: true },
      { claimId: apart.id, question: "Cutover: who signs  it off?", names: false }
    ])

    expect(questionRows(db)).toEqual(
      [
        { claim_id: named.id, question: "What is the webhook retry cap?", question_norm: "what is the webhook retry cap", names: 1 },
        { claim_id: apart.id, question: "Cutover: who signs  it off?", question_norm: "cutover who signs it off", names: 0 }
      ].toSorted((one, other) => one.claim_id.localeCompare(other.claim_id))
    )
  })

  test("are refused for a claim that is not stored", () => {
    const db = withTopics()

    expect(() => keepQuestions(db, [{ claimId: "claim-nowhere", question: "What is the webhook retry cap?", names: true }])).toThrow(
      /^FOREIGN KEY constraint failed$/
    )
    expect(questionRows(db)).toEqual([])
  })

  test("go with their claim when the claims of its object are deleted, and another object's stays", () => {
    const db = withTopics()
    const gone = decided(db, "3", MESSAGE)
    const stays = decided(db, "5", DOCUMENT)
    keepQuestions(db, [
      { claimId: gone.id, question: "What is the webhook retry cap?", names: true },
      { claimId: stays.id, question: "What do we cap retries at?", names: true }
    ])

    deleteObjectClaims(db, MESSAGE)

    expect(questionRows(db)).toEqual([
      { claim_id: stays.id, question: "What do we cap retries at?", question_norm: "what do we cap retries at", names: 1 }
    ])
  })

  test("go with their claim when the topic it is about is deleted", () => {
    const db = withTopics()
    const retries = decided(db, "3", MESSAGE)
    const cutover = decided(db, "friday", MESSAGE, { subjectId: CUTOVER })
    keepQuestions(db, [
      { claimId: retries.id, question: "What is the webhook retry cap?", names: true },
      { claimId: cutover.id, question: "When is the cutover?", names: true }
    ])

    deleteEntity(db, RETRIES)

    expect(db.all("SELECT id FROM claim")).toEqual([{ id: cutover.id }])
    expect(questionRows(db)).toEqual([
      { claim_id: cutover.id, question: "When is the cutover?", question_norm: "when is the cutover", names: 1 }
    ])
  })
})

describe("the decision claims about a topic", () => {
  test("are every decision claim about it of an account in use, each with its question or none, and no claim of another predicate", () => {
    const db = withTopics()
    const asked = decided(db, "3", MESSAGE)
    const unasked = decided(db, "5", DOCUMENT, { eventSeq: 4, quote: { speechAct: "decides", start: 12, end: 40 }, tier: 3 })
    const owner = decided(db, "ines", DOCUMENT, { predicate: "owner", ordinal: 1 })
    const otherTopic = decided(db, "friday", DOCUMENT, { subjectId: CUTOVER, ordinal: 2 })
    keepQuestions(db, [
      { claimId: asked.id, question: "What is the webhook retry cap?", names: false },
      { claimId: owner.id, question: "Who owns the retries?", names: true },
      { claimId: otherTopic.id, question: "When is the cutover?", names: true }
    ])

    expect(byId(topicDecisionClaims(db, RETRIES))).toEqual(
      byId([asRead(asked, { question: "What is the webhook retry cap?", names: false }), asRead(unasked, null)])
    )
    expect(topicDecisionClaims(db, CUTOVER)).toEqual([asRead(otherTopic, { question: "When is the cutover?", names: true })])
    expect(topicDecisionClaims(db, ISSUE)).toEqual([])
  })

  test("leave out a claim of an account on its way out, and give it again once the account is in use", () => {
    const db = withTopics()
    const chat = decided(db, "3", MESSAGE)
    const tracker = decided(db, "5", DOCUMENT)

    setAccountStatus(db, CHAT, "disconnected")

    expect(topicDecisionClaims(db, RETRIES)).toEqual([asRead(tracker, null)])
    setAccountStatus(db, CHAT, "paused")
    expect(byId(topicDecisionClaims(db, RETRIES))).toEqual(byId([asRead(chat, null), asRead(tracker, null)]))
  })
})

describe("the decision claims read from an object", () => {
  test("are every decision claim of every reading of it, about any topic, and no claim of another predicate or object", () => {
    const db = withTopics()
    const first = decided(db, "3", MESSAGE)
    const again = decided(db, "4", MESSAGE, { derivationId: "derivation-2" })
    const cutover = decided(db, "friday", MESSAGE, { subjectId: CUTOVER, derivationId: "derivation-3" })
    decided(db, "ines", MESSAGE, { predicate: "owner", ordinal: 1 })
    decided(db, "5", DOCUMENT)
    keepQuestions(db, [{ claimId: cutover.id, question: "When is the cutover?", names: true }])

    expect(byId(objectDecisionClaims(db, MESSAGE))).toEqual(
      byId([asRead(first, null), asRead(again, null), asRead(cutover, { question: "When is the cutover?", names: true })])
    )
    expect(objectDecisionClaims(db, { ...MESSAGE, objectId: "message:m2" })).toEqual([])
  })

  test("are none while the object's account is on its way out", () => {
    const db = withTopics()
    decided(db, "3", MESSAGE)

    setAccountStatus(db, CHAT, "disconnected")

    expect(objectDecisionClaims(db, MESSAGE)).toEqual([])
  })
})

describe("the reads of a topic's decision claims", () => {
  // Whether an account is on its way out is asked of the list of accounts, which is short and read whole.
  const butAccounts = (steps: string): string => steps.replaceAll("SCAN source_account", "")

  test("find the claims through the index of their key, and each question by its claim", () => {
    const steps = planOf(withTopics(), (noting) => topicDecisionClaims(noting, RETRIES))

    expect(steps).toContain("SEARCH c USING INDEX claim_key (subject_id=? AND predicate=?)")
    expect(steps).toContain("SEARCH q USING PRIMARY KEY (claim_id=?)")
    expect(butAccounts(steps)).not.toContain("SCAN")
  })

  test("find an object's claims through the index of their object, and each question by its claim", () => {
    const steps = planOf(withTopics(), (noting) => objectDecisionClaims(noting, MESSAGE))

    expect(steps).toContain("SEARCH c USING INDEX claim_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH q USING PRIMARY KEY (claim_id=?)")
    expect(butAccounts(steps)).not.toContain("SCAN")
  })
})
