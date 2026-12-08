import { KurokoError } from "../platform/errors"
import { countAccountRows, type AccountStatus, type CheckAnswer } from "./accounts"
import type { Db } from "./database"
import type { JobStatus } from "./jobs"
import type { MeetingChannel } from "./meetings"
import { schemaVersion } from "./migrate"
import type { ModelCallOutcome } from "./modelCalls"
import { limitedUntil, setAsideCounts } from "./streamRuns"

// The middle and the 95th percentile of a set of durations in milliseconds, each a value of the set.
interface Spread {
  p50: number
  p95: number
}

// The members of the core's diagnostics report that are read from the store: counts, sizes, times and codes, and nothing a
// source, a meeting or a person said.
interface Report {
  store: { schemaVersion: number; databaseBytes: number; logBytes: number; freePages: number; rows: Record<string, number> }
  jobs: { kind: string; status: Exclude<JobStatus, "done">; count: number; oldestRunAt: string | null; errors: Record<string, number> }[]
  accounts: {
    name: string
    source: string
    status: AccountStatus
    managed: boolean
    configured: boolean
    streams: number
    events: number
    chunks: number
    setAside: number
    lastOkAt: string | null
    lastError: string | null
    limitedUntil: string | null
    checkedAt: string | null
    checkProblem: CheckAnswer["problem"]
    checkError: string | null
  }[]
  modelCalls: {
    day: string
    role: string
    provider: string
    model: string
    outcome: ModelCallOutcome
    errorCode: string | null
    calls: number
    firstTokenMs: Spread | null
    totalMs: Spread
  }[]
  speech: { day: string; provider: string; channel: MeetingChannel; streams: number; openMs: number; audioMs: number; keyterms: number }[]
}

type ModelCallGroup = Omit<Report["modelCalls"][number], "calls" | "firstTokenMs" | "totalMs">

interface AccountRow extends Pick<Report["accounts"][number], "source" | "status" | "checkedAt" | "checkProblem" | "checkError"> {
  id: string
  managed: number
  configured: number
}

// The form the report gives a code or a name in: a single one of another form would fail the whole report, so it is counted as other.
const PLAIN_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
// What a code or a name of another form is counted as.
const OTHER = "other"

/** The value at the share `q` of sorted values, by the nearest rank: the ceil(q × n)-th, the first for q = 0. */
export function nearestRank(sorted: readonly number[], q: number): number {
  const value = sorted[Math.max(1, Math.ceil(q * sorted.length)) - 1]
  if (value === undefined) throw new KurokoError(`there is no value at the share ${q} of ${sorted.length} values`)
  return value
}

/** The database's schema version, its size and free pages as SQLite counts them, and how many rows each of its tables holds. */
export function databaseFacts(db: Db): Omit<Report["store"], "logBytes"> {
  const pages = db.get<{ databaseBytes: number; freePages: number }>(
    `SELECT page_count * page_size AS databaseBytes, freelist_count AS freePages
     FROM pragma_page_count(), pragma_page_size(), pragma_freelist_count()`
  )
  if (pages === undefined) throw new KurokoError("PRAGMA page_count, page_size and freelist_count returned no row")
  // A virtual table keeps its rows in tables of its own, which are counted in its place.
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name")
  const rows = byCode(tables.map(({ name }) => [name, rowsOf(db, name)]))
  return { schemaVersion: schemaVersion(db), databaseBytes: pages.databaseBytes, freePages: pages.freePages, rows }
}

/** The jobs that are not done, by kind and status, with when the pending one due first was due and the codes the failed ones ended on. */
export function jobFacts(db: Db): Report["jobs"] {
  const failed = db.all<{ kind: string; error: string | null; jobs: number }>(
    "SELECT kind, last_error AS error, count(*) AS jobs FROM job WHERE status = 'failed' GROUP BY kind, last_error"
  )
  return db
    .all<Omit<Report["jobs"][number], "errors">>(
      `SELECT kind, status, count(*) AS count, CASE WHEN status = 'pending' THEN min(run_at) END AS oldestRunAt
       FROM job WHERE status <> 'done' GROUP BY kind, status ORDER BY kind, status`
    )
    .map((group) => {
      const ended = group.status === "failed" ? failed.filter(({ kind }) => kind === group.kind) : []
      return { ...group, errors: byCode(ended.map(({ error, jobs }) => [error, jobs])) }
    })
}

/**
 * Every account, those on their way out among them, oldest first and named by its source and its place among that source's:
 * never by its label, nor by who it acts as, what a check offered, what it reads or where its streams resume.
 */
export function accountFacts(db: Db, now: string): Report["accounts"] {
  const accounts = db.all<AccountRow>(
    `SELECT id, source, status, managed, configured, checked_at AS checkedAt, check_problem AS checkProblem, check_error AS checkError
     FROM source_account ORDER BY created_at, id`
  )
  const places = new Map<string, number>()
  return accounts.map(({ id, source, status, managed, configured, checkedAt, checkProblem, checkError }) => {
    const place = (places.get(source) ?? 0) + 1
    places.set(source, place)
    const { events, chunks } = countAccountRows(db, id)
    const { streams, lastOkAt, lastError } = streamFacts(db, id)
    return {
      name: `${source} ${place}`,
      source,
      status,
      managed: managed === 1,
      configured: configured === 1,
      streams,
      events,
      chunks,
      setAside: [...setAsideCounts(db, id).values()].reduce((sum, held) => sum + held, 0),
      lastOkAt,
      lastError: lastError === null ? null : plainCode(lastError),
      limitedUntil: limitedUntil(db, id, now),
      checkedAt,
      checkProblem,
      checkError: checkError === null ? null : plainCode(checkError)
    }
  })
}

/**
 * The model calls made at `since` or later, by day, role, provider, model, outcome and code, with the middle and the 95th
 * percentile of their times: to the first token, of those calls that had one, and in all.
 */
export function modelCallFacts(db: Db, since: string): Report["modelCalls"] {
  const groups = new Map<string, { group: ModelCallGroup; firstTokenMs: number[]; totalMs: number[] }>()
  const calls = db.all<ModelCallGroup & { firstTokenMs: number | null; totalMs: number }>(
    `SELECT substr(at, 1, 10) AS day, role, provider, model, outcome, error_code AS errorCode, first_token_ms AS firstTokenMs,
       total_ms AS totalMs
     FROM model_call WHERE at >= ? ORDER BY day, role, provider, model, outcome, errorCode`,
    since
  )
  for (const { day, role, provider, model, outcome, errorCode, firstTokenMs, totalMs } of calls) {
    const group = { day, role, provider, model, outcome, errorCode: errorCode === null ? null : plainCode(errorCode) }
    // Two codes of another form are both counted as other, so the calls are grouped once their codes are.
    const key = JSON.stringify([day, role, provider, model, outcome, group.errorCode])
    const times = groups.get(key) ?? { group, firstTokenMs: [], totalMs: [] }
    groups.set(key, times)
    if (firstTokenMs !== null) times.firstTokenMs.push(firstTokenMs)
    times.totalMs.push(totalMs)
  }
  return [...groups.values()].map(({ group, firstTokenMs, totalMs }) => ({
    ...group,
    calls: totalMs.length,
    firstTokenMs: firstTokenMs.length === 0 ? null : spreadOf(firstTokenMs),
    totalMs: spreadOf(totalMs)
  }))
}

/** The speech-to-text streams opened at `since` or later, by day, provider and channel, with how many were given key terms. */
export function speechFacts(db: Db, since: string): Report["speech"] {
  return db.all<Report["speech"][number]>(
    `SELECT substr(opened_at, 1, 10) AS day, provider, channel, count(*) AS streams, sum(open_ms) AS openMs, sum(audio_ms) AS audioMs,
       sum(keyterms) AS keyterms
     FROM stt_usage WHERE opened_at >= ? GROUP BY day, provider, channel ORDER BY day, provider, channel`,
    since
  )
}

function rowsOf(db: Db, table: string): number {
  const counted = db.get<{ rows: number }>(`SELECT count(*) AS rows FROM "${table.replaceAll('"', '""')}"`)
  if (counted === undefined) throw new KurokoError("counting the rows of a table returned no row")
  return counted.rows
}

/** How many streams of an account a run has touched, when one last read to its window's end, and the error of the one that failed last. */
function streamFacts(db: Db, accountId: string): Pick<Report["accounts"][number], "streams" | "lastOkAt" | "lastError"> {
  // A stream's cursor is never read: it can quote what the source holds.
  const found = db.get<Pick<Report["accounts"][number], "streams" | "lastOkAt" | "lastError">>(
    `SELECT count(*) AS streams, max(last_ok_at) AS lastOkAt,
       (SELECT last_error FROM sync_stream WHERE account_id = ?1 AND last_error IS NOT NULL ORDER BY updated_at DESC, stream LIMIT 1)
         AS lastError
     FROM sync_stream WHERE account_id = ?1`,
    accountId
  )
  if (found === undefined) throw new KurokoError("counting an account's streams returned no row")
  return found
}

/** Adds counts up by their code, one of another form, or none, as other. */
function byCode(counts: readonly (readonly [string | null, number])[]): Record<string, number> {
  const summed = new Map<string, number>()
  for (const [code, count] of counts) {
    const kept = code === null ? OTHER : plainCode(code)
    summed.set(kept, (summed.get(kept) ?? 0) + count)
  }
  return Object.fromEntries(summed)
}

function plainCode(code: string): string {
  return PLAIN_CODE.test(code) ? code : OTHER
}

function spreadOf(durations: readonly number[]): Spread {
  const sorted = durations.toSorted((a, b) => a - b)
  return { p50: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95) }
}
