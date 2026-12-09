import { describe, expect, test } from "vitest"
import type { Db } from "../../src/store/database"
import { readEntity, upsertEntity, type Entity } from "../../src/store/entities"
import { ACCOUNT, CHANGED, CREATED, ISSUE, timelineDatabase } from "./timelineTables/support"

const PULL_REQUEST: Entity = {
  id: "entity-pr-214",
  type: "pull_request",
  accountId: ACCOUNT,
  source: "linear",
  objectId: "pull_request:t/l#214",
  label: "#214",
  createdAt: CREATED
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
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
