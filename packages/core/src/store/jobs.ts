import type { Db } from "./database"

export type JobStatus = "pending" | "running" | "done" | "failed"

/** One piece of background work. At most one job per kind and key is open, that is, pending or running. */
export interface Job {
  id: string
  kind: string
  key: string
  /** What the job's handler is given; any JSON value. */
  payload: unknown
  status: JobStatus
  attempts: number
  runAt: string
  /** Until when its runner holds it. One still held after that belonged to a process that died. */
  lockedUntil: string | null
  lastError: string | null
  /** When the job was asked for; for one asked for again while it ran, when that was. */
  createdAt: string
  updatedAt: string
}

interface JobRow extends Omit<Job, "payload"> {
  payloadJson: string
}

// Later than any time a job can be due at.
const LAST_MOMENT = "9999-12-31T23:59:59.999Z"
const JOB_COLUMNS = `id, kind, key, payload_json AS payloadJson, status, attempts, run_at AS runAt, locked_until AS lockedUntil,
  last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt`

/** The pending or running job for a kind and key. */
export function openJob(db: Db, kind: string, key: string): Job | undefined {
  const row = db.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM job WHERE kind = ? AND key = ? AND status IN ('pending', 'running')`, kind, key)
  return row === undefined ? undefined : toJob(row)
}

export function insertJob(db: Db, job: { id: string; kind: string; key: string; payload: unknown; runAt: string; at: string }): void {
  db.run(
    "INSERT INTO job (id, kind, key, payload_json, status, run_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
    job.id,
    job.kind,
    job.key,
    JSON.stringify(job.payload),
    job.runAt,
    job.at,
    job.at
  )
}

/**
 * Makes a running job pending from `runAt`, as one asked for at `at`. It stays held by its runner, and runs again once
 * that lets go.
 */
export function requeueJob(db: Db, id: string, change: { runAt: string; at: string }): void {
  db.run(
    "UPDATE job SET status = 'pending', run_at = ?, created_at = ?, updated_at = ? WHERE id = ?",
    change.runAt,
    change.at,
    change.at,
    id
  )
}

/** Changes the time from which a pending job may run. */
export function rescheduleJob(db: Db, id: string, change: { runAt: string; at: string }): void {
  db.run("UPDATE job SET run_at = ?, updated_at = ? WHERE id = ?", change.runAt, change.at, id)
}

/**
 * The open jobs of the given kinds that nobody holds and whose time has come, oldest first.
 * `ignoreDelays` takes them whatever their time; a job held by a runner is left to it either way.
 */
export function dueJobs(db: Db, due: { kinds: string[]; now: string; ignoreDelays: boolean; limit: number }): Job[] {
  if (due.kinds.length === 0) return []
  const ofStatus = (status: JobStatus): string =>
    `SELECT ${JOB_COLUMNS} FROM job
     WHERE status = '${status}' AND run_at <= ? AND kind IN (${due.kinds.map(() => "?").join(", ")})
       AND (locked_until IS NULL OR locked_until <= ?)`
  const conditions = [due.ignoreDelays ? LAST_MOMENT : due.now, ...due.kinds, due.now]
  // Each status is read in the order of its index and the two are merged: asked for together, every open job is sorted on each call.
  return db
    .all<JobRow>(
      `SELECT * FROM (${ofStatus("pending")} UNION ALL ${ofStatus("running")}) ORDER BY runAt LIMIT ?`,
      ...conditions,
      ...conditions,
      due.limit
    )
    .map(toJob)
}

/**
 * What `dueJobs` answers, found by kind and not by time: no job of another kind is read on the way. For a few kinds that
 * hold a handful of jobs each, in a queue where other kinds may hold many thousands that are due.
 */
export function dueJobsOfKinds(db: Db, due: { kinds: string[]; now: string; ignoreDelays: boolean; limit: number }): Job[] {
  if (due.kinds.length === 0) return []
  return db
    .all<JobRow>(
      // The index is named: left to choose, SQLite walks every due job in the order of its time and looks at each one's kind.
      `SELECT ${JOB_COLUMNS} FROM job INDEXED BY job_one_open_per_key
       WHERE kind IN (${due.kinds.map(() => "?").join(", ")}) AND status IN ('pending', 'running')
         AND run_at <= ? AND (locked_until IS NULL OR locked_until <= ?)
       ORDER BY run_at LIMIT ?`,
      ...due.kinds,
      due.ignoreDelays ? LAST_MOMENT : due.now,
      due.now,
      due.limit
    )
    .map(toJob)
}

/** Takes hold of an open job until `until`, and says whether it did: false when it is gone or another runner holds it. */
export function leaseJob(db: Db, id: string, lease: { until: string; at: string }): boolean {
  const taken = db.run(
    `UPDATE job SET status = 'running', locked_until = ?, updated_at = ?
     WHERE id = ? AND status IN ('pending', 'running') AND (locked_until IS NULL OR locked_until <= ?)`,
    lease.until,
    lease.at,
    id,
    lease.at
  )
  return taken.changes === 1
}

/** Removes a job whose work is done. One that was asked for again while it ran stays: pending, unheld, its failed tries forgotten. */
export function finishJob(db: Db, id: string, at: string): void {
  const removed = db.run("DELETE FROM job WHERE id = ? AND status = 'running'", id)
  // The run ended without a throw: the tries that failed before it are a row that has ended.
  if (removed.changes === 0) db.run("UPDATE job SET locked_until = NULL, attempts = 0, updated_at = ? WHERE id = ?", at, id)
}

/** Deletes every job of a kind and key, whatever its state: for work that is done in the transaction that deletes them. */
export function deleteJobs(db: Db, kind: string, key: string): void {
  db.run("DELETE FROM job WHERE kind = ? AND key = ?", kind, key)
}

/**
 * Deletes every job of the given kinds whose key is the account's id, or begins with it and a colon as the key of a job about one
 * of its streams does, whatever its state, and returns how many. A job whose key is among `keep` stays.
 */
export function deleteAccountJobs(db: Db, kinds: readonly string[], accountId: string, keep: readonly string[] = []): number {
  if (kinds.length === 0) return 0
  const ofStream = `${accountId}:`
  const own = db.all<{ id: string; key: string }>(
    `SELECT id, key FROM job WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND (key = ? OR substr(key, 1, ?) = ?)`,
    ...kinds,
    accountId,
    ofStream.length,
    ofStream
  )
  const kept = new Set(keep)
  const gone = own.filter((job) => !kept.has(job.key))
  for (const { id } of gone) db.run("DELETE FROM job WHERE id = ?", id)
  return gone.length
}

/** Records a failed run and lets go of the job: pending again from `runAt`, or failed for good when `runAt` is null. */
export function recordJobFailure(db: Db, id: string, failure: { attempts: number; error: string; runAt: string | null; at: string }): void {
  db.run(
    `UPDATE job SET status = ?, attempts = ?, last_error = ?, run_at = coalesce(?, run_at), locked_until = NULL, updated_at = ?
     WHERE id = ?`,
    failure.runAt === null ? "failed" : "pending",
    failure.attempts,
    failure.error,
    failure.runAt,
    failure.at,
    id
  )
}

/** How many jobs wait to run, are held by a runner, and have failed for good. */
export function countJobs(db: Db): Record<"pending" | "running" | "failed", number> {
  const counts = { pending: 0, running: 0, failed: 0 }
  for (const { status, jobs } of db.all<{ status: JobStatus; jobs: number }>("SELECT status, count(*) AS jobs FROM job GROUP BY status")) {
    if (status !== "done") counts[status] = jobs
  }
  return counts
}

/**
 * The earliest time at which a pending job of the given kinds may run, whether or not that time has come: its own, or the
 * end of a runner's hold on it when that is later. Undefined when no such job waits.
 */
export function nextRunAt(db: Db, kinds: string[]): string | undefined {
  if (kinds.length === 0) return undefined
  const row = db.get<{ runAt: string | null }>(
    `SELECT min(max(run_at, coalesce(locked_until, run_at))) AS runAt FROM job
     WHERE status = 'pending' AND kind IN (${kinds.map(() => "?").join(", ")})`,
    ...kinds
  )
  return row?.runAt ?? undefined
}

/** When each open job of a kind that is about one of an account's streams may run, by the job's key. */
export function openStreamRunTimes(db: Db, kind: string, accountId: string): Map<string, string> {
  const rows = db.all<{ key: string; runAt: string }>(
    "SELECT key, run_at AS runAt FROM job WHERE kind = ? AND status IN ('pending', 'running') AND key >= ? AND key < ?",
    kind,
    `${accountId}:`,
    // The character after the colon: the range holds every key that begins with the id and a colon, and no other account's.
    `${accountId};`
  )
  return new Map(rows.map(({ key, runAt }) => [key, runAt]))
}

/**
 * Whether a job of the kind is owed a run: one whose time has come, or one that failed and waits to be tried again.
 * A job that waits out a delay it was asked for with is not.
 */
export function hasOwedJob(db: Db, kind: string, now: string): boolean {
  const owed = db.get(
    "SELECT 1 AS found FROM job WHERE kind = ? AND status IN ('pending', 'running') AND (run_at <= ? OR attempts > 0) LIMIT 1",
    kind,
    now
  )
  return owed !== undefined
}

/**
 * Lets go of every job a runner holds, so each may run at once, and returns how many there were. For a start only:
 * the data folder has one owner, so whatever is held then was held by a process that died.
 */
export function releaseJobs(db: Db, at: string): number {
  return db.run(
    "UPDATE job SET status = 'pending', locked_until = NULL, updated_at = ? WHERE status = 'running' OR locked_until IS NOT NULL",
    at
  ).changes
}

function toJob({ payloadJson, ...job }: JobRow): Job {
  return { ...job, payload: JSON.parse(payloadJson) }
}
