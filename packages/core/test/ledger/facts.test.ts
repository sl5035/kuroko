import { describe, expect, test } from "vitest"
import { ensureEntity, type SourceEntity } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { CHANGED, CREATED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT } from "./support"

// The first issue's entity was stored by hand, under another id than its names give: these tests make a second issue's.
const SECOND_ISSUE: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }

describe("ensureEntity", () => {
  test("makes the entity of an object under the id its names give, and returns it", () => {
    const db = timelineDatabase()
    // A thing of another kind beside the issue: with issues alone, a kind that is not the one given would pass.
    const project: ObjectRef = { ...ISSUE_OBJECT, objectId: "project:billing-migration" }

    const id = ensureEntity(db, { ...SECOND_ISSUE, type: "issue", label: "ENG-102" }, CHANGED)
    const projectId = ensureEntity(db, { ...project, type: "project", label: "Billing migration" }, CREATED)

    expect(id).toBe(entityIdOf(SECOND_ISSUE))
    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...SECOND_ISSUE, label: "ENG-102", createdAt: CHANGED })
    expect(projectId).toBe(entityIdOf(project))
    expect(readEntity(db, projectId)).toEqual({
      id: projectId,
      type: "project",
      ...project,
      label: "Billing migration",
      createdAt: CREATED
    })
  })

  test("gives whoever meets the object again the same id and no second row, and takes the label it is called by now", () => {
    const db = timelineDatabase()
    const entity: SourceEntity = { ...SECOND_ISSUE, type: "issue", label: "ENG-102" }
    const id = ensureEntity(db, entity, CREATED)

    expect(ensureEntity(db, { ...entity, label: "OPS-7" }, CHANGED)).toBe(id)

    expect(readEntity(db, id)).toMatchObject({ label: "OPS-7", createdAt: CREATED })
    expect(db.get("SELECT count(*) AS entities FROM entity")).toEqual({ entities: 2 })
  })
})
