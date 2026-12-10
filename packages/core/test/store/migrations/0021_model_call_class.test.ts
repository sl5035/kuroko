import { describe, expect, test } from "vitest"
import type { Db } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  insert,
  migrateTo,
  rowsOf,
  strictTableNames,
  tableNames,
  takes,
  TIME
} from "./support"

const NAME = "model_call_class"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schema the helpers that fill a database were written for.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
/** A call as the meter kept one before calls had a class, made up but for its id and its role. */
const KEPT = {
  provider: "made-up-provider",
  model: "made-up-model",
  input_tokens: 40,
  cached_tokens: 0,
  output_tokens: 0,
  cost_usd: 0.0000008,
  first_token_ms: null,
  total_ms: 120,
  outcome: "ok",
  error_code: null,
  at: TIME,
  purpose_ref: null
}

/**
 * A database as the build before this migration left it, holding the rows of the helpers, a fast answer's call among them,
 * and two calls more: the embedding of a batch and the check of a line.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: "acct-work", source: "slack", object_id: "m1" })
  migrateTo(db, BEFORE)
  insert(db, "model_call", { ...KEPT, id: "call-2", role: "embed" })
  insert(db, "model_call", { ...KEPT, id: "call-3", role: "classify", purpose_ref: "answer-1" })
  return db
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** The columns of the meter's table, in their order: the name, the type, whether a row may go without, and the default. */
function callColumns(db: Db): { name: string; type: string; notnull: number; dflt_value: string | null }[] {
  return db.all("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('model_call') ORDER BY cid")
}

describe("the migration that keeps with each model call who it was for", () => {
  test("is among the migrations, once", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME)).toHaveLength(1)
  })

  test("takes a database of the schema before it one version on, and keeps every row of every other table", () => {
    const db = filledDatabase()
    const others = tableNames(db).filter((table) => table !== "model_call")
    const before = { version: schemaVersion(db), rows: rowsOf(db, others) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, others)).toEqual(before.rows)
  })

  test("gives a call one column behind those it had, a text no row may go without, of which a row is unprompted unless it says", () => {
    const db = filledDatabase()
    const before = callColumns(db)

    migrateTo(db, BEFORE + 1)

    expect(callColumns(db)).toEqual([...before, { name: "budget", type: "TEXT", notnull: 1, dflt_value: "'unprompted'" }])
  })

  test("takes an embedding stored before it for unprompted and a call of every other role for asked, and leaves the rest of each as it was", () => {
    const db = filledDatabase()
    const columns = callColumns(db).map((column) => column.name)
    // The columns are named: a statement that selects them all, once prepared, goes on answering without a column added later.
    const calls = (): unknown[] => db.all(`SELECT ${columns.join(", ")} FROM model_call ORDER BY rowid`)
    const before = calls()

    migrateTo(db, BEFORE + 1)

    expect(before).toHaveLength(3)
    expect(calls()).toEqual(before)
    expect(db.all("SELECT id, role, budget FROM model_call ORDER BY rowid")).toEqual([
      { id: "call-1", role: "answer.fast", budget: "asked" },
      { id: "call-2", role: "embed", budget: "unprompted" },
      { id: "call-3", role: "classify", budget: "asked" }
    ])
  })

  test("holds a call to the two classes: a third and none are refused", () => {
    const db = migrated()

    expect(["asked", "unprompted"].map((budget) => takes(db, "model_call", "budget", budget))).toEqual([true, true])
    expect(takes(db, "model_call", "budget", "background")).toBe(false)
    expect(() => db.run("UPDATE model_call SET budget = NULL")).toThrow(/NOT NULL constraint failed: model_call.budget/)
  })

  test("counts a call stored with no class as unprompted, the side that pauses work Kuroko does by itself sooner", () => {
    const db = migrated()

    insert(db, "model_call", { ...KEPT, id: "call-4", role: "answer.fast" })

    expect(db.get("SELECT budget FROM model_call WHERE id = 'call-4'")).toEqual({ budget: "unprompted" })
  })

  test("adds an index on the class, the start, the cost and the error code, in that order", () => {
    const db = migrated()

    expect(db.all("SELECT name FROM pragma_index_info('model_call_budget') ORDER BY seqno")).toEqual([
      { name: "budget" },
      { name: "at" },
      { name: "cost_usd" },
      { name: "error_code" }
    ])
  })

  test("adds no table, and leaves a database whose tables are strict, that enforces its references and passes its integrity check", () => {
    const db = filledDatabase()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables)
    expect(strictTableNames(db)).toEqual(tables)
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
  })
})
