import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { deleteMeeting, deleteUnkeptLeftovers } from "../../../src/store/meetings"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  fillTimeline,
  insert,
  KNOWLEDGE_TABLES,
  MEETING_TABLES,
  migrateTo,
  MODEL_AND_ANSWER_TABLES,
  rowsOf,
  strictTableNames,
  tableNames,
  takes,
  TIME,
  TIMELINE_TABLES
} from "./support"

// The migration is found by its name: its number is whatever the order of merging gives it.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === "question_candidates")
// The schemas the helpers that fill a database were written for: each fills its tables at its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
const FILLED_TABLES = [...KNOWLEDGE_TABLES, ...MEETING_TABLES, ...MODEL_AND_ANSWER_TABLES, "answer_object", ...TIMELINE_TABLES]
// A line of the meeting that is over taken for a question, as its row holds it once the classifier has judged it an ask.
const ROW = {
  id: "candidate-1",
  meeting_id: "meeting-1",
  first_seq: 2,
  last_seq: 2,
  turn_end_ms: 9_000,
  words: 6,
  shape: "wh",
  mark: 1,
  names: 0,
  joined: 0,
  prompt_version: "made-up-prompt-1",
  verdict: "ask",
  kind: "date",
  outcome: "judged",
  classify_ms: 1_180,
  created_at: TIME
}
// The same line while the classifier has not answered.
const PENDING = { ...ROW, verdict: null, kind: null, outcome: "pending", classify_ms: null }

/**
 * A database as the build before this migration left it, with rows in each of the tables the helpers fill. Beside the
 * meeting that is over it holds one that was not to be kept, left live by a process that died.
 */
function earlierDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  const unkept = { id: "meeting-unkept", title: null, started_at: TIME, ended_at: null, status: "live", keep: 0, calendar_event_id: null }
  insert(db, "meeting", unkept)
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  return db
}

function migrated(): Db {
  const db = earlierDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

describe("the migration that brings a record of each line taken for a question", () => {
  test("comes after the migration that brought the meetings, which its rows refer to", () => {
    expect(BEFORE).toBeGreaterThan(MIGRATIONS.findIndex((migration) => migration.name === "meetings"))
  })

  test("takes a database of the schema before it, with rows in every table the helpers fill, to its own, and keeps those rows", () => {
    const db = earlierDatabase()
    const before = { version: schemaVersion(db), tables: tableNames(db), rows: rowsOf(db, tableNames(db)) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(FILLED_TABLES.filter((table) => (before.rows[table] ?? []).length === 0)).toEqual([])
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(tableNames(db)).toEqual([...before.tables, "question_candidate"].sort())
    expect(rowsOf(db, before.tables)).toEqual(before.rows)
  })

  test("adds one table, strict and empty, and leaves a database that enforces its references and passes its integrity check", () => {
    const db = migrated()

    expect(strictTableNames(db)).toContain("question_candidate")
    expect(db.all("SELECT * FROM question_candidate")).toEqual([])
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })

  test("gives the table these columns, of which only the version of the instructions, the verdict, the kind and the classifier's time may be missing", () => {
    const db = migrated()

    expect(db.all("SELECT name, type, \"notnull\", pk FROM pragma_table_info('question_candidate') ORDER BY cid")).toEqual([
      // A strict table reports its primary key as not null.
      { name: "id", type: "TEXT", notnull: 1, pk: 1 },
      { name: "meeting_id", type: "TEXT", notnull: 1, pk: 0 },
      { name: "first_seq", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "last_seq", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "turn_end_ms", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "words", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "shape", type: "TEXT", notnull: 1, pk: 0 },
      { name: "mark", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "names", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "joined", type: "INTEGER", notnull: 1, pk: 0 },
      { name: "prompt_version", type: "TEXT", notnull: 0, pk: 0 },
      { name: "verdict", type: "TEXT", notnull: 0, pk: 0 },
      { name: "kind", type: "TEXT", notnull: 0, pk: 0 },
      { name: "outcome", type: "TEXT", notnull: 1, pk: 0 },
      { name: "classify_ms", type: "INTEGER", notnull: 0, pk: 0 },
      { name: "created_at", type: "TEXT", notnull: 1, pk: 0 }
    ])
  })

  test.each([
    ["shape", ["wh", "yes_no", "embedded", "none"], "question"],
    ["verdict", ["ask", "no", "unfinished", null], "yes"],
    ["kind", ["owner", "status", "date", "decision", "location", "quantity", "other", null], "person"],
    ["outcome", ["pending", "judged", "late", "failed", "rationed", "superseded", "stopped"], "cancelled"],
    ["mark", [0, 1], 2],
    ["joined", [0, 1], 2]
  ])("question_candidate.%s takes each of the values it has a meaning for, and no other", (column, values, other) => {
    const db = migrated()
    insert(db, "question_candidate", ROW)

    expect(values.map((value) => takes(db, "question_candidate", column, value))).toEqual(values.map(() => true))
    expect(takes(db, "question_candidate", column, other)).toBe(false)
  })

  test("takes a last line that is the first or one after it, and refuses one before it", () => {
    const db = migrated()
    insert(db, "question_candidate", { ...ROW, first_seq: 4, last_seq: 4 })

    expect([4, 5, 9].map((seq) => takes(db, "question_candidate", "last_seq", seq))).toEqual([true, true, true])
    expect(takes(db, "question_candidate", "last_seq", 3)).toBe(false)
  })

  test.each(["turn_end_ms", "words", "names", "classify_ms"])(
    "question_candidate.%s takes nought and any number above it, and nothing below",
    (column) => {
      const db = migrated()
      insert(db, "question_candidate", ROW)

      expect([0, 1, 3_600_000].map((value) => takes(db, "question_candidate", column, value))).toEqual([true, true, true])
      expect(takes(db, "question_candidate", column, -1)).toBe(false)
    }
  )
})

// A record says when in which meeting the other side asked what kind of thing, so it goes with its meeting.
describe("the records of a meeting that is deleted", () => {
  test("go with it, and no other meeting's are touched", () => {
    const db = migrated()
    insert(db, "question_candidate", ROW)
    insert(db, "question_candidate", { ...PENDING, id: "candidate-2", meeting_id: "meeting-unkept" })

    expect(deleteMeeting(db, "meeting-1")).toBe(true)

    expect(db.all("SELECT * FROM question_candidate")).toEqual([{ ...PENDING, id: "candidate-2", meeting_id: "meeting-unkept" }])
  })

  // A start runs this erasure on a database it is about to migrate, with a statement that knows nothing of the table.
  test("go with a meeting not to be kept once a start has erased what a process that died left of it", () => {
    const db = migrated()
    insert(db, "question_candidate", ROW)
    insert(db, "question_candidate", { ...PENDING, id: "candidate-2", meeting_id: "meeting-unkept" })

    expect(deleteUnkeptLeftovers(db)).toBe(1)

    expect(db.all("SELECT * FROM question_candidate")).toEqual([ROW])
  })

  test("are found by their meeting through an index, so that erasing a meeting does not read every record there is", () => {
    const db = migrated()

    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM question_candidate WHERE meeting_id = ?", "meeting-1")

    expect(plan.map((step) => step.detail)).toEqual([
      expect.stringMatching(/^SEARCH question_candidate USING INDEX question_candidate_meeting /)
    ])
  })
})
