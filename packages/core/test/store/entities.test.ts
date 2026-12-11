import { describe, expect, test } from "vitest"
import { recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { deleteBareTopic, readEntity, upsertEntity, type Entity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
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

    expect(readEntity(db, "topic-1")).toEqual(retries)
    expect(readEntity(db, "topic-2")).toEqual(cutover)
  })

  test("is the only one of its object: a second id for the same object is refused", () => {
    const db = timelineDatabase()
    upsertEntity(db, PULL_REQUEST)

    expect(() => upsertEntity(db, { ...PULL_REQUEST, id: "entity-pr-214-again" })).toThrow(
      /^UNIQUE constraint failed: entity\.account_id, entity\.source, entity\.object_id$/
    )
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
