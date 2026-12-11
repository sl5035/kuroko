import { describe, expect, test } from "vitest"
import { recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { deleteObjectClaims, insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { deleteBareTopic, readEntity, upsertEntity, type Entity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { keepQuestions } from "../../src/store/topics"
import { said } from "../ledger/support"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

const PULL_REQUEST: Entity = {
  id: "entity-pr-214",
  type: "pull_request",
  accountId: ACCOUNT,
  source: "linear",
  objectId: "pull_request:t/l#214",
  label: "#214",
  createdAt: CREATED
}

/** A question that came up: a subject of no account. */
const TOPIC: Entity = { id: "topic-1", type: "topic", accountId: null, source: null, objectId: null, label: "Retries", createdAt: CREATED }

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** The message of a channel a topic was decided in: an object of its own, which a model reads claims from. */
function messageOf(topicId: string): ObjectRef {
  return { accountId: ACCOUNT, source: "slack", objectId: `message:${topicId}` }
}

/** Stores a topic, and what its message decided about it unless told otherwise; returns the key of what was decided. */
function topic(db: Db, id: string, decided = true): FactKey {
  upsertEntity(db, { ...TOPIC, id })
  const key = { subjectId: id, predicate: "decision" }
  if (decided) insertClaim(db, said({ value: "5", at: CHANGED, tier: 2, kind: "text", key, object: messageOf(id) }))
  return key
}

/** A decision a model read about a topic from a message, stored, and the question it was read with kept unless there is none. */
function decidedWith(
  db: Db,
  question: string | null,
  claim: { topicId: string; at: string; message: string; accountId?: string; id?: string }
): NewClaim {
  const object = { ...messageOf(claim.message), accountId: claim.accountId ?? ACCOUNT }
  const key = { subjectId: claim.topicId, predicate: "decision" }
  const read = said({ value: claim.message, at: claim.at, tier: 2, kind: "text", key, object })
  const stored = { ...read, id: claim.id ?? read.id }
  insertClaim(db, stored)
  if (question !== null) keepQuestions(db, [{ claimId: stored.id, question, names: true }])
  return stored
}

/** The ids of the entities, in their order. */
function entityIds(db: Db): string[] {
  return db.all<{ id: string }>("SELECT id FROM entity ORDER BY id").map((row) => row.id)
}

describe("an entity", () => {
  test("is stored as given, and read back by its id", () => {
    const db = timelineDatabase()

    upsertEntity(db, PULL_REQUEST)

    expect(readEntity(db, "entity-pr-214")).toEqual(PULL_REQUEST)
    expect(readEntity(db, ISSUE)).toEqual({
      id: ISSUE,
      type: "issue",
      accountId: ACCOUNT,
      source: "linear",
      objectId: "issue:ENG-101",
      label: "ENG-101",
      createdAt: CREATED
    })
  })

  test("is not there under an id nothing was stored with", () => {
    expect(readEntity(timelineDatabase(), "entity-nowhere")).toBeUndefined()
  })

  test.each<[string, Partial<Entity>]>([
    ["both", { type: "issue", label: "#214 Add the write path" }],
    ["the type alone", { type: "issue" }],
    ["the label alone", { label: "#214 Add the write path" }]
  ])(
    "that is already there keeps its row and its date, and takes the type and the label it is given where either differs: %s",
    (_which, given) => {
      const db = timelineDatabase()
      upsertEntity(db, PULL_REQUEST)

      upsertEntity(db, { ...PULL_REQUEST, ...given, createdAt: CHANGED })

      expect(readEntity(db, "entity-pr-214")).toEqual({ ...PULL_REQUEST, ...given })
      expect(db.get("SELECT count(*) AS entities FROM entity")).toEqual({ entities: 2 })
    }
  )

  test("is not written again when its type and its label are what they were", () => {
    const db = timelineDatabase()
    upsertEntity(db, PULL_REQUEST)
    const before = changes(db)

    upsertEntity(db, { ...PULL_REQUEST, createdAt: CHANGED })

    expect(changes(db) - before).toBe(0)
  })

  test("of the kind topic names no account, source or object, and two of them stand side by side", () => {
    const db = timelineDatabase()
    const retries: Entity = {
      id: "topic-1",
      type: "topic",
      accountId: null,
      source: null,
      objectId: null,
      label: "Retries",
      createdAt: CREATED
    }
    const cutover: Entity = { ...retries, id: "topic-2", label: "Cutover" }

    upsertEntity(db, retries)
    upsertEntity(db, cutover)

    // A topic's label is made of the questions its claims were read with, and nothing speaks of either yet.
    expect(readEntity(db, "topic-1")).toEqual({ ...retries, label: "" })
    expect(readEntity(db, "topic-2")).toEqual({ ...cutover, label: "" })
  })

  test("is the only one of its object: a second id for the same object is refused", () => {
    const db = timelineDatabase()
    upsertEntity(db, PULL_REQUEST)

    expect(() => upsertEntity(db, { ...PULL_REQUEST, id: "entity-pr-214-again" })).toThrow(
      /^UNIQUE constraint failed: entity\.account_id, entity\.source, entity\.object_id$/
    )
  })
})

describe("the label of a topic", () => {
  // The row's own label is the one a test once wrote there by hand: it is never read.
  test("is the question of its earliest decision claim that kept one, by the time each holds from", () => {
    const db = timelineDatabase()
    upsertEntity(db, TOPIC)
    decidedWith(db, null, { topicId: TOPIC.id, at: CREATED, message: "m0" })
    decidedWith(db, "What do we cap retries at?", { topicId: TOPIC.id, at: RECORDED, message: "m2" })
    decidedWith(db, "What is the retry cap?", { topicId: TOPIC.id, at: CHANGED, message: "m1" })
    // A question kept beside a claim of another key is not the topic's.
    const owner = said({ value: "ines", at: CREATED, tier: 2, key: { subjectId: TOPIC.id, predicate: "owner" }, object: messageOf("m3") })
    insertClaim(db, owner)
    keepQuestions(db, [{ claimId: owner.id, question: "Who owns the retries?", names: true }])

    expect(readEntity(db, TOPIC.id)).toEqual({ ...TOPIC, label: "What is the retry cap?" })
  })

  test("is, of two claims that hold from one instant, the question of the one with the smaller id", () => {
    const db = timelineDatabase()
    upsertEntity(db, TOPIC)
    // Stored first, and of the message that comes first: neither is what orders them.
    decidedWith(db, "What do we cap retries at?", { topicId: TOPIC.id, at: CHANGED, message: "m1", id: "claim-b" })
    decidedWith(db, "What is the retry cap?", { topicId: TOPIC.id, at: CHANGED, message: "m2", id: "claim-a" })

    expect(readEntity(db, TOPIC.id)?.label).toBe("What is the retry cap?")
  })

  test("is empty while nothing speaks of the topic, and while no claim that does kept a question", () => {
    const db = timelineDatabase()
    upsertEntity(db, TOPIC)
    upsertEntity(db, { ...TOPIC, id: "topic-asked-nothing" })
    decidedWith(db, null, { topicId: "topic-asked-nothing", at: CHANGED, message: "m1" })

    expect(readEntity(db, TOPIC.id)).toEqual({ ...TOPIC, label: "" })
    expect(readEntity(db, "topic-asked-nothing")?.label).toBe("")
  })

  test("is the next claim's question while the earliest's account is on its way out, and empty where that was the only question", () => {
    const db = timelineDatabase()
    insertAccount(db, { id: "acct-chat", source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
    upsertEntity(db, TOPIC)
    upsertEntity(db, { ...TOPIC, id: "topic-cutover" })
    decidedWith(db, "What is the retry cap?", { topicId: TOPIC.id, at: CREATED, message: "m1", accountId: "acct-chat" })
    decidedWith(db, "What do we cap retries at?", { topicId: TOPIC.id, at: CHANGED, message: "m2" })
    decidedWith(db, "When is the cutover?", { topicId: "topic-cutover", at: CREATED, message: "m3", accountId: "acct-chat" })
    decidedWith(db, null, { topicId: "topic-cutover", at: CHANGED, message: "m4" })
    const labels = (): (string | undefined)[] => [TOPIC.id, "topic-cutover"].map((id) => readEntity(db, id)?.label)
    const before = labels()

    setAccountStatus(db, "acct-chat", "disconnected")

    expect(before).toEqual(["What is the retry cap?", "When is the cutover?"])
    // The tracker still speaks of both, so both are read.
    expect(labels()).toEqual(["What do we cap retries at?", ""])
    setAccountStatus(db, "acct-chat", "connected")
    expect(labels()).toEqual(before)
  })

  test("is the next claim's question once the earliest's claim is deleted", () => {
    const db = timelineDatabase()
    upsertEntity(db, TOPIC)
    decidedWith(db, "What is the retry cap?", { topicId: TOPIC.id, at: CREATED, message: "m1" })
    decidedWith(db, "What do we cap retries at?", { topicId: TOPIC.id, at: CHANGED, message: "m2" })

    deleteObjectClaims(db, messageOf("m1"))

    expect(readEntity(db, TOPIC.id)?.label).toBe("What do we cap retries at?")
  })

  test("is no other thing's: an issue keeps its own label whatever question a decision about it kept", () => {
    const db = timelineDatabase()

    decidedWith(db, "What is the retry cap?", { topicId: ISSUE, at: CREATED, message: "m1" })

    expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
  })
})

describe("deleteBareTopic", () => {
  test("deletes a topic that no claim speaks of and no version names, and says it did", () => {
    const db = timelineDatabase()
    topic(db, "topic-bare", false)

    expect(deleteBareTopic(db, "topic-bare")).toBe(true)

    expect(readEntity(db, "topic-bare")).toBeUndefined()
    expect(deleteBareTopic(db, "topic-bare")).toBe(false)
  })

  test("keeps a topic a claim speaks of, a topic only a retracted version names, and an entity of another kind with neither", () => {
    const db = timelineDatabase()
    topic(db, "topic-spoken")
    // What the message decided was folded, then the message was read again and said nothing: a version believed no more is left.
    const history = topic(db, "topic-history")
    recomputeKey(db, history, CHANGED)
    replaceObjectClaims(db, messageOf("topic-history"), [], RECORDED)
    expect(db.all("SELECT subject_id AS subjectId, retract_reason AS why FROM fact")).toEqual([{ subjectId: "topic-history", why: "gone" }])
    expect(db.all("SELECT subject_id AS subjectId FROM claim")).toEqual([{ subjectId: "topic-spoken" }])
    const before = changes(db)

    // The issue has neither a claim nor a version.
    expect([ISSUE, "topic-spoken", "topic-history"].map((id) => deleteBareTopic(db, id))).toEqual([false, false, false])

    expect(changes(db)).toBe(before)
    expect(entityIds(db)).toEqual([ISSUE, "topic-history", "topic-spoken"])
  })

  test("finds the topic by its id, and whatever speaks of it or names it through the index of the keys: no table is read whole", () => {
    const db = timelineDatabase()
    topic(db, "topic-bare", false)

    const steps = planOf(db, (noting) => deleteBareTopic(noting, "topic-bare"))

    expect(steps).toMatch(/^SEARCH entity USING INDEX sqlite_autoindex_entity_1 \(id=\?\)/)
    expect(steps).toContain("SEARCH claim USING COVERING INDEX claim_key (subject_id=?)")
    expect(steps).toContain("SEARCH fact USING COVERING INDEX fact_key (subject_id=?)")
    expect(steps).not.toContain("SCAN")
    expect(steps).not.toContain("TEMP B-TREE")
  })
})
