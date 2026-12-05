import { KurokoError } from "../platform/errors"
import type { Db } from "./database"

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

export function readAccount(db: Db, id: string): SourceAccount | undefined {
  const row = db.get<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM source_account WHERE id = ?`, id)
  return row === undefined ? undefined : toAccount(row)
}

/** Every account, oldest first. */
export function listAccounts(db: Db): SourceAccount[] {
  return db.all<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM source_account ORDER BY created_at, id`).map(toAccount)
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

/** Deletes an account with its streams and failures. Its events must be gone already: the log refers to the account. */
export function deleteAccount(db: Db, id: string): void {
  db.run("DELETE FROM sync_stream WHERE account_id = ?", id)
  db.run("DELETE FROM sync_failure WHERE account_id = ?", id)
  db.run("DELETE FROM source_account WHERE id = ?", id)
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

/** Records a run that read its stream to the window's end, and clears the error of an earlier run. */
export function markStreamOk(db: Db, { accountId, stream }: StreamRef, run: { windowEnd: string; at: string }): void {
  db.run(
    `INSERT INTO sync_stream (account_id, stream, window_end, last_ok_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (account_id, stream) DO UPDATE SET
       window_end = excluded.window_end, last_ok_at = excluded.last_ok_at, last_error = NULL, updated_at = excluded.updated_at`,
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

function toAccount({ configJson, ...account }: AccountRow): SourceAccount {
  return { ...account, config: JSON.parse(configJson) }
}

function toStreamState({ cursorJson, ...state }: StreamRow): StreamState {
  return { ...state, cursor: cursorJson === null ? null : JSON.parse(cursorJson) }
}
