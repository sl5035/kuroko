import { describe, expect, test } from "vitest"
import { insertClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { CHANGED, CREATED, insertFact, RECORDED, retract, timelineDatabase } from "../store/timelineTables/support"
import { OWNER, said, unsound } from "./support"

/** Stores a claim of its own for one version and links it as the claim that version began with. */
function linkBasis(db: Db, factId: number, value: string, at: string): void {
  const claim = said({ value, at })
  insertClaim(db, claim)
  db.run("INSERT INTO fact_claim (fact_id, claim_id, role) VALUES (?, ?, 'basis')", factId, claim.id)
}

// The fold and the writer give no unsound row, so their own tests see this check find one fault at most, a version with
// no basis. These tests write by hand rows that the table takes, one for each fault the check looks for.
describe("unsound", () => {
  test("names a version that rests on no basis, and one that rests on two", () => {
    const db = timelineDatabase()
    const maya = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED })

    expect(unsound(db, OWNER)).toEqual([`version ${maya} rests on 0 bases`])
    linkBasis(db, maya, "maya", CREATED)
    expect(unsound(db, OWNER)).toEqual([])
    linkBasis(db, maya, "maya", CHANGED)
    expect(unsound(db, OWNER)).toEqual([`version ${maya} rests on 2 bases`])
  })

  test("names a version closed by a stretch of another status", () => {
    const db = timelineDatabase()
    // An asserted stretch that a proposal closed: the table asks of a closer its key and its start, and not its status.
    const ines = insertFact(db, { episode: "ines-1", value: "ines", from: CHANGED, status: "proposed", tier: 2 })
    const maya = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "ines-1" })
    linkBasis(db, ines, "ines", CHANGED)
    linkBasis(db, maya, "maya", CREATED)

    expect(unsound(db, OWNER)).toEqual([`version ${maya}, asserted, is closed by proposed`])
  })

  test("names a version whose closer is believed no more", () => {
    const db = timelineDatabase()
    const theo = insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED })
    const maya = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1" })
    linkBasis(db, theo, "theo", CHANGED)
    linkBasis(db, maya, "maya", CREATED)
    expect(unsound(db, OWNER)).toEqual([])

    // The table judges a closer when the closed version is stored, and not when the closer is retracted afterwards.
    retract(db, theo, RECORDED, "gone")

    expect(unsound(db, OWNER)).toEqual([`version ${maya}, asserted, is closed by nothing believed`])
  })

  test("says when the versions disagree on whether the key holds one value", () => {
    const db = timelineDatabase()
    const theo = insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED })
    // A proposal beside the owner, stored as a version of a key that holds several values.
    const ines = insertFact(db, { episode: "ines-1", value: "ines", from: CHANGED, status: "proposed", tier: 2, single: 0 })
    linkBasis(db, theo, "theo", CHANGED)
    linkBasis(db, ines, "ines", CHANGED)

    expect(unsound(db, OWNER)).toEqual(["the versions disagree on whether the key holds one value"])
  })
})
