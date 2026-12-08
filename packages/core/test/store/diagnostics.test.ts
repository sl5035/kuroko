import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { personRef } from "../../src/connectors/contract"
import { accountFacts, databaseFacts, jobFacts, modelCallFacts, nearestRank, speechFacts } from "../../src/store/diagnostics"
import {
  insertJob,
  insertManagedAccount,
  insertModelCall,
  insertSttUsage,
  leaseJob,
  markStreamError,
  markStreamOk,
  MIGRATIONS,
  recordJobFailure,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveFailure,
  saveLimit,
  setAccountStatus,
  truncateLog,
  writeChunk,
  type Db,
  type ModelCall,
  type SourceAccount,
  type StreamRef,
  type SttUsage
} from "../../src/store/index"
import { chunkOf, openVectorBench, wordIndex } from "../index/support"
import { append, at, message, openBench } from "../ingest/support"

// The form the report keeps a code or a name in.
const PLAIN_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
// The time the report's calls and streams are counted from, and the moment before it.
const SINCE = "2026-12-01T00:00:00.000Z"
const JUST_BEFORE = "2026-11-30T23:59:59.999Z"
const GITHUB = "acct-github"
const CHOSEN = { containers: ["R_1"], since: null, options: {} }

/** An account the core connected itself, of GitHub unless `fields` says otherwise. */
function account(fields: Partial<SourceAccount> = {}): SourceAccount {
  return { id: GITHUB, source: "github", label: "Work", config: CHOSEN, status: "connected", createdAt: at(1), ...fields }
}

/** A call that went well, to a made-up model; `fields` says what is otherwise. */
function call(fields: Partial<ModelCall> = {}): ModelCall {
  return {
    id: "call-a",
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    inputTokens: 1_000,
    cachedTokens: 0,
    outputTokens: 50,
    costUsd: 0.003,
    firstTokenMs: 300,
    totalMs: 900,
    outcome: "ok",
    errorCode: null,
    at: "2026-12-04T09:00:00.000Z",
    purposeRef: null,
    budget: "asked",
    ...fields
  }
}

/** Keeps one call for each set of fields, each under an id of its own. */
function keepCalls(db: Db, ...calls: Partial<ModelCall>[]): void {
  calls.forEach((fields, index) => insertModelCall(db, call({ id: `call-${index + 1}`, ...fields })))
}

/** What the report says of a group of the calls `call` makes: one call, of the times `call` gives, unless `fields` says otherwise. */
function callGroup(fields: Partial<ReturnType<typeof modelCallFacts>[number]> = {}): ReturnType<typeof modelCallFacts>[number] {
  return {
    day: "2026-12-04",
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    outcome: "ok",
    errorCode: null,
    calls: 1,
    firstTokenMs: { p50: 300, p95: 300 },
    totalMs: { p50: 900, p95: 900 },
    ...fields
  }
}

/**
 * Keeps a closed stream for each set of fields, each under an id of its own: a stream of Deepgram's, of the system's sound,
 * unless its fields say otherwise.
 */
function keepStreams(db: Db, ...streams: Partial<SttUsage>[]): void {
  streams.forEach((fields, index) => {
    const stream: SttUsage = {
      id: `stream-${index + 1}`,
      meetingId: null,
      channel: "system",
      provider: "deepgram",
      model: "nova-3",
      openedAt: SINCE,
      openMs: 60_000,
      audioMs: 45_000,
      keyterms: false,
      costUsd: 0.0036,
      closed: true
    }
    insertSttUsage(db, { ...stream, ...fields })
  })
}

/** Keeps a pending job of each kind and key, due at `runAt`, under the id given. */
function queueJobs(db: Db, ...jobs: { id: string; kind: string; key: string; runAt: string }[]): void {
  for (const job of jobs) insertJob(db, { ...job, payload: {}, at: at(0) })
}

/** Has each job fail for good on its code. */
function failForGood(db: Db, ...failures: [id: string, error: string][]): void {
  for (const [id, error] of failures) recordJobFailure(db, id, { attempts: 5, error, runAt: null, at: at(3) })
}

/** How many rows a table holds, counted apart from the report. */
function rowCount(db: Db, table: string): number {
  return db.get<{ rows: number }>(`SELECT count(*) AS rows FROM "${table}"`)?.rows ?? 0
}

describe("nearestRank", () => {
  const ONE_TO_TWENTY = Array.from({ length: 20 }, (_, index) => index + 1)

  test.each<[string, number[], number, number]>([
    ["the one value there is, at the middle", [7], 0.5, 7],
    ["the one value there is, at the 95th percentile", [7], 0.95, 7],
    ["the first of two at the middle", [10, 20], 0.5, 10],
    ["the second of two at the 95th percentile", [10, 20], 0.95, 20],
    ["the 19th of 20 values at the 95th percentile", ONE_TO_TWENTY, 0.95, 19],
    ["the 20th of 21 values at the 95th percentile", [...ONE_TO_TWENTY, 21], 0.95, 20],
    ["the 11th of 11 values at the 95th percentile, the rank 10.45 taken up", ONE_TO_TWENTY.slice(0, 11), 0.95, 11],
    ["the first value at the share 0", [10, 20], 0, 10]
  ])("gives %s", (_case, sorted, q, value) => {
    expect(nearestRank(sorted, q)).toBe(value)
  })

  test("throws for no values, among which no rank lies", () => {
    expect(() => nearestRank([], 0.5)).toThrow("there is no value at the share 0.5 of 0 values")
  })
})

describe("databaseFacts", () => {
  test("gives the schema's version and the database's size and free pages as SQLite counts them, the pages still in the log among them", () => {
    const { db } = openBench()
    truncateLog(db)
    db.exec("CREATE TABLE ballast (text TEXT)")
    // Too long for two to share a page: the table takes a page for each.
    for (let row = 0; row < 50; row += 1) db.run("INSERT INTO ballast VALUES (?)", "x".repeat(4_000))
    const filled = databaseFacts(db)

    db.exec("DROP TABLE ballast")
    const emptied = databaseFacts(db)
    truncateLog(db)

    // Once the log is folded in, the file holds every page that was counted, the free ones among them.
    expect(emptied).toMatchObject({ schemaVersion: MIGRATIONS.length, databaseBytes: fs.statSync(db.file).size })
    expect(emptied.databaseBytes).toBe(filled.databaseBytes)
    expect(emptied.freePages - filled.freePages).toBeGreaterThanOrEqual(50)
  })

  test("counts the rows of each table SQLite keeps pages for by its name: the chunks', a virtual table's own and one named in 64 characters", () => {
    const { db } = openBench()
    writeChunk(db, chunkOf("heron one"))
    writeChunk(db, chunkOf("ibis two"))
    const longest = `t${"a".repeat(63)}`
    db.exec(`CREATE TABLE ${longest} (x)`)
    db.run(`INSERT INTO ${longest} VALUES (1)`)

    const { rows } = databaseFacts(db)

    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name")
    expect(Object.keys(rows)).toEqual(tables.map(({ name }) => name))
    // The full-text index is a virtual table: the table it keeps its sizes in is counted in its place.
    expect(rows).toMatchObject({ chunk: 2, chunk_fts_docsize: 2, source_account: 1, [longest]: 1 })
    expect(rows).not.toHaveProperty("chunk_fts")
  })

  test("counts the rows of a table whose name is of another form under other, together with every other such table's", () => {
    const { db } = openBench()
    const tooLong = `t${"a".repeat(64)}`
    db.exec(`CREATE TABLE ${tooLong} (x)`)
    db.run(`INSERT INTO ${tooLong} VALUES (1), (2)`)
    const first = databaseFacts(db).rows

    db.exec(`CREATE TABLE "say ""hi""" (x)`)
    db.run(`INSERT INTO "say ""hi""" VALUES (1)`)
    const second = databaseFacts(db).rows

    expect(first.other).toBe(2)
    expect(first).not.toHaveProperty(tooLong)
    expect(second.other).toBe(3)
  })

  test("counts the tables of a vector index named after a model's name of 100 characters under other", () => {
    const { db } = openVectorBench()
    wordIndex(db, { model: "m".repeat(100), dimensions: 256 })
    const indexTables = db
      .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 AND name LIKE 'vec_mmm%'")
      .map(({ name }) => name)

    const { rows } = databaseFacts(db)

    expect(indexTables.length).toBeGreaterThan(0)
    expect(Object.keys(rows).filter((name) => !PLAIN_CODE.test(name))).toEqual([])
    expect(rows.other).toBe(indexTables.reduce((sum, table) => sum + rowCount(db, table), 0))
  })
})

describe("jobFacts", () => {
  test("counts the jobs that are not done by kind and status, with when the pending one due first was due", () => {
    const { db } = openBench()
    queueJobs(
      db,
      { id: "job-1", kind: "embed", key: "unit-1", runAt: at(5) },
      { id: "job-2", kind: "embed", key: "unit-2", runAt: at(2) },
      { id: "job-3", kind: "embed", key: "unit-3", runAt: at(1) },
      { id: "job-4", kind: "sync", key: "acct-1:repo", runAt: at(4) },
      { id: "job-5", kind: "sync", key: "acct-2:repo", runAt: at(3) }
    )
    leaseJob(db, "job-3", { until: at(20), at: at(10) })
    // No job is kept once it is done, but the table would take one.
    db.run("UPDATE job SET status = 'done' WHERE id = 'job-5'")

    expect(jobFacts(db)).toEqual([
      { kind: "embed", status: "pending", count: 2, oldestRunAt: at(2), errors: {} },
      { kind: "embed", status: "running", count: 1, oldestRunAt: null, errors: {} },
      { kind: "sync", status: "pending", count: 1, oldestRunAt: at(4), errors: {} }
    ])
  })

  test("counts the failed ones of each kind by the code they ended on, one of another form as other", () => {
    const { db } = openBench()
    queueJobs(
      db,
      { id: "job-1", kind: "check", key: "acct-1", runAt: at(1) },
      { id: "job-2", kind: "check", key: "acct-2", runAt: at(1) },
      { id: "job-3", kind: "check", key: "acct-3", runAt: at(1) },
      { id: "job-4", kind: "check", key: "acct-4", runAt: at(1) },
      { id: "job-5", kind: "sync", key: "acct-1:repo", runAt: at(1) }
    )
    failForGood(db, ["job-1", "auth_failed"], ["job-2", "auth_failed"], ["job-3", "could not reach the host"], ["job-5", "unavailable"])

    expect(jobFacts(db)).toEqual([
      { kind: "check", status: "failed", count: 3, oldestRunAt: null, errors: { auth_failed: 2, other: 1 } },
      { kind: "check", status: "pending", count: 1, oldestRunAt: at(1), errors: {} },
      { kind: "sync", status: "failed", count: 1, oldestRunAt: null, errors: { unavailable: 1 } }
    ])
  })

  test("is empty while no job waits, runs or has failed", () => {
    expect(jobFacts(openBench().db)).toEqual([])
  })
})

describe("accountFacts", () => {
  test("names each account by its source and its place among that source's, oldest first and by id among those of one moment", () => {
    const { db } = openBench()
    insertManagedAccount(db, account({ id: "acct-github-b", createdAt: at(5) }))
    insertManagedAccount(db, account({ id: "acct-github-a", status: "paused", createdAt: at(5) }))
    insertManagedAccount(db, account({ id: "acct-linear", source: "linear", createdAt: at(3) }))
    setAccountStatus(db, "acct-linear", "disconnected")

    const named = accountFacts(db, at(10)).map(({ name, source, status, managed }) => ({ name, source, status, managed }))

    // The bench's own account is a loaded workspace, which the core does not run; one on its way out is listed too.
    expect(named).toEqual([
      { name: "fixture 1", source: "fixture", status: "connected", managed: false },
      { name: "linear 1", source: "linear", status: "disconnected", managed: true },
      { name: "github 1", source: "github", status: "paused", managed: true },
      { name: "github 2", source: "github", status: "connected", managed: true }
    ])
  })

  test("counts what an account holds, and says how its streams, its limits and its last check stand at the time asked", () => {
    const bench = openBench()
    const { db } = bench
    const stream = (name: string): StreamRef => ({ accountId: GITHUB, stream: name })
    const item = (name: string, objectId: string) => ({ ...stream(name), source: "github", kind: "issue", objectId })
    insertManagedAccount(db, account())
    saveAccountConfig(db, GITHUB, CHOSEN, ["repo:1", "repo:2"])
    append(bench, [message("m1"), message("m2")], { accountId: GITHUB, stream: "repo:1" })
    for (const text of ["heron one", "ibis two", "jacana three"]) writeChunk(db, chunkOf(text, { accountId: GITHUB }))
    markStreamOk(db, stream("repo:1"), { windowEnd: at(10), at: at(10) })
    markStreamError(db, stream("repo:1"), { error: "unavailable", at: at(12) })
    markStreamError(db, stream("repo:3"), { error: "rate_limited", at: at(15) })
    markStreamError(db, stream("repo:4"), { error: "forbidden", at: at(25) })
    // Read to its end after the last error, so updated last of all, and with no error of its own.
    markStreamOk(db, stream("repo:2"), { windowEnd: at(30), at: at(30) })
    // Set aside to be read again, read again by every run, given up, and set aside.
    saveFailure(db, item("repo:1", "i1"), { reason: "http_500", attempts: 3, at: at(5), nextAt: at(30) })
    saveFailure(db, item("repo:1", "i2"), { reason: "http_500", attempts: 1, at: at(5), nextAt: null })
    saveFailure(db, item("repo:2", "i3"), { reason: "http_500", attempts: 7, at: at(5), nextAt: null })
    saveFailure(db, item("repo:2", "i4"), { reason: "http_500", attempts: 3, at: at(5), nextAt: at(40) })
    saveLimit(db, { accountId: GITHUB, resource: null, until: at(40), at: at(10) })
    saveLimit(db, { accountId: GITHUB, resource: "search", until: at(50), at: at(10) })
    const answer = { problem: "forbidden" as const, missing: ["issues"], containers: [], expiresAt: null }
    saveCheckAnswer(db, GITHUB, { at: at(2), identity: null, answer })
    saveCheckError(db, GITHUB, { error: "unavailable", at: at(8) })

    const [, github] = accountFacts(db, at(45))

    expect(github).toEqual({
      name: "github 1",
      source: "github",
      status: "connected",
      managed: true,
      configured: true,
      streams: 4,
      events: 2,
      chunks: 3,
      setAside: 2,
      lastOkAt: at(30),
      lastError: "forbidden",
      limitedUntil: at(50),
      checkedAt: at(8),
      checkProblem: "forbidden",
      checkError: "unavailable"
    })
  })

  test("says of an account no run has read and no check has asked about that nothing is known", () => {
    const { db } = openBench()
    insertManagedAccount(db, account())
    saveLimit(db, { accountId: GITHUB, resource: null, until: at(10), at: at(5) })

    const [, github] = accountFacts(db, at(10))

    expect(github).toEqual({
      name: "github 1",
      source: "github",
      status: "connected",
      managed: true,
      configured: false,
      streams: 0,
      events: 0,
      chunks: 0,
      setAside: 0,
      lastOkAt: null,
      lastError: null,
      limitedUntil: null,
      checkedAt: null,
      checkProblem: null,
      checkError: null
    })
  })

  test("gives a stream's error and a check's error of another form as other", () => {
    const { db } = openBench()
    insertManagedAccount(db, account())
    markStreamError(db, { accountId: GITHUB, stream: "repo:1" }, { error: "the source said no", at: at(5) })
    saveCheckError(db, GITHUB, { error: "Error: socket hang up", at: at(6) })

    const [, github] = accountFacts(db, at(10))

    expect(github).toMatchObject({ lastError: "other", checkError: "other" })
  })

  test("holds no label, nobody a credential acts as, nothing a check offered and nothing an account reads or resumes from", () => {
    const bench = openBench()
    const { db } = bench
    const chosen = { containers: ["quoll-repo"], since: null, options: {} }
    const offered = [{ id: "quoll-repo", name: "quoll-repo", visibility: "private" as const }]
    insertManagedAccount(db, account({ label: "Zebra Corp", config: chosen }))
    insertManagedAccount(db, account({ id: "acct-github-2", createdAt: at(2) }))
    insertManagedAccount(db, account({ id: "acct-linear", source: "linear", createdAt: at(3) }))
    saveCheckAnswer(db, GITHUB, {
      at: at(2),
      identity: { ref: personRef("github", "okapi"), name: "okapi" },
      answer: { problem: null, missing: [], containers: offered, expiresAt: null }
    })
    saveAccountConfig(db, GITHUB, chosen, ["repo:1"])
    append(bench, [message("m1")], { accountId: GITHUB, stream: "repo:1", cursor: { after: "narwhal" } })
    const stored = JSON.stringify([db.all("SELECT * FROM source_account"), db.all("SELECT * FROM sync_stream")])

    const facts = JSON.stringify(accountFacts(db, at(10)))

    expect(JSON.parse(facts)).toMatchObject([{ name: "fixture 1" }, { name: "github 1" }, { name: "github 2" }, { name: "linear 1" }])
    for (const word of ["Zebra", "quoll", "okapi", "narwhal"]) {
      expect(stored).toContain(word)
      expect(facts.toLowerCase()).not.toContain(word.toLowerCase())
    }
  })
})

describe("modelCallFacts", () => {
  test("counts a call made at the time asked from, and none made a millisecond before it", () => {
    const { db } = openBench()
    keepCalls(db, { at: JUST_BEFORE, totalMs: 700 }, { at: SINCE })

    expect(modelCallFacts(db, SINCE)).toEqual([callGroup({ day: "2026-12-01" })])
  })

  test("groups the calls by day, role, provider, model, outcome and code, in that order", () => {
    const { db } = openBench()
    keepCalls(
      db,
      { at: "2026-12-05T08:00:00.000Z" },
      { role: "classify" },
      {},
      { outcome: "error", errorCode: "unavailable" },
      { model: "made-up-numbat-1" },
      { provider: "anthropic", model: "made-up-quoll-3" },
      { outcome: "error", errorCode: "rate_limited" },
      {}
    )

    expect(modelCallFacts(db, SINCE)).toEqual([
      callGroup({ provider: "anthropic", model: "made-up-quoll-3" }),
      callGroup({ model: "made-up-numbat-1" }),
      callGroup({ outcome: "error", errorCode: "rate_limited" }),
      callGroup({ outcome: "error", errorCode: "unavailable" }),
      callGroup({ calls: 2 }),
      callGroup({ role: "classify" }),
      callGroup({ day: "2026-12-05" })
    ])
  })

  test("gives the middle and the 95th percentile of a group's times, the time to the first token of the calls that had one", () => {
    const { db } = openBench()
    // Twenty calls kept slowest first, the ten fastest of which had a first token.
    const calls = Array.from({ length: 20 }, (_, index) => 20 - index).map((rank) => ({
      totalMs: rank * 100,
      firstTokenMs: rank <= 10 ? rank * 10 : null
    }))
    keepCalls(db, ...calls)

    expect(modelCallFacts(db, SINCE)).toEqual([
      callGroup({ calls: 20, firstTokenMs: { p50: 50, p95: 100 }, totalMs: { p50: 1_000, p95: 1_900 } })
    ])
  })

  test("gives no time to the first token for a group none of whose calls had one", () => {
    const { db } = openBench()
    keepCalls(db, { outcome: "timeout", errorCode: "first_token", firstTokenMs: null, totalMs: 30_000 })

    expect(modelCallFacts(db, SINCE)).toEqual([
      callGroup({ outcome: "timeout", errorCode: "first_token", firstTokenMs: null, totalMs: { p50: 30_000, p95: 30_000 } })
    ])
  })

  test("counts the calls whose code is of another form as one group, under other, and keeps a code of 64 characters", () => {
    const { db } = openBench()
    const longest = `e${"x".repeat(63)}`
    const failed = (errorCode: string): Partial<ModelCall> => ({ outcome: "error", errorCode })
    keepCalls(db, failed("connection reset by peer"), failed(longest), failed(`${longest}x`), failed("rate_limited"), failed("5xx"))

    const groups = modelCallFacts(db, SINCE).map(({ errorCode, calls }) => ({ errorCode, calls }))

    expect(groups).toEqual([
      { errorCode: "other", calls: 3 },
      { errorCode: longest, calls: 1 },
      { errorCode: "rate_limited", calls: 1 }
    ])
  })

  test("lists the calls an open breaker turned away, which reached no provider, under their code", () => {
    const { db } = openBench()
    keepCalls(db, { outcome: "error", errorCode: "breaker_open", firstTokenMs: null, totalMs: 0 })

    expect(modelCallFacts(db, SINCE)).toEqual([
      callGroup({ outcome: "error", errorCode: "breaker_open", firstTokenMs: null, totalMs: { p50: 0, p95: 0 } })
    ])
  })
})

describe("speechFacts", () => {
  test("totals the streams opened at the time asked from or later by day, provider and channel, with how many were given key terms", () => {
    const { db } = openBench()
    keepStreams(
      db,
      { openedAt: JUST_BEFORE },
      { openedAt: SINCE, keyterms: true },
      { openedAt: "2026-12-01T10:00:00.000Z", openMs: 30_000, audioMs: 20_000 },
      { openedAt: "2026-12-01T10:00:00.000Z", channel: "microphone", openMs: 30_000, audioMs: 25_000, keyterms: true },
      { openedAt: "2026-12-02T09:00:00.000Z", provider: "assemblyai", model: "universal-streaming", openMs: 10_000, audioMs: 9_000 }
    )

    expect(speechFacts(db, SINCE)).toEqual([
      { day: "2026-12-01", provider: "deepgram", channel: "microphone", streams: 1, openMs: 30_000, audioMs: 25_000, keyterms: 1 },
      { day: "2026-12-01", provider: "deepgram", channel: "system", streams: 2, openMs: 90_000, audioMs: 65_000, keyterms: 1 },
      { day: "2026-12-02", provider: "assemblyai", channel: "system", streams: 1, openMs: 10_000, audioMs: 9_000, keyterms: 0 }
    ])
  })

  test("is empty while no stream was opened at the time asked from or later", () => {
    const { db } = openBench()
    keepStreams(db, { openedAt: JUST_BEFORE })

    expect(speechFacts(db, SINCE)).toEqual([])
  })
})
