import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { insert } from "../migrations/support"
import { ACCOUNT, CREATED, timelineDatabase } from "./support"

const MAYA = "principal-maya"
const THEO = "principal-theo"

type Row = Record<string, SqlValue>

/** Stores a made-up person, who is Maya Okafor and not said to be the user unless the test says otherwise. */
function person(db: Db, id: string, more: Row = {}): void {
  insert(db, "principal", { id, display_name: "Maya Okafor", created_at: CREATED, ...more })
}

/** Stores an identity of the account under a short name: Maya as the tracker knows her, unless the test says otherwise. */
function identity(db: Db, key: string, more: Row = {}): void {
  insert(db, "identity", {
    id: `identity-${key}`,
    account_id: ACCOUNT,
    source: "linear",
    external_id: `user-${key}`,
    kind: "person",
    principal_id: MAYA,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED,
    ...more
  })
}

describe("the timeline's tables of people", () => {
  test("a person is not the user unless the row says so", () => {
    const db = timelineDatabase()

    person(db, MAYA)
    person(db, THEO, { display_name: "Theo Brandt", is_self: 1 })

    expect(db.all("SELECT id, is_self FROM principal ORDER BY id")).toEqual([
      { id: MAYA, is_self: 0 },
      { id: THEO, is_self: 1 }
    ])
    expect(() => person(db, "principal-sam", { display_name: "Sam Whitlock", is_self: 2 })).toThrow(
      /^CHECK constraint failed: is_self IN \(0, 1\)$/
    )
  })

  test("a person is stored with no name until a source gives one", () => {
    const db = timelineDatabase()

    person(db, "principal-unnamed", { display_name: null })

    expect(db.all("SELECT id, display_name FROM principal")).toEqual([{ id: "principal-unnamed", display_name: null }])
  })

  test("an identity is one per account, source and source id", () => {
    const db = timelineDatabase()
    person(db, MAYA)
    const user = { external_id: "user-maya" }
    identity(db, "tracker", user)

    expect(() => identity(db, "again", user)).toThrow(
      /^UNIQUE constraint failed: identity\.account_id, identity\.source, identity\.external_id$/
    )
    expect(() => identity(db, "code", { ...user, source: "github" })).not.toThrow()
  })

  test("an identity needs an account and a person that exist", () => {
    const db = timelineDatabase()
    person(db, MAYA)

    expect(() => identity(db, "maya", { account_id: "acct-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => identity(db, "maya", { principal_id: "principal-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => identity(db, "maya")).not.toThrow()
  })

  test.each([
    ["kind", ["person", "bot", "unknown"], "team"],
    ["link_method", ["alone", "source_id", "email", "noreply", "user"], "guess"]
  ])("identity.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = timelineDatabase()
    person(db, MAYA)

    for (const value of values) expect(() => identity(db, value, { [column]: value }), value).not.toThrow()
    // The engine names the check as the table writes it: the column, then its list in order.
    const list = values.map((value) => `'${value}'`).join(", ")
    expect(() => identity(db, other, { [column]: other })).toThrow(new RegExp(`^CHECK constraint failed: ${column} IN \\(${list}\\)$`))
  })

  test("an identity is pinned or not", () => {
    const db = timelineDatabase()
    person(db, MAYA)

    identity(db, "maya")
    identity(db, "theo", { pinned: 1 })

    expect(db.all("SELECT id, pinned FROM identity ORDER BY id")).toEqual([
      { id: "identity-maya", pinned: 0 },
      { id: "identity-theo", pinned: 1 }
    ])
    expect(() => identity(db, "sam", { pinned: 2 })).toThrow(/^CHECK constraint failed: pinned IN \(0, 1\)$/)
  })

  test("a person an identity names cannot be deleted, and can once none does", () => {
    const db = timelineDatabase()
    person(db, MAYA)
    identity(db, "maya")

    expect(() => db.run("DELETE FROM principal WHERE id = ?", MAYA)).toThrow(/^FOREIGN KEY constraint failed$/)
    db.run("DELETE FROM identity WHERE id = ?", "identity-maya")
    expect(db.run("DELETE FROM principal WHERE id = ?", MAYA).changes).toBe(1)
  })

  test("the user's decisions are numbered in order, and a number is never given twice", () => {
    const db = timelineDatabase()
    const decide = (action: string): void =>
      insert(db, "identity_decision", { at: CREATED, identity_id: "identity-maya", from_principal: THEO, to_principal: MAYA, action })
    const decisions = (): unknown[] => db.all("SELECT seq, action FROM identity_decision ORDER BY seq")

    for (const action of ["merge", "split", "undo"]) decide(action)
    const numbered = decisions()
    db.run("DELETE FROM identity_decision WHERE seq = 3")
    decide("merge")

    expect(numbered).toEqual([
      { seq: 1, action: "merge" },
      { seq: 2, action: "split" },
      { seq: 3, action: "undo" }
    ])
    expect(decisions()).toEqual([
      { seq: 1, action: "merge" },
      { seq: 2, action: "split" },
      { seq: 4, action: "merge" }
    ])
    expect(() => decide("join")).toThrow(/^CHECK constraint failed: action IN \('merge', 'split', 'undo'\)$/)
  })
})
