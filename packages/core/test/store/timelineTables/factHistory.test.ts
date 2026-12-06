import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { insert } from "../migrations/support"
import {
  ACCOUNT,
  believed,
  CHANGED,
  CREATED,
  insertFact,
  ISSUE,
  plainChange,
  RECORDED,
  retract,
  type Stretch,
  timelineDatabase
} from "./support"

// What two of the table's rules say when they refuse a row, word for word. Each is held at both ends, because `toThrow`
// takes a string as a part of the message, and a rule that said more would pass.
const OVERLAP = /^fact overlaps a believed stretch of the same single-valued predicate$/
const CLOSED_BY = /^fact\.closed_by must name a believed stretch of the same key that starts when this one ends$/

/** Stores a claim that code read from the tracker's own record of the issue: who owns it, and from when. */
function claim(db: Db, id: string, owner: string, from: string): void {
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
    value_key: owner,
    value_text: owner,
    effective_from: from,
    effective_basis: "recorded",
    asserted_at: from,
    tier: 1,
    method: "code",
    derivation_id: "derivation-1"
  })
}

/** Writes a version again over itself, its value under another text, with REPLACE: the statement no writer of facts may use. */
function replace(db: Db, id: number): void {
  const row = { ...db.get<Record<string, SqlValue>>("SELECT * FROM fact WHERE id = ?", id), value_text: "Someone Else" }
  const columns = Object.keys(row)
  db.run(`INSERT OR REPLACE INTO fact (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row))
}

// The table's rules judge each statement, not the transaction: a correct history is taken only as a retraction first,
// then the stretches newest first, so that each row a stretch names as its closer is there before it.
describe("a key's history, written by hand in the order the timeline's tables take", () => {
  test("a change of owner is taken as the open row retracted, then the new value, then the old one closed by it", () => {
    const db = timelineDatabase()

    plainChange(db)

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(db.all("SELECT id FROM fact")).toHaveLength(3)
  })

  test("the new value is refused while the old row is believed, and a closed row before the row that closes it", () => {
    const db = timelineDatabase()
    const theo = { episode: "theo-1", value: "theo", from: CHANGED, recordedAt: RECORDED }
    const maya = { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1", recordedAt: RECORDED }
    const first = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, recordedAt: "2026-10-01T09:31:00.000Z" })

    expect(() => insertFact(db, theo)).toThrow(OVERLAP)
    retract(db, first, RECORDED, "closed")
    expect(() => insertFact(db, maya)).toThrow(CLOSED_BY)
  })

  test("a change that arrives late is taken once the stretch it cuts is retracted: the two shorter stretches go in, newest first", () => {
    const db = timelineDatabase()
    const samStart = "2026-10-20T08:00:00.000Z"
    const recorded = "2026-10-20T08:01:00.000Z"
    insertFact(db, { episode: "sam-1", value: "sam", from: samStart, recordedAt: recorded })
    const cut = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: samStart, closedBy: "sam-1", recordedAt: recorded })
    expect(believed(db)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")

    const arrived = "2026-10-21T00:00:00.000Z"
    retract(db, cut, arrived, "rebounded")
    insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED, to: samStart, closedBy: "sam-1", recordedAt: arrived })
    insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1", recordedAt: arrived })

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T08:00) sam[10-20T08:00,open)")
  })

  test("every version of a key can be deleted, its links with it, and the earlier value written open again", () => {
    const db = timelineDatabase()
    claim(db, "claim-maya", "maya", CREATED)
    claim(db, "claim-theo", "theo", CHANGED)
    const { first, theo, maya } = plainChange(db)
    insert(db, "fact_claim", { fact_id: first, claim_id: "claim-maya", role: "basis" })
    insert(db, "fact_claim", { fact_id: maya, claim_id: "claim-maya", role: "basis" })
    insert(db, "fact_claim", { fact_id: maya, claim_id: "claim-theo", role: "closes" })
    insert(db, "fact_claim", { fact_id: theo, claim_id: "claim-theo", role: "basis" })

    // The record of the change to Theo was deleted at the source. Every version of the key goes, not only those that rest
    // on its claim: a row that stayed could still name Theo's stretch, or end at the moment it began.
    const again = db.transaction(() => {
      db.run("DELETE FROM fact WHERE subject_id = ? AND predicate = 'owner'", ISSUE)
      db.run("DELETE FROM claim WHERE id = ?", "claim-theo")
      const open = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, recordedAt: "2026-10-11T00:00:00.000Z" })
      insert(db, "fact_claim", { fact_id: open, claim_id: "claim-maya", role: "basis" })
      return open
    })

    expect(believed(db)).toBe("maya[10-01T09:30,open)")
    expect(db.all("SELECT fact_id, claim_id, role FROM fact_claim")).toEqual([{ fact_id: again, claim_id: "claim-maya", role: "basis" }])
  })

  test("a history of seven stretches, a disputed and a proposed one among them, is taken newest first and refused oldest first", () => {
    const db = timelineDatabase()
    const recordedAt = "2026-11-11T00:00:00.000Z"
    const oldest = { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1" }
    const newestFirst: Stretch[] = [
      { episode: "ines-1", value: "ines", from: "2026-11-02T08:00:00.000Z", status: "proposed", tier: 2 },
      { episode: "theo-2", value: "theo", from: "2026-10-25T08:00:00.000Z" },
      { episode: "sam-1", value: "sam", from: "2026-10-20T08:00:00.000Z", to: "2026-10-25T08:00:00.000Z", closedBy: "theo-2" },
      { episode: "none-1", value: "", from: "2026-10-14T12:00:00.000Z", to: "2026-10-20T08:00:00.000Z", closedBy: "sam-1", kind: "none" },
      { episode: "theo-1", value: "theo", from: CHANGED, to: "2026-10-14T12:00:00.000Z", closedBy: "none-1" },
      { episode: "jonas-1", value: "jonas", from: "2026-10-05T08:00:00.000Z", to: CHANGED, status: "disputed", tier: 2 },
      oldest
    ]

    for (const stretch of newestFirst) insertFact(db, { ...stretch, recordedAt })

    expect(believed(db)).toBe(
      "maya[10-01T09:30,10-10T10:05) jonas[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,10-14T12:00) [10-14T12:00,10-20T08:00) sam[10-20T08:00,10-25T08:00) theo[10-25T08:00,open) ines[11-02T08:00,open):proposed"
    )
    // Oldest first, the first row names as its closer a stretch that is not there yet.
    const other = timelineDatabase()
    expect(() => insertFact(other, { ...oldest, recordedAt })).toThrow(CLOSED_BY)
  })
})

// The rule against changes watches updates only. What refuses REPLACE is the rule on overlapping stretches, which meets
// the row itself, so it is refused only where that rule looks: nothing that writes facts may use it.
describe("a row of the timeline's facts, written over in place", () => {
  test("REPLACE on a believed asserted row of a key that holds one value is refused", () => {
    const db = timelineDatabase()
    const id = insertFact(db, { episode: "maya-1", value: "maya", from: CREATED })

    expect(() => replace(db, id)).toThrow(OVERLAP)
    expect(db.all("SELECT id, value_text FROM fact")).toEqual([{ id, value_text: "maya" }])
  })

  test("nothing stops REPLACE on a proposed row: the row is rewritten and its evidence goes", () => {
    const db = timelineDatabase()
    const from = "2026-11-02T08:00:00.000Z"
    claim(db, "claim-ines", "ines", from)
    const id = insertFact(db, { episode: "ines-1", value: "ines", from, status: "proposed", tier: 2 })
    insert(db, "fact_claim", { fact_id: id, claim_id: "claim-ines", role: "basis" })

    expect(() => replace(db, id)).not.toThrow()

    expect(db.all("SELECT id, value_text FROM fact")).toEqual([{ id, value_text: "Someone Else" }])
    expect(db.all("SELECT claim_id FROM fact_claim")).toEqual([])
  })
})
