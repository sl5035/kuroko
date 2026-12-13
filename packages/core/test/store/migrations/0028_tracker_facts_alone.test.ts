import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { Db, SqlValue } from "../../../src/store/database"
import { schemaVersion } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  fillTimeline,
  insert,
  migrateTo,
  rowsOf,
  tableNames,
  TIME
} from "./support"

const NAME = "tracker_facts_alone"
// The migration is found by its name and the tables are read from the database, so these tests hold wherever it is numbered.
const BEFORE = MIGRATIONS.findIndex((migration) => migration.name === NAME)
// The schemas the helpers that fill a database were written for: the first for most of them, the timeline's for its own.
const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
const TIMELINE_AT = MIGRATIONS.findIndex((migration) => migration.name === "fact_timeline") + 1
// The streams of the sample workspace, whose words the migration's name must not hold: the name is logged as it is applied.
const SAMPLE = path.resolve(import.meta.dirname, "../../../../../fixtures/workspaces/small")
const ACCOUNT = "acct-work"
const LATER = "2026-10-12T09:00:00.000Z"
// The tables only the reading of what people write and say filled.
const DROPPED = ["decision_question", "extraction_object", "extraction_run"]
// The tables the migration takes rows of, or a column of.
const CHANGED = ["alias", "claim", "entity", "fact", "fact_claim", "job", "object_key", ...DROPPED]
const QUOTE_COLUMNS = ["speech_act", "quote_start", "quote_end"]
// The chunk and the vector index the helpers leave, and a document of their account.
const CHUNK = 1
const INDEX = "chunk_vec_1"
const DOCUMENT = { account_id: ACCOUNT, source: "gdrive", object_id: "doc-1" }
// What the reading for search and the days of a document's lines keep: the migration leaves them be.
const READ_AND_DATED = [
  "chunk_note",
  "chunk_reading",
  "document_line",
  "document_line_seen",
  "note_embed_queue",
  "note_embedding",
  "note_queue"
]

type Row = Record<string, SqlValue>

/** A claim read from a stored version, of the issue's owner from its tracker unless the test says otherwise. */
function claim(db: Db, id: string, more: Row): void {
  insert(db, "claim", {
    id,
    account_id: ACCOUNT,
    source: "linear",
    object_id: "issue:ENG-101",
    event_seq: 1,
    ordinal: 0,
    subject_id: "entity-1",
    predicate: "owner",
    op: "set",
    value_kind: "identity",
    value_key: "identity-1",
    value_text: "Theo Brandt",
    value_category: null,
    effective_from: TIME,
    effective_basis: "recorded",
    asserted_at: TIME,
    actor_identity_id: null,
    tier: 1,
    method: "code",
    speech_act: null,
    quote_start: null,
    quote_end: null,
    derivation_id: "derivation-1",
    ...more
  })
}

/** A claim a model read from the made-up message the helpers left, with where it read it. */
function readClaim(db: Db, id: string, more: Row): void {
  const quote = { speech_act: "states", quote_start: 0, quote_end: 10 }
  const message = { source: "slack", object_id: "m1", method: "llm", tier: 2, effective_basis: "stated", derivation_id: "derivation-2" }
  claim(db, id, { ...message, ...quote, ...more })
}

/** A version of a stretch of the issue's owner, believed unless the test says otherwise; returns its row id. */
function fact(db: Db, episode: string, more: Row): number {
  insert(db, "fact", {
    episode_id: episode,
    subject_id: "entity-1",
    predicate: "owner",
    single: 1,
    value_kind: "identity",
    value_key: "identity-1",
    value_text: "Theo Brandt",
    value_category: null,
    valid_from: TIME,
    valid_to: null,
    closed_by: null,
    status: "asserted",
    tier: 1,
    recorded_at: TIME,
    retracted_at: null,
    retract_reason: null,
    ...more
  })
  return db.get<{ id: number }>("SELECT max(id) AS id FROM fact WHERE episode_id = ?", episode)?.id ?? -1
}

/**
 * A database as the build before this migration left it, holding every helper's rows and, beside the tracker's own claim and fact the
 * helpers leave, a stretch the tracker closed and a version of it retracted, what the reading of text made: claims a model read of the
 * issue that support, propose and dispute, a topic with its decision, names a model read, the jobs of the reading and its notes, and a
 * chunk's reading for search with its note, and a document's line with its day.
 */
function filledDatabase(): Db {
  const db = databaseAt(FILLED_AT)
  fillKnowledge(db)
  fillMeeting(db)
  fillModelsAndAnswers(db)
  insert(db, "answer_object", { answer_id: "answer-1", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  migrateTo(db, TIMELINE_AT)
  fillTimeline(db)
  migrateTo(db, BEFORE)
  fillTracker(db)
  fillText(db)
  fillReadingAndLine(db)
  return db
}

/** The tracker's earlier owner, whose stretch the helpers' claim closed, and a version of it believed once and retracted since. */
function fillTracker(db: Db): void {
  const earlier = "2026-10-01T09:00:00.000Z"
  claim(db, "claim-0", { value_key: "identity-0", value_text: "Maya Okafor", effective_from: earlier, effective_basis: "created" })
  const closed = { value_key: "identity-0", value_text: "Maya Okafor", valid_from: earlier }
  const ending = { ...closed, valid_to: TIME, closed_by: "episode-1" }
  const retracted = fact(db, "episode-0", { ...ending, retracted_at: LATER, retract_reason: "restated" })
  insert(db, "fact_claim", { fact_id: retracted, claim_id: "claim-0", role: "basis" })
  const ended = fact(db, "episode-0", { ...ending, recorded_at: LATER })
  insert(db, "fact_claim", { fact_id: ended, claim_id: "claim-0", role: "basis" })
  insert(db, "fact_claim", { fact_id: ended, claim_id: "claim-1", role: "closes" })
  insert(db, "alias", {
    target_kind: "entity",
    target_id: "entity-1",
    alias: "Billing migration",
    alias_norm: "billing migration",
    kind: "title",
    origin: "code",
    claim_id: null
  })
}

/** What the reading of the made-up message made of it: of the issue, of a topic, and the notes of the reading. */
function fillText(db: Db): void {
  // Said as the tracker has it: the believed stretch takes it as support.
  readClaim(db, "claim-said", {})
  insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-said", role: "corroborates" })
  // Said of somebody else after the tracker's word: a proposal beside the believed stretch.
  readClaim(db, "claim-proposed", { value_key: "identity-9", value_text: "Ada Lindqvist", effective_from: LATER })
  const proposal = fact(db, "episode-proposed", {
    value_key: "identity-9",
    value_text: "Ada Lindqvist",
    valid_from: LATER,
    status: "proposed",
    tier: 2
  })
  insert(db, "fact_claim", { fact_id: proposal, claim_id: "claim-proposed", role: "basis" })
  // Said of somebody else before it: disputed, and the believed stretch is linked to it.
  readClaim(db, "claim-disputed", { value_key: "identity-8", value_text: "Bram Osei", ordinal: 1, speech_act: "reports" })
  const disputed = fact(db, "episode-disputed", { value_key: "identity-8", value_text: "Bram Osei", status: "disputed", tier: 2 })
  insert(db, "fact_claim", { fact_id: disputed, claim_id: "claim-disputed", role: "basis" })
  insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-disputed", role: "disputes" })
  // A name of the issue a model read from what was said of it.
  insert(db, "alias", {
    target_kind: "entity",
    target_id: "entity-1",
    alias: "The card form",
    alias_norm: "the card form",
    kind: "phrase",
    origin: "llm",
    claim_id: "claim-said"
  })
  // A topic, with its decision, the question that decision was read with, and its names.
  insert(db, "entity", { id: "entity-topic", type: "topic", account_id: null, source: null, object_id: null, label: "", created_at: TIME })
  readClaim(db, "claim-decision", {
    subject_id: "entity-topic",
    predicate: "decision",
    value_kind: "text",
    value_key: "sentence:made-up",
    value_text: "Retries stop at three",
    speech_act: "decides"
  })
  insert(db, "decision_question", {
    claim_id: "claim-decision",
    question: "How many retries?",
    question_norm: "how many retries",
    names: 1
  })
  const decided = { subject_id: "entity-topic", predicate: "decision", value_kind: "text", value_key: "sentence:made-up", tier: 2 }
  const decision = fact(db, "episode-decision", { ...decided, value_text: "Retries stop at three" })
  insert(db, "fact_claim", { fact_id: decision, claim_id: "claim-decision", role: "basis" })
  insert(db, "alias", {
    target_kind: "entity",
    target_id: "entity-topic",
    alias: "Retries",
    alias_norm: "retries",
    kind: "phrase",
    origin: "code",
    claim_id: null
  })
  // The notes of the reading, and the jobs that would read again and take back.
  insert(db, "extraction_object", { derivation_id: "derivation-2", account_id: ACCOUNT, source: "slack", object_id: "m1" })
  for (const kind of ["extract", "extract-gone"]) {
    insert(db, "job", {
      id: `job-${kind}`,
      kind,
      key: "thread:m1",
      payload_json: "{}",
      status: "pending",
      attempts: 0,
      run_at: TIME,
      locked_until: null,
      last_error: null,
      created_at: TIME,
      updated_at: TIME
    })
  }
}

/** A reading of the helpers' chunk for search with one note, queued again and its note embedded, and a document's line with its day. */
function fillReadingAndLine(db: Db): void {
  const reading = { text_hash: "text-hash", version: "find-1", model: "made-up-quoll-mini", outcome: "read", settles: 1, read_at: TIME }
  insert(db, "chunk_reading", { chunk_rowid: CHUNK, ...reading })
  insert(db, "chunk_note", { rowid: 1, chunk_rowid: CHUNK, place: 0, side: "says", text: "Retries stop at three.", text_hash: "note-hash" })
  insert(db, "note_queue", { chunk_rowid: CHUNK, due_at: LATER })
  insert(db, "note_embedding", { note_rowid: 1, index_name: INDEX, text_hash: "note-hash", embedded_at: TIME })
  insert(db, "note_embed_queue", { note_rowid: 1, index_name: INDEX, next_at: LATER })
  insert(db, "document_line", { ...DOCUMENT, line_hash: "made-up-line-hash", first_at: TIME, last_seq: 1 })
  insert(db, "document_line_seen", { ...DOCUMENT, through_seq: 1, latest_seq: 1, latest_at: LATER })
}

function migrated(): Db {
  const db = filledDatabase()
  migrateTo(db, BEFORE + 1)
  return db
}

/** The rows of one table as the database holds them, each without the columns named, in the order of the key. */
function rowsWithout(rows: unknown[], columns: readonly string[]): unknown[] {
  return rows.map((row) => Object.fromEntries(Object.entries(row as Row).filter(([column]) => !columns.includes(column))))
}

function columnsOf(db: Db, table: string): string[] {
  return db.all<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", table).map((column) => column.name)
}

function idsOf(db: Db, sql: string): unknown[] {
  return db.all(sql).map((row) => Object.values(row as Row).join(" "))
}

describe("the migration that keeps facts of a tracker's own record alone", () => {
  test("is among the migrations once, and erases: it deletes what the reading of text made", () => {
    expect(MIGRATIONS.filter((migration) => migration.name === NAME).map((migration) => migration.erases ?? false)).toEqual([true])
  })

  test("is named in words the sample workspace never writes, since its name is logged as it is applied", () => {
    const written = fs
      .readdirSync(SAMPLE)
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => fs.readFileSync(path.join(SAMPLE, file), "utf8").toLowerCase())

    expect(written).not.toHaveLength(0)
    expect(NAME.split("_").filter((word) => written.some((text) => text.includes(word)))).toEqual([])
  })

  test("takes the schema before it one version on, and keeps every row of every table it does not change", () => {
    const db = filledDatabase()
    const kept = tableNames(db).filter((table) => !CHANGED.includes(table))
    const before = { version: schemaVersion(db), rows: rowsOf(db, kept) }

    expect(migrateTo(db, BEFORE + 1)).toEqual({ from: BEFORE, to: BEFORE + 1 })

    expect(before.version).toBe(BEFORE)
    expect(schemaVersion(db)).toBe(BEFORE + 1)
    expect(rowsOf(db, kept)).toEqual(before.rows)
  })

  test("keeps the tracker's claims, every version of its facts and the names code gave exactly as they were", () => {
    // Read from a database filled alike: a statement read before a table is made again keeps the columns it had.
    const before = rowsOf(filledDatabase(), ["claim", "fact", "alias", "entity"])

    const db = migrated()

    const tracker = (row: unknown): boolean => (row as Row).method === "code"
    expect(rowsOf(db, ["claim"]).claim).toEqual(rowsWithout(before.claim?.filter(tracker) ?? [], QUOTE_COLUMNS))
    expect(rowsOf(db, ["fact"]).fact).toEqual(before.fact?.filter((row) => (row as Row).tier === 1))
    const named = (row: unknown): boolean => (row as Row).origin === "code" && (row as Row).target_id !== "entity-topic"
    expect(rowsOf(db, ["alias"]).alias).toEqual(rowsWithout(before.alias?.filter(named) ?? [], ["claim_id"]))
    expect(rowsOf(db, ["entity"]).entity).toEqual(before.entity?.filter((row) => (row as Row).type !== "topic"))
  })

  test("keeps the chunks' readings for search, their notes and the days of a document's lines exactly as they were", () => {
    const before = rowsOf(filledDatabase(), READ_AND_DATED)

    const db = migrated()

    expect(Object.values(before).map((rows) => rows.length)).toEqual([1, 1, 1, 1, 1, 1, 1])
    expect(rowsOf(db, READ_AND_DATED)).toEqual(before)
  })

  test("links each version of the tracker's facts to the tracker's claims alone, as they were linked", () => {
    const db = migrated()

    expect(idsOf(db, "SELECT fact_id, claim_id, role FROM fact_claim ORDER BY fact_id, claim_id, role")).toEqual([
      "1 claim-1 basis",
      "2 claim-0 basis",
      "3 claim-0 basis",
      "3 claim-1 closes"
    ])
  })

  test("takes every claim a model read, the facts of a weaker word, the topic and its names, and the reading's jobs", () => {
    const db = migrated()

    expect(idsOf(db, "SELECT id FROM claim ORDER BY id")).toEqual(["claim-0", "claim-1"])
    expect(idsOf(db, "SELECT episode_id FROM fact ORDER BY id")).toEqual(["episode-1", "episode-0", "episode-0"])
    expect(idsOf(db, "SELECT alias_norm FROM alias ORDER BY rowid")).toEqual(["eng-101", "billing migration"])
    expect(idsOf(db, "SELECT id FROM entity ORDER BY id")).toEqual(["entity-1"])
    expect(idsOf(db, "SELECT kind FROM job ORDER BY id")).toEqual(["derive"])
    expect(idsOf(db, "SELECT object_id, subject_id, predicate FROM object_key ORDER BY object_id")).toEqual([
      "issue:ENG-101 entity-1 owner"
    ])
  })

  test("drops the tables only the reading filled, and the columns of a claim's quote and of the claim a name was read from", () => {
    const db = filledDatabase()
    const tables = tableNames(db)

    migrateTo(db, BEFORE + 1)

    expect(tableNames(db)).toEqual(tables.filter((table) => !DROPPED.includes(table)))
    expect(columnsOf(db, "claim").filter((column) => QUOTE_COLUMNS.includes(column))).toEqual([])
    expect(columnsOf(db, "alias")).not.toContain("claim_id")
    expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(() => db.run("INSERT INTO alias_tri(alias_tri) VALUES ('integrity-check')")).not.toThrow()
  })

  test("leaves a claim its keys, its indexes and its links, and notes each key a new claim speaks of", () => {
    const db = migrated()

    expect(idsOf(db, "SELECT name FROM pragma_index_list('claim') WHERE origin = 'c' ORDER BY name")).toEqual([
      "claim_derivation",
      "claim_key",
      "claim_object"
    ])
    expect(db.all('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY "from"', "claim")).toEqual([
      { table: "source_account", from: "account_id", to: "id", on_delete: "CASCADE" },
      { table: "entity", from: "subject_id", to: "id", on_delete: "CASCADE" }
    ])
    insert(db, "claim", {
      id: "claim-new",
      account_id: ACCOUNT,
      source: "linear",
      object_id: "issue:ENG-101",
      event_seq: 2,
      ordinal: 1,
      subject_id: "entity-1",
      predicate: "status",
      op: "set",
      value_kind: "category",
      value_key: "state-2",
      value_text: "In Progress",
      value_category: "started",
      effective_from: LATER,
      effective_basis: "recorded",
      asserted_at: LATER,
      actor_identity_id: null,
      tier: 1,
      method: "code",
      derivation_id: "derivation-1"
    })

    expect(idsOf(db, "SELECT object_id, subject_id, predicate FROM object_key ORDER BY predicate")).toEqual([
      "issue:ENG-101 entity-1 owner",
      "issue:ENG-101 entity-1 status"
    ])
    expect(() => insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-none", role: "basis" })).toThrow(/^FOREIGN KEY constraint failed$/)
    db.run("DELETE FROM claim WHERE id = 'claim-1'")
    expect(idsOf(db, "SELECT claim_id FROM fact_claim WHERE fact_id = 1")).toEqual([])
  })
})
