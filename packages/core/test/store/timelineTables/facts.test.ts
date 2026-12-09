import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { insert } from "../migrations/support"
import { believed, CHANGED, CREATED, insertFact, ISSUE, plainChange, RECORDED, retract, timelineDatabase, type Stretch } from "./support"

// What the table's three rules say when they refuse a row, word for word. Each is held at both ends, because `toThrow`
// takes a string as a part of the message, and a rule that said more would pass.
const APPEND_ONLY = /^fact is append-only: an update may only retract a believed row, once$/
const OVERLAP = /^fact overlaps a believed stretch of the same single-valued predicate$/
const CLOSED_BY = /^fact\.closed_by must name a believed stretch of the same key that starts when this one ends$/
// Sam as a second current owner of the issue, from ten days after Theo.
const SAM = { episode: "sam-1", value: "sam", from: "2026-10-20T00:00:00.000Z" }
// An open stretch that names a closer. It is proposed, so that the rule on overlapping stretches has no say on it.
const OPEN_WITH_A_CLOSER = {
  episode: "ines-1",
  value: "ines",
  from: "2026-11-02T08:00:00.000Z",
  closedBy: "theo-1",
  status: "proposed",
  tier: 2
}

type Row = Record<string, SqlValue>

/**
 * Stores a fact column by column, for a row that `insertFact` cannot write: an open, proposed owner of the issue unless
 * the test says otherwise.
 */
function row(db: Db, episode: string, more: Row = {}): void {
  insert(db, "fact", {
    episode_id: episode,
    subject_id: ISSUE,
    predicate: "owner",
    single: 1,
    value_kind: "identity",
    value_key: "maya",
    value_text: "maya",
    valid_from: CREATED,
    status: "proposed",
    tier: 2,
    recorded_at: CREATED,
    ...more
  })
}

/** Who owns the issue at a moment, as it is believed now: the read on the valid clock. */
function ownerAt(db: Db, moment: string): string[] {
  return db
    .all<{ owner: string }>(
      `SELECT value_key AS owner FROM fact
       WHERE subject_id = ?1 AND predicate = 'owner' AND retracted_at IS NULL AND status = 'asserted'
         AND valid_from <= ?2 AND (valid_to IS NULL OR ?2 < valid_to)`,
      ISSUE,
      moment
    )
    .map((fact) => fact.owner)
}

/** Who was believed at one moment to own the issue at another: the read on the record clock. */
function ownerBelievedAt(db: Db, believedAt: string, moment: string): string[] {
  return db
    .all<{ owner: string }>(
      `SELECT value_key AS owner FROM fact
       WHERE subject_id = ?1 AND predicate = 'owner' AND status = 'asserted'
         AND recorded_at <= ?2 AND (retracted_at IS NULL OR ?2 < retracted_at)
         AND valid_from <= ?3 AND (valid_to IS NULL OR ?3 < valid_to)`,
      ISSUE,
      believedAt,
      moment
    )
    .map((fact) => fact.owner)
}

describe("the timeline's facts, read as of a moment", () => {
  test("as of a moment the stretch that holds it answers, and before the first none does", () => {
    const db = timelineDatabase()
    plainChange(db)

    expect(ownerAt(db, "2026-10-05T00:00:00.000Z")).toEqual(["maya"])
    expect(ownerAt(db, "2026-09-30T00:00:00.000Z")).toEqual([])
  })

  test("at the instant of a change the new value answers, and one millisecond before it the old", () => {
    const db = timelineDatabase()
    plainChange(db)

    expect(ownerAt(db, "2026-10-10T10:05:00.000Z")).toEqual(["theo"])
    expect(ownerAt(db, "2026-10-10T10:04:59.999Z")).toEqual(["maya"])
  })

  test("on the record clock, what was believed before the change was recorded and from then on", () => {
    const db = timelineDatabase()
    plainChange(db)
    const about = "2026-10-12T00:00:00.000Z"

    expect(ownerBelievedAt(db, "2026-10-05T00:00:00.000Z", about)).toEqual(["maya"])
    expect(ownerBelievedAt(db, "2026-12-06T00:00:00.000Z", about)).toEqual(["theo"])
    expect(ownerBelievedAt(db, "2026-10-10T10:06:00.000Z", about)).toEqual(["theo"])
    expect(ownerBelievedAt(db, "2026-10-10T10:05:59.999Z", about)).toEqual(["maya"])
  })
})

describe("a key of the timeline that holds one value at a time", () => {
  test("a second current value of a key that holds one is refused", () => {
    const db = timelineDatabase()
    plainChange(db)

    expect(() => insertFact(db, SAM)).toThrow(OVERLAP)
  })

  test("with that rule taken away, the index of current values refuses it still", () => {
    const db = timelineDatabase()
    plainChange(db)
    db.exec("DROP TRIGGER fact_no_overlap")

    expect(() => insertFact(db, SAM)).toThrow(/^UNIQUE constraint failed: fact\.subject_id, fact\.predicate$/)
  })

  test("each key has a current value of its own: another subject's owner and the issue's status stand beside the issue's owner", () => {
    const db = timelineDatabase()
    plainChange(db)
    insert(db, "entity", { id: "topic-billing", type: "topic", label: "Billing migration", created_at: CREATED })
    const started = { episode: "started-1", value: "started", from: CREATED, predicate: "status", kind: "category" }

    expect(() => row(db, "topic-maya-1", { subject_id: "topic-billing", status: "asserted" })).not.toThrow()
    expect(() => insertFact(db, started)).not.toThrow()
  })

  test("a closed stretch that overlaps a believed one is refused, and one that only touches it is not", () => {
    const db = timelineDatabase()
    plainChange(db)
    const sam = (episode: string, from: string, to: string): number => insertFact(db, { episode, value: "sam", from, to })

    expect(() => sam("sam-1", "2026-10-05T00:00:00.000Z", "2026-10-06T00:00:00.000Z")).toThrow(OVERLAP)
    expect(() => sam("sam-2", "2026-09-01T00:00:00.000Z", CREATED)).not.toThrow()
    expect(() => sam("sam-3", "2026-08-01T00:00:00.000Z", "2026-09-01T00:00:00.001Z")).toThrow(OVERLAP)
  })

  // Every other history here is written newest first, so in no other does a row start where a believed one ends.
  test("a stretch that starts where a believed one ends is taken, and one that starts a millisecond before that end is refused", () => {
    const db = timelineDatabase()
    const status = (episode: string, value: string, from: string, to: string): number =>
      insertFact(db, { episode, value, from, to, predicate: "status", kind: "category" })
    status("todo-1", "todo", "2026-10-01T00:00:00.000Z", "2026-10-05T00:00:00.000Z")

    expect(() => status("doing-1", "doing", "2026-10-05T00:00:00.000Z", "2026-10-08T00:00:00.000Z")).not.toThrow()
    expect(() => status("done-1", "done", "2026-10-07T23:59:59.999Z", "2026-10-09T00:00:00.000Z")).toThrow(OVERLAP)
    expect(believed(db, "status")).toBe("todo[10-01T00:00,10-05T00:00) doing[10-05T00:00,10-08T00:00)")
  })

  test("a proposed value, a disputed stretch and a second value of a key that holds several stand beside the current one", () => {
    const db = timelineDatabase()
    plainChange(db)

    insertFact(db, { ...SAM, status: "proposed", tier: 2 })
    insertFact(db, { episode: "jonas-1", value: "jonas", from: "2026-10-05T08:00:00.000Z", to: CHANGED, status: "disputed", tier: 2 })
    insertFact(db, { episode: "jonas-watches", value: "jonas", from: CREATED, predicate: "watcher", single: 0 })
    insertFact(db, { episode: "ines-watches", value: "ines", from: CREATED, predicate: "watcher", single: 0 })
    insertFact(db, { episode: "sam-watches", value: "sam", from: CREATED, predicate: "watcher", single: 0 })

    expect(believed(db)).toBe(
      "maya[10-01T09:30,10-10T10:05) jonas[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,open) sam[10-20T00:00,open):proposed"
    )
    // Stretches from one instant are read in the order of their values. Three are written, in neither that order nor its
    // reverse: the engine hands over the last written first, and of two rows one of those orders is always the values'.
    expect(believed(db, "watcher")).toBe("ines[10-01T09:30,open) jonas[10-01T09:30,open) sam[10-01T09:30,open)")
  })

  // Here the proposed and the disputed row are there before the asserted ones: in the test above they are the new rows,
  // so each of the two meets one of the rule's two looks at a row's status.
  test("a current value and the stretch before it are taken after a proposed value and a disputed stretch of the key", () => {
    const db = timelineDatabase()
    insertFact(db, { episode: "ines-1", value: "ines", from: "2026-11-02T08:00:00.000Z", status: "proposed", tier: 2 })
    insertFact(db, { episode: "jonas-1", value: "jonas", from: "2026-10-05T08:00:00.000Z", to: CHANGED, status: "disputed", tier: 2 })

    insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED })
    insertFact(db, { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED, closedBy: "theo-1" })

    expect(believed(db)).toBe(
      "maya[10-01T09:30,10-10T10:05) jonas[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,open) ines[11-02T08:00,open):proposed"
    )
  })

  // The rule on overlapping stretches looks twice at whether a key holds one value: at the new row, and at the rows
  // already there. Each order below is let through by one of the two looks.
  test("nothing in the table stops a row that says its key holds several values beside a believed row that says it holds one, in either order: a writer of facts must never make them", () => {
    const holdsOne: Stretch = { episode: "maya-1", value: "maya", from: CREATED, single: 1 }
    const holdsSeveral: Stretch = { episode: "theo-1", value: "theo", from: CREATED, single: 0 }
    const orders: [Stretch, Stretch][] = [
      [holdsOne, holdsSeveral],
      [holdsSeveral, holdsOne]
    ]

    for (const [first, second] of orders) {
      const db = timelineDatabase()
      insertFact(db, first)

      expect(() => insertFact(db, second), `${second.episode} written second`).not.toThrow()
      expect(believed(db), `${second.episode} written second`).toBe("maya[10-01T09:30,open) theo[10-01T09:30,open)")
    }
  })
})

describe("a row of the timeline's facts", () => {
  test("a value cannot be edited, nor a stretch closed, in place", () => {
    const db = timelineDatabase()
    const { theo } = plainChange(db)

    expect(() => db.run("UPDATE fact SET value_key = 'sam' WHERE id = ?", theo)).toThrow(APPEND_ONLY)
    expect(() => db.run("UPDATE fact SET valid_to = '2026-11-01T00:00:00.000Z' WHERE id = ?", theo)).toThrow(APPEND_ONLY)
  })

  test("a retraction cannot be undone, repeated or given another reason", () => {
    const db = timelineDatabase()
    const { first } = plainChange(db)

    expect(() => db.run("UPDATE fact SET retracted_at = NULL, retract_reason = NULL WHERE id = ?", first)).toThrow(APPEND_ONLY)
    expect(() => db.run("UPDATE fact SET retracted_at = '2026-12-01T00:00:00.000Z' WHERE id = ?", first)).toThrow(APPEND_ONLY)
    expect(() => db.run("UPDATE fact SET retract_reason = 'gone' WHERE id = ?", first)).toThrow(APPEND_ONLY)
  })

  test("every column but the two of a retraction is refused, alone and with a retraction, and so is an update that changes nothing", () => {
    const db = timelineDatabase()
    const { maya } = plainChange(db)
    insert(db, "entity", { id: "topic-billing", type: "topic", label: "Billing migration", created_at: CREATED })
    // Another value for each of the fifteen, which every check of the table would take in Maya's closed stretch.
    const another: Row = {
      id: 9,
      episode_id: "maya-2",
      subject_id: "topic-billing",
      predicate: "watcher",
      single: 0,
      value_kind: "text",
      value_key: "sam",
      value_text: "sam",
      value_category: "started",
      valid_from: "2026-10-02T00:00:00.000Z",
      valid_to: "2026-10-09T00:00:00.000Z",
      closed_by: "sam-1",
      status: "disputed",
      tier: 2,
      recorded_at: "2026-10-10T10:07:00.000Z"
    }
    const retraction = "retracted_at = '2026-12-01T00:00:00.000Z', retract_reason = 'restated'"
    const columns = db.all<{ name: string }>("SELECT name FROM pragma_table_info('fact')").map((column) => column.name)

    expect(columns.filter((name) => name !== "retracted_at" && name !== "retract_reason")).toEqual(Object.keys(another))
    for (const [column, value] of Object.entries(another)) {
      expect(() => db.run(`UPDATE fact SET ${column} = ? WHERE id = ?`, value, maya), column).toThrow(APPEND_ONLY)
      expect(() => db.run(`UPDATE fact SET ${column} = ?, ${retraction} WHERE id = ?`, value, maya), column).toThrow(APPEND_ONLY)
    }
    expect(() => db.run("UPDATE fact SET value_key = value_key WHERE id = ?", maya)).toThrow(APPEND_ONLY)
  })

  // Between two values a comparison by = and one by IS agree. Beside no value only IS can say that a row changed, so
  // each such column is filled from empty and emptied, on a believed stretch whose checks would take the change.
  test("a column that may be empty cannot be filled, nor emptied, in the statement that retracts its row", () => {
    const db = timelineDatabase()
    plainChange(db)
    // A closed stretch with a category and no closer: it holds what Maya's closed stretch leaves empty, and the reverse.
    row(db, "doing-1", {
      predicate: "status",
      value_kind: "category",
      value_key: "doing",
      value_text: "doing",
      value_category: "started",
      valid_to: CHANGED
    })
    // For each such column: the believed stretch that has it empty, a value for it there, and the stretch that holds one.
    const tried: Record<string, { emptyIn: string; value: string; heldIn: string }> = {
      value_category: { emptyIn: "maya-1", value: "started", heldIn: "doing-1" },
      valid_to: { emptyIn: "theo-1", value: "2026-11-01T00:00:00.000Z", heldIn: "doing-1" },
      closed_by: { emptyIn: "doing-1", value: "theo-1", heldIn: "maya-1" }
    }
    const retracting = (column: string): string =>
      `UPDATE fact SET ${column} = ?, retracted_at = '2026-12-01T00:00:00.000Z', retract_reason = 'restated'
       WHERE episode_id = ? AND retracted_at IS NULL`
    const mayBeEmpty = db
      .all<{ name: string }>(`SELECT name FROM pragma_table_info('fact') WHERE "notnull" = 0 AND pk = 0`)
      .map((column) => column.name)

    expect(mayBeEmpty).toEqual([...Object.keys(tried), "retracted_at", "retract_reason"])
    for (const [column, { emptyIn, value, heldIn }] of Object.entries(tried)) {
      expect(() => db.run(retracting(column), value, emptyIn), `${column} filled`).toThrow(APPEND_ONLY)
      expect(() => db.run(retracting(column), null, heldIn), `${column} emptied`).toThrow(APPEND_ONLY)
    }
  })

  test("a retraction needs its time and its reason, one of four, and cannot lie before the row was recorded", () => {
    const db = timelineDatabase()
    // A proposed stretch for each retraction, so that the rules on a key's current value have no say.
    const stretch = (episode: string): number =>
      insertFact(db, { episode, value: "maya", from: CREATED, status: "proposed", tier: 2, recordedAt: "2026-10-01T09:31:00.000Z" })
    const id = stretch("maya-1")

    expect(() => db.run("UPDATE fact SET retracted_at = ? WHERE id = ?", RECORDED, id)).toThrow(APPEND_ONLY)
    expect(() => db.run("UPDATE fact SET retract_reason = 'closed' WHERE id = ?", id)).toThrow(APPEND_ONLY)
    for (const reason of ["closed", "rebounded", "restated", "gone"]) {
      expect(() => retract(db, stretch(`maya-${reason}`), RECORDED, reason), reason).not.toThrow()
    }
    expect(() => retract(db, id, RECORDED, "mistake")).toThrow(
      /^CHECK constraint failed: retract_reason IN \('closed', 'rebounded', 'restated', 'gone'\)$/
    )
    expect(() => retract(db, id, "2026-10-01T09:30:59.999Z", "closed")).toThrow(
      /^CHECK constraint failed: retracted_at IS NULL OR retracted_at >= recorded_at$/
    )
    expect(() => retract(db, id, "2026-10-01T09:31:00.000Z", "closed")).not.toThrow()
  })

  // On an update the rule against changes answers first, so only a row written this way reaches the check behind it.
  test("a row written already retracted needs both its time and its reason too", () => {
    const db = timelineDatabase()
    const both = /^CHECK constraint failed: \(retracted_at IS NULL\) = \(retract_reason IS NULL\)$/

    expect(() => row(db, "maya-1", { retracted_at: RECORDED })).toThrow(both)
    expect(() => row(db, "maya-1", { retract_reason: "closed" })).toThrow(both)
    expect(() => row(db, "maya-1", { retracted_at: RECORDED, retract_reason: "closed" })).not.toThrow()
  })

  test.each([
    ["status", ["asserted", "proposed", "disputed"], "believed"],
    ["value_kind", ["none", "identity", "category", "date", "text"], "number"]
  ])("fact.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = timelineDatabase()

    for (const value of values) expect(() => row(db, `stretch-${value}`, { [column]: value }), value).not.toThrow()
    // The engine names the check as the table writes it: the column, then its list in order.
    const list = values.map((value) => `'${value}'`).join(", ")
    expect(() => row(db, `stretch-${other}`, { [column]: other })).toThrow(
      new RegExp(`^CHECK constraint failed: ${column} IN \\(${list}\\)$`)
    )
  })

  test("a fact says whether its key holds one value at a time or several", () => {
    const db = timelineDatabase()

    for (const single of [0, 1]) expect(() => row(db, `stretch-${single}`, { single }), `single ${single}`).not.toThrow()
    expect(() => row(db, "stretch-2", { single: 2 })).toThrow(/^CHECK constraint failed: single IN \(0, 1\)$/)
  })

  test("a fact's tier is 0, 1, 2 or 3", () => {
    const db = timelineDatabase()
    const tiered = (tier: number): void => row(db, `stretch-${tier}`, { tier })

    for (const tier of [0, 1, 2, 3]) expect(() => tiered(tier), `tier ${tier}`).not.toThrow()
    for (const tier of [-1, 4]) expect(() => tiered(tier), `tier ${tier}`).toThrow(/^CHECK constraint failed: tier BETWEEN 0 AND 3$/)
  })

  test("a fact about no entity is refused", () => {
    const db = timelineDatabase()

    expect(() => row(db, "maya-1", { subject_id: "entity-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => row(db, "maya-1")).not.toThrow()
  })
})

describe("a stretch of the timeline", () => {
  test("a stretch is closed only by the believed stretch of its key that starts where it ends", () => {
    const db = timelineDatabase()
    const maya = { episode: "maya-1", value: "maya", from: CREATED, to: CHANGED }
    insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED })
    // Two stretches that start where Maya's ends, each of another key: the issue's status, and a topic's owner.
    insertFact(db, { episode: "started-1", value: "started", from: CHANGED, predicate: "status", kind: "category" })
    insert(db, "entity", { id: "topic-billing", type: "topic", label: "Billing migration", created_at: CREATED })
    row(db, "topic-maya-1", { subject_id: "topic-billing", valid_from: CHANGED })

    for (const closedBy of ["maya-1", "nobody-1", "started-1", "topic-maya-1"]) {
      expect(() => insertFact(db, { ...maya, closedBy }), closedBy).toThrow(CLOSED_BY)
    }
    // Theo's stretch starts at 10:05:00.000. The stretch that ends a millisecond after that is proposed: asserted,
    // it would overlap Theo's too, and which of the two rules answers is the engine's choice.
    const early = { ...maya, to: "2026-10-10T10:04:59.999Z", closedBy: "theo-1" }
    const late = { ...maya, to: "2026-10-10T10:05:00.001Z", closedBy: "theo-1", status: "proposed", tier: 2 }
    expect(() => insertFact(db, early)).toThrow(CLOSED_BY)
    expect(() => insertFact(db, late)).toThrow(CLOSED_BY)
    expect(() => insertFact(db, OPEN_WITH_A_CLOSER)).toThrow(CLOSED_BY)
    expect(() => insertFact(db, { ...maya, closedBy: "theo-1" })).not.toThrow()

    // A closer that is retracted has a database of its own: here it would leave Theo's stretch no longer believed.
    const other = timelineDatabase()
    const closer = insertFact(other, { episode: "theo-1", value: "theo", from: CHANGED })
    retract(other, closer, "2026-10-11T00:00:00.000Z", "gone")
    expect(() => insertFact(other, { ...maya, closedBy: "theo-1" })).toThrow(CLOSED_BY)
  })

  test("that rule is judged when the row is written: the closer can be retracted afterwards", () => {
    const db = timelineDatabase()
    const { theo, maya } = plainChange(db)

    expect(() => retract(db, theo, "2026-10-11T00:00:00.000Z", "gone")).not.toThrow()
    expect(db.all("SELECT closed_by, retracted_at FROM fact WHERE id = ?", maya)).toEqual([{ closed_by: "theo-1", retracted_at: null }])
  })

  test("with that rule taken away, an open stretch that names a closer is refused still", () => {
    const db = timelineDatabase()
    insertFact(db, { episode: "theo-1", value: "theo", from: CHANGED })
    db.exec("DROP TRIGGER fact_closed_by_later")

    expect(() => insertFact(db, OPEN_WITH_A_CLOSER)).toThrow(/^CHECK constraint failed: closed_by IS NULL OR valid_to IS NOT NULL$/)
  })

  test("a stretch has a length", () => {
    const db = timelineDatabase()
    const until = (to: string): number => insertFact(db, { episode: "maya-1", value: "maya", from: "2026-10-01T09:30:00.000Z", to })

    expect(() => until("2026-10-01T09:30:00.000Z")).toThrow(/^CHECK constraint failed: valid_to IS NULL OR valid_to > valid_from$/)
    expect(() => until("2026-10-01T09:29:59.999Z")).toThrow(/^CHECK constraint failed: valid_to IS NULL OR valid_to > valid_from$/)
    expect(() => until("2026-10-01T09:30:00.001Z")).not.toThrow()
  })

  test("a stretch has one believed version", () => {
    const db = timelineDatabase()
    const proposed = { ...SAM, status: "proposed", tier: 2 }
    const first = insertFact(db, proposed)

    expect(() => insertFact(db, proposed)).toThrow(/^UNIQUE constraint failed: fact\.episode_id$/)
    retract(db, first, "2026-10-21T00:00:00.000Z", "restated")
    expect(() => insertFact(db, proposed)).not.toThrow()
  })

  test("the newest stretches of a key are read from one index, already in order", () => {
    const db = timelineDatabase()

    const steps = db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT episode_id, value_kind, value_key, value_text, value_category, valid_from, valid_to, closed_by, status, tier
       FROM fact WHERE subject_id = ? AND predicate = ? AND retracted_at IS NULL ORDER BY valid_from DESC LIMIT 4`,
      ISSUE,
      "owner"
    )

    const plan = steps.map((step) => step.detail).join(" | ")
    expect(plan).toContain("USING INDEX fact_key (subject_id=? AND predicate=?)")
    expect(plan).not.toContain("TEMP B-TREE")
  })
})

// A rule that refuses a row undoes the statement the row came in, the whole of it and nothing else: a writer keeps
// its transaction and what it wrote before, and no half of a refused statement is left behind.
describe("a statement that one of the rules of the timeline's facts refuses", () => {
  // A change of owner in one statement: Theo from the change, then Maya before him, with the end and the closer given.
  const changeOfOwner = `INSERT INTO fact (episode_id, subject_id, predicate, single, value_kind, value_key, value_text, valid_from,
       valid_to, closed_by, status, tier, recorded_at)
     VALUES ('theo-1', ?1, 'owner', 1, 'identity', 'theo', 'theo', ?2, NULL, NULL, 'asserted', 1, ?2),
            ('maya-1', ?1, 'owner', 1, 'identity', 'maya', 'maya', ?3, ?4, ?5, 'asserted', 1, ?2)`

  test.each([
    ["left open beside Theo", OVERLAP, null, null],
    ["closed by a stretch that is not there", CLOSED_BY, CHANGED, "sam-1"]
  ])("a change of owner in one statement, Maya %s, is refused whole, and its transaction goes on", (_how, rule, to, closedBy) => {
    const db = timelineDatabase()

    db.transaction(() => {
      insertFact(db, { episode: "ines-1", value: "ines", from: "2026-11-02T08:00:00.000Z", status: "proposed", tier: 2 })
      expect(() => db.run(changeOfOwner, ISSUE, CHANGED, CREATED, to, closedBy)).toThrow(rule)
      expect(believed(db)).toBe("ines[11-02T08:00,open):proposed")
      db.run(changeOfOwner, ISSUE, CHANGED, CREATED, CHANGED, "theo-1")
    })

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) ines[11-02T08:00,open):proposed")
  })

  test("a retraction of several rows at once, one of them retracted already, is refused whole, and its transaction goes on", () => {
    const db = timelineDatabase()
    const proposed = (value: string): number => insertFact(db, { episode: `${value}-1`, value, from: CREATED, status: "proposed", tier: 2 })

    db.transaction(() => {
      const ines = proposed("ines")
      // The retracted row lies between the two others, so that one of them is met first whichever way the rows are read.
      retract(db, proposed("jonas"), RECORDED, "gone")
      proposed("sam")
      expect(() => db.run("UPDATE fact SET retracted_at = ?, retract_reason = 'restated' WHERE predicate = 'owner'", RECORDED)).toThrow(
        APPEND_ONLY
      )
      expect(believed(db)).toBe("ines[10-01T09:30,open):proposed sam[10-01T09:30,open):proposed")
      retract(db, ines, RECORDED, "restated")
    })

    expect(believed(db)).toBe("sam[10-01T09:30,open):proposed")
  })
})
