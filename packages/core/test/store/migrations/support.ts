import path from "node:path"
import { openDatabase, type Db, type SqlValue } from "../../../src/store/database"
import { migrate } from "../../../src/store/migrate"
import { MIGRATIONS } from "../../../src/store/migrations"
import { MemoryLogger } from "../../../src/testing/index"
import { closing, tempDir } from "../support"

export const TIME = "2026-10-10T09:00:00.000Z"
const ACCOUNT = "acct-work"

type Row = Record<string, SqlValue>

/** The tables of the first two migrations: the settings, and what is known of the sources. */
export const KNOWLEDGE_TABLES = ["chunk", "job", "object_head", "settings", "source_account", "source_event", "sync_failure", "sync_stream"]

/** The tables of the third migration: meetings and their lines. */
export const MEETING_TABLES = ["meeting", "meeting_segment"]

/** The tables of the fourth migration: what is recorded of model calls, of vectors and of answers. */
export const MODEL_AND_ANSWER_TABLES = [
  "answer",
  "answer_citation",
  "answer_feedback",
  "chunk_embedding",
  "embed_queue",
  "model_call",
  "read_audit",
  "vector_index"
]

/** The tables of the timeline's migration: people, what a name refers to, claims and facts. */
export const TIMELINE_TABLES = [
  "alias",
  "claim",
  "entity",
  "extraction_run",
  "fact",
  "fact_claim",
  "identity",
  "identity_decision",
  "principal"
]

/** The timeline's tables the build holds now: the notes of a model's readings of text were dropped with the reading. */
export const TIMELINE_TABLES_NOW = TIMELINE_TABLES.filter((table) => table !== "extraction_run")

/** A database as the build with the first `version` migrations left it, closed when the test finishes. */
export function databaseAt(version: number): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS.slice(0, version), { logger: new MemoryLogger() })
  return db
}

/** Brings a database to the schema of the first `version` migrations, and returns the versions before and after. */
export function migrateTo(db: Db, version: number): { from: number; to: number } {
  return migrate(db, MIGRATIONS.slice(0, version), { logger: new MemoryLogger() })
}

/** A row in every table of the first two migrations: a setting, and an account with a message that was read, cut and queued. */
export function fillKnowledge(db: Db): void {
  insert(db, "settings", { key: "answer.notes", value_json: '"I lead the billing team."' })
  insert(db, "source_account", {
    id: ACCOUNT,
    source: "fixture",
    label: "A made-up workspace",
    config_json: "{}",
    status: "connected",
    created_at: TIME
  })
  insert(db, "sync_stream", {
    account_id: ACCOUNT,
    stream: "channel:launch",
    cursor_json: '{"line":2}',
    window_end: TIME,
    last_ok_at: TIME,
    last_error: null,
    updated_at: TIME
  })
  insert(db, "sync_failure", {
    account_id: ACCOUNT,
    stream: "channel:launch",
    source: "slack",
    kind: "message",
    object_id: "m9",
    reason: "http_500",
    attempts: 1,
    first_at: TIME,
    last_at: TIME,
    next_at: null
  })
  insert(db, "source_event", {
    event_id: "event-1",
    account_id: ACCOUNT,
    source: "slack",
    kind: "message",
    object_id: "m1",
    source_version: "v1",
    op: "upsert",
    via: "poll",
    occurred_at: TIME,
    received_at: TIME,
    actor_ref: null,
    content_hash: "none",
    visibility: "public",
    payload_json: '{"text":"The rollout starts on Monday."}'
  })
  insert(db, "object_head", {
    account_id: ACCOUNT,
    source: "slack",
    object_id: "m1",
    kind: "message",
    latest_seq: 1,
    op: "upsert",
    occurred_at: TIME,
    source_version: "v1",
    created_at: TIME,
    parent_id: null,
    container_id: "C-launch",
    key: null
  })
  insert(db, "chunk", {
    id: "chunk-1",
    account_id: ACCOUNT,
    source: "slack",
    unit_key: "thread:m1",
    ordinal: 0,
    unit_kind: "thread",
    title: "#launch",
    text: "The rollout starts on Monday.",
    spans_json: "[]",
    text_hash: "text-hash",
    meta_hash: "meta-hash",
    url: null,
    ts: TIME,
    visibility: "public",
    derivation_id: "derivation-1"
  })
  insert(db, "job", {
    id: "job-1",
    kind: "derive",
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

/** A meeting that is over, with one line heard on each channel. */
export function fillMeeting(db: Db): void {
  insert(db, "meeting", {
    id: "meeting-1",
    title: "Launch review",
    started_at: TIME,
    ended_at: "2026-10-10T09:30:00.000Z",
    status: "finished",
    keep: 1,
    calendar_event_id: null
  })
  const line = { meeting_id: "meeting-1", speaker_ref: null, words_json: null, is_echo: 0, created_at: TIME }
  insert(db, "meeting_segment", { ...line, seq: 1, channel: "microphone", start_ms: 0, end_ms: 4000, text: "When does the rollout start?" })
  insert(db, "meeting_segment", { ...line, seq: 2, channel: "system", start_ms: 5000, end_ms: 9000, text: "On Monday." })
}

/**
 * A row in every table of the fourth migration, about the chunk `fillKnowledge` left: a model call, a vector index with
 * the chunk embedded and queued again, and an answer asked outside any meeting, with its citation, its verdict and the reading it took.
 */
export function fillModelsAndAnswers(db: Db): void {
  insert(db, "model_call", {
    id: "call-1",
    role: "answer.fast",
    provider: "made-up-provider",
    model: "made-up-model",
    input_tokens: 1200,
    cached_tokens: 1000,
    output_tokens: 80,
    cost_usd: 0.0031,
    first_token_ms: 640,
    total_ms: 1900,
    outcome: "ok",
    error_code: null,
    at: TIME,
    purpose_ref: "answer-1"
  })
  insert(db, "vector_index", { name: "chunk_vec_1", model: "made-up-embedding", dimensions: 512, created_at: TIME })
  insert(db, "chunk_embedding", { chunk_rowid: 1, index_name: "chunk_vec_1", text_hash: "text-hash", embedded_at: TIME })
  insert(db, "embed_queue", {
    chunk_rowid: 1,
    index_name: "chunk_vec_1",
    text_hash: "newer-text-hash",
    attempts: 2,
    next_at: TIME,
    last_error: "rate_limited"
  })
  insert(db, "answer", {
    id: "answer-1",
    meeting_id: null,
    asked_at: TIME,
    trigger: "typed",
    question: "When does the rollout start?",
    state: "cited",
    reason: null,
    text: "On Monday [1].",
    prompt_version: "made-up-prompt-1",
    timings_json: '{"totalMs":1900}'
  })
  insert(db, "answer_citation", { answer_id: "answer-1", n: 1, chunk_id: "chunk-1", source: "slack", object_id: "m1", event_seq: 1 })
  insert(db, "answer_feedback", { answer_id: "answer-1", verdict: "right", at: TIME })
  insert(db, "read_audit", { at: TIME, actor: "answer", purpose_ref: "answer-1", chunk_id: "chunk-1" })
}

/**
 * A row in every table of the timeline's migration, about the account `fillKnowledge` left: a person as a tracker knows
 * them, an issue with its key as a name, and the claim and the fact that the person owns it.
 */
export function fillTimeline(db: Db): void {
  insert(db, "principal", { id: "principal-1", display_name: "Theo Brandt", is_self: 0, created_at: TIME })
  insert(db, "identity", {
    id: "identity-1",
    account_id: ACCOUNT,
    source: "linear",
    external_id: "user-theo",
    handle: null,
    display_name: "Theo Brandt",
    email_norm: null,
    kind: "person",
    principal_id: "principal-1",
    link_method: "alone",
    pinned: 0,
    first_seen_at: TIME,
    last_seen_at: TIME
  })
  insert(db, "identity_decision", {
    at: TIME,
    identity_id: "identity-1",
    from_principal: "principal-0",
    to_principal: "principal-1",
    action: "merge"
  })
  insert(db, "entity", {
    id: "entity-1",
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: "issue:ENG-101",
    label: "ENG-101",
    created_at: TIME
  })
  insert(db, "alias", {
    target_kind: "entity",
    target_id: "entity-1",
    alias: "ENG-101",
    alias_norm: "eng-101",
    kind: "key",
    origin: "code",
    claim_id: null
  })
  insert(db, "claim", {
    id: "claim-1",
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
    derivation_id: "derivation-1"
  })
  insert(db, "extraction_run", {
    derivation_id: "derivation-2",
    account_id: ACCOUNT,
    source: "slack",
    unit_key: "thread:m1",
    model: "made-up-model",
    prompt_version: "made-up-prompt-1",
    proposed: 1,
    kept: 0,
    at: TIME
  })
  insert(db, "fact", {
    episode_id: "episode-1",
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
    retract_reason: null
  })
  insert(db, "fact_claim", { fact_id: 1, claim_id: "claim-1", role: "basis" })
}

/** Stores one row, naming its columns, so that a test says what a table held under the schema it was filled at. */
export function insert(db: Db, table: string, row: Row): void {
  const columns = Object.keys(row)
  db.run(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row))
}

/** Whether a column takes a value, tried on every row the table has: false when the column's check refuses it. */
export function takes(db: Db, table: string, column: string, value: SqlValue): boolean {
  try {
    db.run(`UPDATE ${table} SET ${column} = ?`, value)
    return true
  } catch (err) {
    if (err instanceof Error && err.message.includes("CHECK constraint failed")) return false
    throw err
  }
}

/** Every row of each of the tables, to compare what a migration found with what it left. */
export function rowsOf(db: Db, tables: string[]): Record<string, unknown[]> {
  return Object.fromEntries(tables.map((table) => [table, db.all(`SELECT * FROM ${table} ORDER BY ${rowOrder(db, table)}`)]))
}

// A table that keeps no row ids is read in the order of its key.
function rowOrder(db: Db, table: string): string {
  const keyed = db.get<{ wr: number }>("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?", table)?.wr === 1
  if (!keyed) return "rowid"
  const key = db.all<{ name: string }>("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", table)
  return key.map((column) => column.name).join(", ")
}

/** The names of the database's own tables, without those the full-text indexes and the engine keep for themselves. */
export function tableNames(db: Db): string[] {
  return db
    .all<{ name: string }>(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'chunk_fts%' AND name NOT LIKE 'alias_tri%' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    )
    .map((row) => row.name)
}

/** The names of the tables that are strict: those that refuse a value of another type than their column's. */
export function strictTableNames(db: Db): string[] {
  return db
    .all<{ name: string }>("SELECT name FROM pragma_table_list WHERE strict = 1 AND schema = 'main' ORDER BY name")
    .map((row) => row.name)
}
