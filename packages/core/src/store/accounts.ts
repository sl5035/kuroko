import { z } from "zod"
import { KurokoError } from "../platform/errors"
import type { Db } from "./database"
import type { Visibility } from "./events"
import { removeVectors } from "./vectors"

export type AccountStatus = "connected" | "paused" | "error" | "disconnected"

/** One connection to a source. Its keys are never part of it: they stay in the vault. */
export interface SourceAccount {
  id: string
  source: string
  label: string
  /** What the connector reads, such as the channels or folders chosen; any JSON value. */
  config: unknown
  status: AccountStatus
  createdAt: string
}

/** Something an account can be set to read, as a check of its credential offered it: a team, a repository, a channel. */
export interface OfferedContainer {
  id: string
  name: string
  visibility: Visibility
}

/** What a source said of an account's credential when it was asked. */
export interface CheckAnswer {
  /** What is wrong with the credential; null when the check passed. */
  problem: "auth_failed" | "forbidden" | null
  /** The permissions the credential lacks, in the source's own names: never logged. */
  missing: string[]
  containers: OfferedContainer[]
  /** When the credential stops working, where the source says. */
  expiresAt: string | null
}

/** The code a check is stored under when the credential acts as someone else than the account does. */
export const OTHER_IDENTITY = "other_identity"

/** The last check of an account's credential. */
export interface AccountCheck {
  /** When it ended. */
  at: string
  /** Why it could not be made, as a short code; null when the source answered it. */
  error: string | null
  /** What the source last said, at this check or an earlier one; null until it has answered one. */
  answer: CheckAnswer | null
}

/** Names who a credential acts as: their id in the form of a person's id, and the name to show. */
export interface AccountIdentity {
  ref: string
  name: string
}

/** How an account stands beside what it reads: who runs it, whether it is set up, who it acts as and what its checks said. */
export interface AccountState {
  /** Whether the core connected the account itself and so runs it: the meetings' own account and a loaded workspace are not. */
  managed: boolean
  /** Whether what the account reads has been chosen. */
  configured: boolean
  /** The streams the account's configuration reads, as its connector named them when that was chosen; none until then. */
  streams: string[]
  /** Who the first check that named anyone named: no later check replaces it. */
  identity: AccountIdentity | null
  check: AccountCheck | null
}

/** An account that is in use: its removal has not been asked for. */
export interface AccountInUse extends SourceAccount {
  status: Exclude<AccountStatus, "disconnected">
}

/** Names one stream of an account: a channel, a repository, a calendar. */
export interface StreamRef {
  accountId: string
  stream: string
}

export interface StreamState {
  /** Where the connector resumes; null until a batch has been stored. */
  cursor: unknown
  windowEnd: string | null
  lastOkAt: string | null
  lastError: string | null
  updatedAt: string
}

/** Names one item of a stream that could not be turned into an event. */
export interface FailureRef extends StreamRef {
  source: string
  kind: string
  objectId: string
}

/** What names a failing item within its stream. */
export type FailedItem = Pick<FailureRef, "source" | "kind" | "objectId">

/** How an item that could not be read stands: how often it has failed, and whether it is set aside. */
export interface FailureCount {
  attempts: number
  /** Until when the item is set aside; null while every run still reads it, and once it is given up. */
  nextAt: string | null
}

/** A table that holds rows of an account. */
export type AccountTable = keyof typeof CONTENT_OF

/** The most a bounded delete may take: so many rows, and of a table whose rows hold content, so many bytes of it. */
export interface RowLimit {
  rows: number
  bytes?: number
}

/** How much the store holds for one account. */
export interface AccountCounts {
  /** Events in the log, every version of every object. */
  events: number
  chunks: number
  /** Items that could not be turned into events, and have not been since. */
  failures: number
}

interface AccountRow extends Omit<SourceAccount, "config"> {
  configJson: string
}

interface StreamRow extends Omit<StreamState, "cursor"> {
  cursorJson: string | null
}

interface StateRow {
  managed: number
  configured: number
  streamsJson: string | null
  identityRef: string | null
  identityName: string | null
  checkedAt: string | null
  checkError: string | null
  checkProblem: CheckAnswer["problem"]
  checkExpiresAt: string | null
  checkJson: string | null
}

const STREAMS_SCHEMA = z.array(z.string())
// What `check_json` holds of an answered check: the rest of the answer has columns of its own.
const CHECK_SCHEMA = z.strictObject({
  missing: z.array(z.string()),
  containers: z.array(z.strictObject({ id: z.string(), name: z.string(), visibility: z.enum(["public", "private", "dm"]) }))
})

// The tables an account's rows lie in, each with the column that holds content, which is what makes a row of it costly to delete.
const CONTENT_OF = {
  chunk: "text",
  document_line: null,
  document_line_seen: null,
  answer_object: null,
  object_head: null,
  source_event: "payload_json",
  sweep: null,
  sweep_item: null,
  sync_failure: null,
  sync_limit: null,
  sync_stream: null
} as const
const ACCOUNT_COLUMNS = "id, source, label, config_json AS configJson, status, created_at AS createdAt"
const STREAM_COLUMNS =
  "cursor_json AS cursorJson, window_end AS windowEnd, last_ok_at AS lastOkAt, last_error AS lastError, updated_at AS updatedAt"

export function insertAccount(db: Db, account: SourceAccount): void {
  db.run(
    "INSERT INTO source_account (id, source, label, config_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    account.id,
    account.source,
    account.label,
    JSON.stringify(account.config),
    account.status,
    account.createdAt
  )
}

/** Stores an account the core connects itself, and so runs: what it reads is still to be chosen. */
export function insertManagedAccount(db: Db, account: SourceAccount): void {
  db.transaction(() => {
    insertAccount(db, account)
    db.run("UPDATE source_account SET managed = 1 WHERE id = ?", account.id)
  })
}

/** How an account stands, or undefined for one that is not there. */
export function readAccountState(db: Db, id: string): AccountState | undefined {
  const row = db.get<StateRow>(
    `SELECT managed, configured, streams_json AS streamsJson, identity_ref AS identityRef, identity_name AS identityName,
       checked_at AS checkedAt, check_error AS checkError, check_problem AS checkProblem, check_expires_at AS checkExpiresAt,
       check_json AS checkJson
     FROM source_account WHERE id = ?`,
    id
  )
  if (row === undefined) return undefined
  const offered = row.checkJson === null ? null : CHECK_SCHEMA.parse(JSON.parse(row.checkJson))
  const answer = offered === null ? null : { problem: row.checkProblem, ...offered, expiresAt: row.checkExpiresAt }
  return {
    managed: row.managed === 1,
    configured: row.configured === 1,
    streams: row.streamsJson === null ? [] : STREAMS_SCHEMA.parse(JSON.parse(row.streamsJson)),
    identity: row.identityRef === null ? null : { ref: row.identityRef, name: row.identityName ?? row.identityRef },
    check: row.checkedAt === null ? null : { at: row.checkedAt, error: row.checkError, answer }
  }
}

/**
 * Stores what an account reads with the streams that makes, and that it has been chosen, and says whether it did: not for
 * an account that is gone or on its way out.
 */
export function saveAccountConfig(db: Db, id: string, config: unknown, streams: readonly string[]): boolean {
  const stored = db.run(
    "UPDATE source_account SET config_json = ?, streams_json = ?, configured = 1 WHERE id = ? AND status <> 'disconnected'",
    JSON.stringify(config),
    JSON.stringify(streams),
    id
  )
  return stored.changes === 1
}

/** Has an account rest or be read again, and says whether it did: one that is gone or on its way out is never brought back. */
export function setAccountPaused(db: Db, id: string, paused: boolean): boolean {
  const status: AccountStatus = paused ? "paused" : "connected"
  return db.run("UPDATE source_account SET status = ? WHERE id = ? AND status <> 'disconnected'", status, id).changes === 1
}

/**
 * Stores what a source answered a check with, and says whether it did: not for an account that is gone or on its way out.
 * The identity is kept only while the account has none, and its name only for the identity the account has.
 */
export function saveCheckAnswer(db: Db, id: string, check: { at: string; answer: CheckAnswer; identity: AccountIdentity | null }): boolean {
  const { at, answer, identity } = check
  const stored = db.run(
    `UPDATE source_account SET checked_at = ?1, check_error = NULL, check_problem = ?2, check_expires_at = ?3, check_json = ?4,
       identity_name = CASE WHEN ?5 IS NOT NULL AND (identity_ref IS NULL OR identity_ref = ?5) THEN ?6 ELSE identity_name END,
       identity_ref = coalesce(identity_ref, ?5)
     WHERE id = ?7 AND status <> 'disconnected'`,
    at,
    answer.problem,
    answer.expiresAt,
    JSON.stringify({ missing: answer.missing, containers: answer.containers }),
    identity?.ref ?? null,
    identity?.name ?? null,
    id
  )
  return stored.changes === 1
}

/**
 * Stores that a check could not be made and why, as a short code, and says whether it did; what the source last answered stays.
 * A credential recorded as acting as somebody else stays so recorded: only an answer of the source ends that.
 */
export function saveCheckError(db: Db, id: string, failed: { error: string; at: string }): boolean {
  const stored = db.run(
    `UPDATE source_account SET checked_at = ?, check_error = CASE WHEN check_error = ? THEN check_error ELSE ? END
     WHERE id = ? AND status <> 'disconnected'`,
    failed.at,
    OTHER_IDENTITY,
    failed.error,
    id
  )
  return stored.changes === 1
}

export function readAccount(db: Db, id: string): SourceAccount | undefined {
  const row = db.get<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM source_account WHERE id = ?`, id)
  return row === undefined ? undefined : toAccount(row)
}

/** Every account that is in use, oldest first: one whose removal was asked for is on its way out, and is left out. */
export function listAccounts(db: Db): AccountInUse[] {
  return db
    .all<AccountRow & Pick<AccountInUse, "status">>(
      `SELECT ${ACCOUNT_COLUMNS} FROM source_account WHERE status <> 'disconnected' ORDER BY created_at, id`
    )
    .map(toAccount)
}

/** The ids of the accounts whose removal was asked for and is not finished. */
export function listRemovals(db: Db): string[] {
  return db.all<{ id: string }>("SELECT id FROM source_account WHERE status = 'disconnected' ORDER BY id").map((account) => account.id)
}

/** Whether an account's removal was asked for and is not finished: such an account is searched, loaded into and derived no more. */
export function isBeingRemoved(db: Db, id: string): boolean {
  return db.get("SELECT 1 AS found FROM source_account WHERE id = ? AND status = 'disconnected'", id) !== undefined
}

export function countAccountRows(db: Db, accountId: string): AccountCounts {
  const counts = db.get<AccountCounts>(
    `SELECT (SELECT count(*) FROM source_event WHERE account_id = ?) AS events,
       (SELECT count(*) FROM chunk WHERE account_id = ?) AS chunks,
       (SELECT count(*) FROM sync_failure WHERE account_id = ?) AS failures`,
    accountId,
    accountId,
    accountId
  )
  if (counts === undefined) throw new KurokoError("counting an account's rows returned no row")
  return counts
}

export function setAccountStatus(db: Db, id: string, status: AccountStatus): void {
  db.run("UPDATE source_account SET status = ? WHERE id = ?", status, id)
}

/**
 * Deletes some of the rows a table holds for an account, and returns how many: at most `rows`, and where rows hold content,
 * the first and then only as many as keep that content within `bytes`. The log gives its rows up only for a disconnected account.
 */
export function deleteAccountRows(
  db: Db,
  accountId: string,
  table: AccountTable,
  { rows, bytes }: RowLimit,
  /** Told the id of each answer that lost what it said, which only the rows of `answer_object` take with them. */
  onAnswerErased: (answerId: string) => void = () => {}
): number {
  const content = CONTENT_OF[table]
  const weighed = content !== null && bytes !== undefined
  const some = weighed
    ? `SELECT rowid FROM (
         SELECT rowid, bytes, sum(bytes) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
         FROM (SELECT rowid, coalesce(octet_length(${content}), 0) AS bytes FROM ${table} WHERE account_id = ?1 LIMIT ?2)
       ) WHERE before IS NULL OR before + bytes <= ?3`
    : `SELECT rowid FROM ${table} WHERE account_id = ?1 LIMIT ?2`
  const limits = weighed ? [rows, bytes] : [rows]
  if (table === "answer_object") {
    // What an answer copied from the account's objects is the account's content too: it goes as the note of where it came from does.
    return db.transaction(() => {
      const cut = db.all<{ answerId: string }>(
        `DELETE FROM ${table} WHERE rowid IN (${some}) RETURNING answer_id AS answerId`,
        accountId,
        ...limits
      )
      for (const { answerId } of cut) {
        const erased =
          db.run(
            `UPDATE answer SET text = NULL, lines_json = NULL, trail_json = NULL
             WHERE id = ? AND (text IS NOT NULL OR trail_json IS NOT NULL)`,
            answerId
          ).changes === 1
        if (erased) onAnswerErased(answerId)
      }
      return cut.length
    })
  }
  if (table !== "chunk") return db.run(`DELETE FROM ${table} WHERE rowid IN (${some})`, accountId, ...limits).changes
  // A chunk's vectors, and its notes', lie where no cascade reaches, so they go here, with the chunk or not at all.
  return db.transaction(() => {
    const rowids = db.all<{ rowid: number }>(some, accountId, ...limits).map((chunk) => chunk.rowid)
    // Before the chunks: the vectors of their notes are found through the notes, which go with them.
    removeVectors(db, rowids)
    db.run("DELETE FROM chunk WHERE rowid IN (SELECT value FROM json_each(?))", JSON.stringify(rowids))
    return rowids.length
  })
}

/**
 * Deletes an account's own row, and says whether there was one. Everything read through the account must be gone
 * already: the log refers to the account.
 */
export function deleteAccount(db: Db, id: string): boolean {
  return db.run("DELETE FROM source_account WHERE id = ?", id).changes === 1
}

export function readStream(db: Db, { accountId, stream }: StreamRef): StreamState | undefined {
  const row = db.get<StreamRow>(`SELECT ${STREAM_COLUMNS} FROM sync_stream WHERE account_id = ? AND stream = ?`, accountId, stream)
  return row === undefined ? undefined : toStreamState(row)
}

/** The streams of an account that a run has touched, by name, each with where it stands. */
export function listStreams(db: Db, accountId: string): (StreamState & { stream: string })[] {
  return db
    .all<StreamRow & { stream: string }>(
      `SELECT stream, ${STREAM_COLUMNS} FROM sync_stream WHERE account_id = ? ORDER BY stream`,
      accountId
    )
    .map(({ stream, ...row }) => ({ stream, ...toStreamState(row) }))
}

/** Stores where a stream's connector resumes; ingest calls it in the transaction that stores the events before that point. */
export function saveCursor(db: Db, { accountId, stream }: StreamRef, saved: { cursor: unknown; windowEnd: string; at: string }): void {
  db.run(
    `INSERT INTO sync_stream (account_id, stream, cursor_json, window_end, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET
       cursor_json = excluded.cursor_json, window_end = excluded.window_end, updated_at = excluded.updated_at`,
    accountId,
    stream,
    JSON.stringify(saved.cursor),
    saved.windowEnd,
    saved.at
  )
}

/**
 * Has a stream that was read before read again from its start: its cursor is cleared, and what the read that follows
 * stores is to be marked as reconciling. A stream no run has touched is left alone: its first read starts there anyway.
 */
export function restartStream(db: Db, { accountId, stream }: StreamRef, at: string): void {
  db.run(
    "UPDATE sync_stream SET cursor_json = NULL, reconcile = 1, updated_at = ? WHERE account_id = ? AND stream = ?",
    at,
    accountId,
    stream
  )
}

/** Records a run that read its stream to the window's end, and clears the error of an earlier run and the block of a refused one. */
export function markStreamOk(db: Db, { accountId, stream }: StreamRef, run: { windowEnd: string; at: string }): void {
  db.run(
    `INSERT INTO sync_stream (account_id, stream, window_end, last_ok_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET
       window_end = excluded.window_end, last_ok_at = excluded.last_ok_at, last_error = NULL, blocked_by = NULL,
       updated_at = excluded.updated_at`,
    accountId,
    stream,
    run.windowEnd,
    run.at,
    run.at
  )
}

/** Records why a run stopped, as a short code; the cursor stays where the last stored batch left it. */
export function markStreamError(db: Db, { accountId, stream }: StreamRef, failed: { error: string; at: string }): void {
  db.run(
    `INSERT INTO sync_stream (account_id, stream, last_error, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET last_error = excluded.last_error, updated_at = excluded.updated_at`,
    accountId,
    stream,
    failed.error,
    failed.at
  )
}

/** How often an item has failed so far and when its next try is planned, or undefined for one that is not failing. */
export function readFailure(db: Db, { accountId, stream, source, kind, objectId }: FailureRef): FailureCount | undefined {
  return db.get<FailureCount>(
    `SELECT attempts, next_at AS nextAt FROM sync_failure
     WHERE account_id = ? AND stream = ? AND source = ? AND kind = ? AND object_id = ?`,
    accountId,
    stream,
    source,
    kind,
    objectId
  )
}

/**
 * The items a stream is recorded as failing with, in the order of source, kind and id: at most `limit` of them, those
 * that follow `after` when it is given. No failure has three empty names, so a page after nothing begins with the first.
 */
export function listFailures(db: Db, { accountId, stream }: StreamRef, page: { after?: FailedItem; limit: number }): FailedItem[] {
  return db.all<FailedItem>(
    `SELECT source, kind, object_id AS objectId FROM sync_failure
     WHERE account_id = ? AND stream = ? AND (source, kind, object_id) > (?, ?, ?) ORDER BY source, kind, object_id LIMIT ?`,
    accountId,
    stream,
    page.after?.source ?? "",
    page.after?.kind ?? "",
    page.after?.objectId ?? "",
    page.limit
  )
}

/**
 * The items of a stream that are set aside and whose time has come, the longest due first: at most `limit` of them, each
 * of `source` and of one of `kinds`, which is what can be asked for by id.
 */
export function dueFailures(
  db: Db,
  { accountId, stream }: StreamRef,
  due: { source: string; kinds: readonly string[]; now: string; limit: number }
): FailedItem[] {
  if (due.kinds.length === 0) return []
  return db.all<FailedItem>(
    `SELECT source, kind, object_id AS objectId FROM sync_failure
     WHERE account_id = ? AND stream = ? AND next_at <= ? AND source = ? AND kind IN (${due.kinds.map(() => "?").join(", ")})
     ORDER BY next_at, object_id LIMIT ?`,
    accountId,
    stream,
    due.now,
    due.source,
    ...due.kinds,
    due.limit
  )
}

/** The earliest time planned for an item of a stream that is set aside, of `source` and of one of `kinds`; undefined when none is. */
export function nextFailureAt(
  db: Db,
  { accountId, stream }: StreamRef,
  asked: { source: string; kinds: readonly string[] }
): string | undefined {
  if (asked.kinds.length === 0) return undefined
  const row = db.get<{ nextAt: string | null }>(
    `SELECT min(next_at) AS nextAt FROM sync_failure
     WHERE account_id = ? AND stream = ? AND next_at IS NOT NULL AND source = ? AND kind IN (${asked.kinds.map(() => "?").join(", ")})`,
    accountId,
    stream,
    asked.source,
    ...asked.kinds
  )
  return row?.nextAt ?? undefined
}

/**
 * Plans no further try for the items of a stream that are set aside and can never be asked for by id: those of another
 * source than `source`, and those of none of `kinds`. Returns how many there were.
 */
export function giveUpFailures(db: Db, { accountId, stream }: StreamRef, asked: { source: string; kinds: readonly string[] }): number {
  return db.run(
    `UPDATE sync_failure SET next_at = NULL
     WHERE account_id = ? AND stream = ? AND next_at IS NOT NULL
       AND (source <> ? OR kind NOT IN (${asked.kinds.map(() => "?").join(", ")}))`,
    accountId,
    stream,
    asked.source,
    ...asked.kinds
  ).changes
}

/** Forgets an item's failures, for one that has been read after all. */
export function clearFailure(db: Db, { accountId, stream, source, kind, objectId }: FailureRef): void {
  db.run(
    "DELETE FROM sync_failure WHERE account_id = ? AND stream = ? AND source = ? AND kind = ? AND object_id = ?",
    accountId,
    stream,
    source,
    kind,
    objectId
  )
}

/** Stores an item's latest failure; the time of its first one is kept. */
export function saveFailure(
  db: Db,
  { accountId, stream, source, kind, objectId }: FailureRef,
  failure: { reason: string; attempts: number; at: string; nextAt: string | null }
): void {
  db.run(
    `INSERT INTO sync_failure (account_id, stream, source, kind, object_id, reason, attempts, first_at, last_at, next_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, stream, source, kind, object_id) DO UPDATE SET
       reason = excluded.reason, attempts = excluded.attempts, last_at = excluded.last_at, next_at = excluded.next_at`,
    accountId,
    stream,
    source,
    kind,
    objectId,
    failure.reason,
    failure.attempts,
    failure.at,
    failure.at,
    failure.nextAt
  )
}

function toAccount<Row extends AccountRow>({ configJson, ...account }: Row): Omit<Row, "configJson"> & Pick<SourceAccount, "config"> {
  return { ...account, config: JSON.parse(configJson) }
}

function toStreamState({ cursorJson, ...state }: StreamRow): StreamState {
  return { ...state, cursor: cursorJson === null ? null : JSON.parse(cursorJson) }
}
