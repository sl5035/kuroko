import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { factEvidence, factsAsOf, subjectFacts, type Fact } from "../../src/store/facts"
import { keepQuestions } from "../../src/store/topics"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { insert } from "./migrations/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** A question the chat and the tracker both spoke of: a subject of no account. */
const TOPIC = "topic-retries"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A moment after everything the tests say happened, on either clock. */
const TODAY = "2026-12-06T00:00:00.000Z"
// What each read gives of the issue's owner and of the topic's decision while every account is in use.
const OWNER_READS = [["owner:ines", "owner:maya"], ["owner:maya"], ["owner:maya"]]
const DECISION_READS = [["decision:3", "decision:5"], ["decision:3"], ["decision:3"]]

/** A message of the chat: an object of its own, which a model reads claims from. */
function message(id: string): ObjectRef {
  return { accountId: CHAT, source: "slack", objectId: `message:${id}` }
}

/** A comment on the tracker: an object of the tracker's account that is not the issue. */
function comment(id: string): ObjectRef {
  return { ...ISSUE_OBJECT, objectId: `comment:${id}` }
}

/** What written text decided about a topic. */
function decided(value: string, at: string, object: ObjectRef, key = DECISION): Said {
  return { value, at, tier: 2, kind: "text", key, object }
}

/** Stores a topic, which is of no account, with a label in its row that nothing reads: a topic's is made of its claims' questions. */
function topic(db: Db, id: string, label: string): void {
  insert(db, "entity", { id, type: "topic", label, created_at: CREATED })
}

/** Stores what written text decided about a topic, and the question it was read with. */
function decide(db: Db, question: string, claim: Said): void {
  const stored = said(claim)
  insertClaim(db, stored)
  keepQuestions(db, [{ claimId: stored.id, question, names: true }])
}

/**
 * The tracker's issue with an owner and a state of its own, a chat whose one message proposes another owner, and a topic
 * that a message of the chat and a comment of the tracker each decided.
 */
function twoAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  topic(db, TOPIC, "What is the cap?")
  insertClaim(db, said({ value: "maya", at: CREATED }))
  insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, object: message("1") }))
  insertClaim(db, said({ value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
  decide(db, "What is the cap?", decided("5", CREATED, message("2")))
  decide(db, "What is the cap?", decided("3", CHANGED, comment("c-1")))
  for (const key of [OWNER, STATUS, DECISION]) recomputeKey(db, key, RECORDED)
  return db
}

/** The facts a read gave, each as its predicate and its value, in the order it gave them. */
function shown(facts: readonly Fact[]): string[] {
  return facts.map((fact) => `${fact.predicate}:${fact.valueKey}`)
}

/** What each read gives of one key: the subject's every stretch of that key, what held today, and the same as it was believed today. */
function everyRead(db: Db, key: FactKey): string[][] {
  return [
    shown(subjectFacts(db, key.subjectId).filter((fact) => fact.predicate === key.predicate)),
    shown(factsAsOf(db, key, { at: TODAY })),
    shown(factsAsOf(db, key, { at: TODAY, believedAt: TODAY }))
  ]
}

/** What the three reads give of a key when each gives the same: nothing, when no value is named. */
function threeTimes(...values: string[]): string[][] {
  return [values, values, values]
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

describe("the reads of the timeline, while an account is on its way out", () => {
  test("with every account in use, each read gives what is believed", () => {
    const db = twoAccounts()

    expect(everyRead(db, OWNER)).toEqual(OWNER_READS)
    expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
    expect(everyRead(db, DECISION)).toEqual(DECISION_READS)
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toMatchObject([{ role: "basis", ...ISSUE_OBJECT }])
    expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
  })

  test("nothing is read of a subject whose account is on its way out, by any read, on either clock, nor its entity", () => {
    const db = twoAccounts()

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(everyRead(db, OWNER)).toEqual(threeTimes())
    expect(everyRead(db, STATUS)).toEqual(threeTimes())
    expect(subjectFacts(db, ISSUE)).toEqual([])
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toEqual([])
    expect(readEntity(db, ISSUE)).toBeUndefined()
  })

  test("the read of a subject's every stretch leaves out what the others do: a subject of such an account, and a key such an account spoke of", () => {
    const db = twoAccounts()
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["owner:ines", "owner:maya", "status:state-2"])
    expect(shown(subjectFacts(db, TOPIC))).toEqual(["decision:3", "decision:5"])

    // The chat spoke of the issue's owner and of the topic's decision, and not of the issue's state.
    setAccountStatus(db, CHAT, "disconnected")
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["status:state-2"])
    expect(shown(subjectFacts(db, TOPIC))).toEqual([])

    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(subjectFacts(db, ISSUE)).toEqual([])
  })

  test("nothing is read of such a subject where another account alone spoke of the key either", () => {
    const db = twoAccounts()
    const dueDate: FactKey = { subjectId: ISSUE, predicate: "due_date" }
    // Only a message of the chat gives the issue a date. It is held as a tracker's word, so that every read gives it.
    insertClaim(db, said({ value: "2026-11-14", at: CREATED, kind: "date", key: dueDate, object: message("4") }))
    recomputeKey(db, dueDate, RECORDED)
    const before = everyRead(db, dueDate)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toEqual(threeTimes("due_date:2026-11-14"))
    expect(everyRead(db, dueDate)).toEqual(threeTimes())
    expect(factEvidence(db, episodeIdOf(dueDate, "2026-11-14", CREATED))).toEqual([])
  })

  test.each(["paused", "error"] as const)(
    "an account that is %s is read as one in use: only a removal that was asked for stops the reads",
    (status) => {
      const db = twoAccounts()

      setAccountStatus(db, ACCOUNT, status)
      setAccountStatus(db, CHAT, status)

      expect(everyRead(db, OWNER)).toEqual(OWNER_READS)
      expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
      expect(everyRead(db, DECISION)).toEqual(DECISION_READS)
      expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toMatchObject([{ role: "basis", ...ISSUE_OBJECT }])
      expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
    }
  )

  test("a key that an account on its way out has spoken of answers nothing, also where the value read was another account's", () => {
    const db = twoAccounts()

    setAccountStatus(db, CHAT, "disconnected")

    // Maya is the tracker's word, and the chat's message only proposed another owner: the whole key waits to be folded again.
    expect(everyRead(db, OWNER)).toEqual(threeTimes())
    expect(everyRead(db, DECISION)).toEqual(threeTimes())
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toEqual([])
    expect(factEvidence(db, episodeIdOf(DECISION, "3", CHANGED))).toEqual([])
  })

  test("a key that it has not spoken of is read as before, of the same subject too, and so are the subject's entity and a topic", () => {
    const db = twoAccounts()

    setAccountStatus(db, CHAT, "disconnected")

    expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["status:state-2"])
    expect(factEvidence(db, episodeIdOf(STATUS, "state-2", CREATED))).toMatchObject([{ role: "basis", ...ISSUE_OBJECT }])
    expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
    // The tracker's comment speaks of the topic too.
    expect(readEntity(db, TOPIC)?.label).toBe("What is the cap?")
  })

  test("a topic, which has no account, is read while the tracker's account is on its way out, but for the key that account spoke of", () => {
    const db = twoAccounts()
    const topicOwner: FactKey = { subjectId: TOPIC, predicate: "owner" }
    // Only a message of the chat says who has the topic: a proposal, which no read as of a moment gives.
    insertClaim(db, said({ value: "sam", at: CREATED, tier: 2, key: topicOwner, object: message("3") }))
    recomputeKey(db, topicOwner, RECORDED)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(readEntity(db, TOPIC)?.label).toBe("What is the cap?")
    expect(shown(subjectFacts(db, TOPIC))).toEqual(["owner:sam"])
    expect(everyRead(db, DECISION)).toEqual(threeTimes())
  })

  test("a topic that accounts on their way out alone speak of is read no more, nor folded, and one that nothing speaks of yet is read", () => {
    const db = twoAccounts()
    const lone: FactKey = { subjectId: "topic-lone", predicate: "decision" }
    const labels = (): (string | undefined)[] => ["topic-lone", "topic-bare", TOPIC].map((id) => readEntity(db, id)?.label)
    topic(db, "topic-lone", "Who reviews the wombat?")
    topic(db, "topic-bare", "What nobody spoke of")
    decide(db, "Who reviews the wombat?", decided("sam", CREATED, message("5"), lone))
    recomputeKey(db, lone, RECORDED)
    const before = labels()

    setAccountStatus(db, CHAT, "disconnected")

    // Nothing speaks of the second, whose row's label is no question any claim was read with.
    expect(before).toEqual(["Who reviews the wombat?", "", "What is the cap?"])
    // The chat alone spoke of the first. The tracker's comment speaks of the last, whose one key answers nothing all the same.
    expect(labels()).toEqual([undefined, "", "What is the cap?"])
    expect(everyRead(db, lone)).toEqual(threeTimes())
    const written = changes(db)
    expect(recomputeKey(db, lone, "2026-10-20T08:01:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 0 })
    expect(changes(db) - written).toBe(0)
    // An account that is paused is in use: once a comment of it speaks of the topic too, the topic is read again.
    setAccountStatus(db, ACCOUNT, "paused")
    decide(db, "Who reviews the wombat?", decided("theo", CHANGED, comment("c-2"), lone))
    expect(readEntity(db, "topic-lone")?.label).toBe("Who reviews the wombat?")
  })

  test("another account's subject of the same source is read as before", () => {
    const db = twoAccounts()
    insertAccount(db, {
      id: "acct-side",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // The second workspace has an issue of the same key, and so of the same object id.
    const namesake: ObjectRef = { ...ISSUE_OBJECT, accountId: "acct-side" }
    const owner: FactKey = { subjectId: ensureEntity(db, { ...namesake, type: "issue", label: "ENG-101" }, CREATED), predicate: "owner" }
    insertClaim(db, said({ value: "sam", at: CREATED, key: owner, object: namesake }))
    recomputeKey(db, owner, RECORDED)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(everyRead(db, owner)).toEqual(threeTimes("owner:sam"))
    expect(readEntity(db, owner.subjectId)?.label).toBe("ENG-101")
  })

  test("with two accounts on their way out at once, nothing is read of either: not its issue, a key of that issue that an account in use alone spoke of, or a topic it alone decided", () => {
    const db = twoAccounts()
    const side = "acct-side"
    insertAccount(db, { id: side, source: "linear", label: "A second workspace", config: {}, status: "connected", createdAt: CREATED })
    const sideIssue: ObjectRef = { accountId: side, source: "linear", objectId: "issue:OPS-1" }
    const sideIssueId = ensureEntity(db, { ...sideIssue, type: "issue", label: "OPS-1" }, CREATED)
    const workDate: FactKey = { subjectId: ISSUE, predicate: "due_date" }
    const sideDate: FactKey = { subjectId: sideIssueId, predicate: "due_date" }
    const workTopic: FactKey = { subjectId: "topic-work", predicate: "decision" }
    const sideTopic: FactKey = { subjectId: "topic-side", predicate: "decision" }
    topic(db, workTopic.subjectId, "Who reviews?")
    topic(db, sideTopic.subjectId, "Who deploys?")
    // What one workspace's mark alone stops the reads of, each by another part of the condition: a date that only the chat,
    // which stays, gives its issue, as a tracker's word so that every read gives it, and a topic that it alone decided.
    insertClaim(db, said({ value: "2026-11-14", at: CREATED, kind: "date", key: workDate, object: message("6") }))
    insertClaim(db, said({ value: "2026-11-21", at: CREATED, kind: "date", key: sideDate, object: message("7") }))
    decide(db, "Who reviews?", decided("theo", CREATED, comment("c-3"), workTopic))
    decide(db, "Who deploys?", decided("wren", CREATED, { ...sideIssue, objectId: "comment:c-4" }, sideTopic))
    const spoken: [key: FactKey, value: string][] = [
      [workDate, "2026-11-14"],
      [sideDate, "2026-11-21"],
      [workTopic, "theo"],
      [sideTopic, "wren"]
    ]
    for (const [key] of spoken) recomputeKey(db, key, RECORDED)
    const read = () =>
      spoken.map(([key, value]) => ({
        entity: readEntity(db, key.subjectId)?.label,
        facts: everyRead(db, key),
        evidence: factEvidence(db, episodeIdOf(key, value, CREATED)).length
      }))
    const before = read()

    setAccountStatus(db, ACCOUNT, "disconnected")
    setAccountStatus(db, side, "disconnected")

    expect(before).toEqual([
      { entity: "ENG-101", facts: threeTimes("due_date:2026-11-14"), evidence: 1 },
      { entity: "OPS-1", facts: threeTimes("due_date:2026-11-21"), evidence: 1 },
      { entity: "Who reviews?", facts: threeTimes("decision:theo"), evidence: 1 },
      { entity: "Who deploys?", facts: threeTimes("decision:wren"), evidence: 1 }
    ])
    expect(read()).toEqual(spoken.map(() => ({ entity: undefined, facts: threeTimes(), evidence: 0 })))
  })

  test("the fold writes no version for a subject whose account is on its way out, and folds a topic's key as before", () => {
    const db = twoAccounts()
    const later = "2026-10-20T08:00:00.000Z"
    setAccountStatus(db, ACCOUNT, "disconnected")
    // One new claim about the issue's owner and one about the topic's decision, neither folded yet.
    insertClaim(db, said({ value: "sam", at: later, ordinal: 1 }))
    insertClaim(db, said(decided("7", later, message("9"))))
    const written = changes(db)

    expect(recomputeKey(db, OWNER, "2026-10-20T08:01:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 0 })
    expect(changes(db) - written).toBe(0)

    // The chat is in use and speaks of the topic: its decision of three ends where the new one starts.
    expect(recomputeKey(db, DECISION, "2026-10-20T08:01:00.000Z")).toEqual({ retracted: 1, inserted: 2, kept: 1 })
  })
})
