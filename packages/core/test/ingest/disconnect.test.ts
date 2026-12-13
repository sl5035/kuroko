import { describe, expect, test } from "vitest"
import { AccountBeingRemovedError } from "../../src/ingest/append"
import { derivationHandlers, deriveUnit } from "../../src/ingest/derive"
import { DISCONNECT_JOB, disconnectAccount, disconnectHandlers, REMOVAL_STEPS, resumeRemovals } from "../../src/ingest/disconnect"
import { embedBatch, vectorIndexInUse } from "../../src/ingest/embed"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import { TRUNCATE_LOG_JOB, truncationHandlers } from "../../src/ingest/truncate"
import { searchKeyword } from "../../src/index/keyword"
import { finishAnswer, insertAnswer, listAccounts, readAccount, removeOrphanVectors, saveLimit } from "../../src/store"
import { embeddings, fullVectorRows, openVectorBench, storedVectors } from "../index/support"
import { modelsOver } from "../server/support"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  at,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  MINUTE,
  openBench,
  OTHER_ACCOUNT,
  removal,
  rows,
  search,
  SECOND,
  type Bench
} from "./support"

const ACCOUNT_TABLES = ["source_event", "object_head", "chunk", "sync_stream", "sync_failure"] as const
const EVERY_TABLE = [...ACCOUNT_TABLES, "source_account"] as const
// The most chunks one step of a removal takes, which is what it takes of chunks as short as the ones here.
const CHUNKS_A_STEP = REMOVAL_STEPS.find((step) => step.table === "chunk")?.rows ?? 0

/** How many rows each table holds for an account. */
function held(bench: Bench, accountId: string, tables: readonly string[] = ACCOUNT_TABLES): number[] {
  return tables.map(
    (table) => bench.db.get<{ total: number }>(`SELECT count(*) AS total FROM ${table} WHERE account_id = ?`, accountId)?.total ?? -1
  )
}

/** The removals that were asked for and are not done, as the job queue holds them. */
function requests(bench: Bench): unknown[] {
  return bench.db.all(
    `SELECT key, payload_json AS payload, status, attempts, run_at AS runAt, last_error AS lastError FROM job
     WHERE kind = 'disconnect' ORDER BY key, created_at`
  )
}

/** The kinds of the jobs the queue holds, whatever their state. */
function queued(bench: Bench): string[] {
  return bench.db.all<{ kind: string }>("SELECT kind FROM job ORDER BY kind, key").map((job) => job.kind)
}

/** Makes the database refuse to delete a row of a table, so that a step of a removal fails; `allow` lifts it again. */
function refuseDeletes(bench: Bench, table: (typeof EVERY_TABLE)[number] | "job"): { allow(): void } {
  bench.db.exec(`CREATE TRIGGER refuse_deletes BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)
  return { allow: () => bench.db.exec("DROP TRIGGER refuse_deletes") }
}

/** Stores, as an account's sweeps would, a sweep of each of so many streams, and so many ids gathered in the first of them. */
function gathered(bench: Bench, accountId: string, { streams, ids }: { streams: number; ids: number }): void {
  bench.db.transaction(() => {
    for (let stream = 0; stream < streams; stream++) {
      bench.db.run(
        "INSERT INTO sweep (account_id, stream, phase, due_at, updated_at) VALUES (?, ?, 'idle', ?, ?)",
        accountId,
        `team-${stream}`,
        at(0),
        at(0)
      )
    }
    for (let id = 0; id < ids; id++) {
      bench.db.run(
        "INSERT INTO sweep_item (account_id, stream, object_id, found) VALUES (?, 'team-0', ?, 'listed')",
        accountId,
        `issue-${id}`
      )
    }
  })
}

/** Fills two accounts with events, chunks, a cursor, a failure and a limit each. */
async function twoAccounts(): Promise<Bench> {
  const bench = openBench()
  connect(bench.db, OTHER_ACCOUNT)
  for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
    const failures = [{ source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }]
    append(bench, [message("m1"), issue("issue-1"), document("doc-1")], { accountId, cursor: "page-2", failures })
    append(bench, [removal("tombstone", message("m1"), at(5))], { accountId })
    saveLimit(bench.db, { accountId, resource: "core", until: at(60), at: at(0) })
  }
  await deriveQueued(bench)
  // Each issue's facts are read, and the two deletions left the database's log file to be emptied: done here, so that a
  // test begins with nothing queued.
  await drain(bench, { ...factDerivationHandlers(bench), ...truncationHandlers(bench) }, { ignoreDelays: true })
  return bench
}

/** The requests the queue gave up after their five tries, by their kind and the account each was handed. */
function givenUp(bench: Bench): unknown[] {
  return bench.db.all(
    "SELECT kind, json_extract(payload_json, '$.accountId') AS accountId FROM job WHERE status = 'failed' ORDER BY kind, accountId"
  )
}

/** Runs the removals that were asked for until none is due, as the background work does. */
function removing(bench: Bench, options?: { ignoreDelays?: boolean }): Promise<RunSummary> {
  return drain(bench, disconnectHandlers(bench), options)
}

/** Asks for an account's removal and runs it to its end. */
async function removed(bench: Bench, accountId: string): Promise<void> {
  disconnectAccount(bench, accountId)
  expect(await removing(bench)).toMatchObject({ failed: 0 })
}

describe("disconnectAccount", () => {
  test("marks the account and queues its removal, due at once, and takes nothing of it away itself", async () => {
    const bench = await twoAccounts()
    bench.clock.advance(MINUTE)

    disconnectAccount(bench, ACCOUNT)

    expect(readAccount(bench.db, ACCOUNT)).toMatchObject({ id: ACCOUNT, status: "disconnected" })
    expect(requests(bench)).toEqual([
      { key: ACCOUNT, payload: JSON.stringify({ accountId: ACCOUNT }), status: "pending", attempts: 0, runAt: at(1), lastError: null }
    ])
    expect(held(bench, ACCOUNT)).toEqual([4, 3, 2, 1, 1])
    expect(readAccount(bench.db, OTHER_ACCOUNT)).toMatchObject({ status: "connected" })
  })

  test.each([
    ["the request cannot be queued", "CREATE TRIGGER refuse BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"],
    [
      "the mark cannot be set",
      "CREATE TRIGGER refuse BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    ]
  ])("stores the mark and the request together: when %s, the account stays connected and nothing is asked for", async (_what, refusal) => {
    const bench = await twoAccounts()
    const before = EVERY_TABLE.map((table) => rows(bench.db, table))
    bench.db.exec(refusal)

    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")

    expect(EVERY_TABLE.map((table) => rows(bench.db, table))).toEqual(before)
    expect(rows(bench.db, "job")).toEqual([])
    expect(() => bench.db.run("DELETE FROM source_event WHERE account_id = ?", ACCOUNT)).toThrow(
      "source_event is append-only: rows are removed only with a disconnected account"
    )
  })

  test("asks for nothing for an account that is not there: no request waits for an account made later under that id", async () => {
    const bench = await twoAccounts()

    disconnectAccount(bench, "acct-nobody")
    const askedForNobody = rows(bench.db, "job")
    await removed(bench, ACCOUNT)
    disconnectAccount(bench, ACCOUNT)

    expect(askedForNobody).toEqual([])
    // What the removal that was run left to do is to empty the database's log file: no request for an account is among it.
    expect(queued(bench)).toEqual([TRUNCATE_LOG_JOB])
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })

  test("asked for again while the removal waits, leaves one request, and makes one that waits for another try due at once", async () => {
    const bench = await twoAccounts()
    refuseDeletes(bench, "chunk")
    disconnectAccount(bench, ACCOUNT)
    await removing(bench)
    const waiting = requests(bench)
    bench.clock.advance(SECOND)

    disconnectAccount(bench, ACCOUNT)

    expect(waiting).toMatchObject([{ key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 30) }])
    expect(requests(bench)).toMatchObject([{ key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 1) }])
  })
})

describe("the removal of an account, run to its end by the background work", () => {
  test("takes away the account's events, heads, chunks, cursors and failures, the account itself and its request", async () => {
    const bench = await twoAccounts()
    const before = held(bench, ACCOUNT)

    await removed(bench, ACCOUNT)

    expect(before).toEqual([4, 3, 2, 1, 1])
    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(requests(bench)).toEqual([])
  })

  test("takes the requests to cut a unit and to read an item of it that failed for good, in the run that takes the account, and leaves another account's", async () => {
    const bench = await twoAccounts()
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) append(bench, [issue("issue-9", { key: "ENG-9" })], { accountId })
    // The database refuses every chunk and every claim: the cut and the reading of each account's new issue fail at their five tries.
    bench.db.exec(
      `CREATE TRIGGER refuse_chunks BEFORE INSERT ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END;
       CREATE TRIGGER refuse_claims BEFORE INSERT ON claim BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )
    const tried = await drain(bench, { ...derivationHandlers(bench), ...factDerivationHandlers(bench) }, { ignoreDelays: true })
    bench.db.exec("DROP TRIGGER refuse_chunks; DROP TRIGGER refuse_claims")
    const before = givenUp(bench)
    const refusal = refuseDeletes(bench, "source_account")
    disconnectAccount(bench, ACCOUNT)

    // Every step but the last, which is refused: the account still has its row, and the queue what it gave up of it.
    await removing(bench)
    const beforeTheLastStep = { account: readAccount(bench.db, ACCOUNT)?.status, givenUp: givenUp(bench) }
    refusal.allow()
    bench.clock.advance(30 * SECOND)
    expect(await removing(bench)).toMatchObject({ failed: 0 })

    expect(tried).toEqual({ done: 0, failed: 20 })
    expect(before).toEqual([
      { kind: "derive", accountId: OTHER_ACCOUNT },
      { kind: "derive", accountId: ACCOUNT },
      { kind: "facts", accountId: OTHER_ACCOUNT },
      { kind: "facts", accountId: ACCOUNT }
    ])
    expect(beforeTheLastStep).toEqual({ account: "disconnected", givenUp: before })
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(givenUp(bench)).toEqual([
      { kind: "derive", accountId: OTHER_ACCOUNT },
      { kind: "facts", accountId: OTHER_ACCOUNT }
    ])
  })

  test("asks for the database's log file to be emptied in the run that takes the account, two seconds on, and in no run before", async () => {
    const bench = await twoAccounts()
    const handlers = disconnectHandlers(bench)
    disconnectAccount(bench, ACCOUNT)
    bench.clock.advance(MINUTE)
    const whileItWent: string[][] = []

    while (readAccount(bench.db, ACCOUNT) !== undefined) {
      whileItWent.push(queued(bench))
      await runDue(bench, handlers, { limit: 1 })
    }

    expect(whileItWent.length).toBeGreaterThan(2)
    expect(whileItWent).toEqual(whileItWent.map(() => [DISCONNECT_JOB]))
    expect(bench.db.all("SELECT kind, key, status, run_at AS runAt FROM job")).toEqual([
      { kind: TRUNCATE_LOG_JOB, key: TRUNCATE_LOG_JOB, status: "pending", runAt: at(1, 2) }
    ])
  })

  test("leaves every other account as it was", async () => {
    const bench = await twoAccounts()
    const before = EVERY_TABLE.map((table) => rows(bench.db, table).filter((row) => !Object.values(row).includes(ACCOUNT)))

    await removed(bench, ACCOUNT)

    expect(EVERY_TABLE.map((table) => rows(bench.db, table))).toEqual(before)
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
    expect(readAccount(bench.db, OTHER_ACCOUNT)).toMatchObject({ id: OTHER_ACCOUNT, status: "connected" })
  })

  test("removes each of them itself, without leaning on the database to follow a deleted account", async () => {
    const bench = await twoAccounts()
    const withLimits = [...ACCOUNT_TABLES, "sync_limit"]
    bench.db.exec("PRAGMA foreign_keys = OFF")

    await removed(bench, ACCOUNT)

    expect(held(bench, ACCOUNT, withLimits)).toEqual([0, 0, 0, 0, 0, 0])
    expect(held(bench, OTHER_ACCOUNT, withLimits)).toEqual([4, 3, 2, 1, 1, 1])
  })

  test("takes the account's text out of the full-text index, and leaves the index in step", async () => {
    const bench = await twoAccounts()
    const before = search(bench.db, "signing")

    await removed(bench, ACCOUNT)
    assertIndexInStep(bench.db)
    const between = search(bench.db, "signing")
    await removed(bench, OTHER_ACCOUNT)
    assertIndexInStep(bench.db)

    expect([before.length, between.length, search(bench.db, "signing").length]).toEqual([2, 1, 0])
  })

  test("takes the vectors of the account's chunks with the chunks, and leaves those of every other account", async () => {
    const bench = openVectorBench()
    const { models } = modelsOver(bench, ["openai"])
    connect(bench.db, OTHER_ACCOUNT)
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) append(bench, [issue("issue-1"), document("doc-1")], { accountId })
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
    while ((await embedBatch({ ...bench, models })).more);
    const index = vectorIndexInUse({ ...bench, models })
    if (index === undefined) throw new Error("the bench has no index for its embedding model")
    const rowsOf = (accountId: string): number[] =>
      bench.db.all<{ rowid: number }>("SELECT rowid FROM chunk WHERE account_id = ? ORDER BY rowid", accountId).map((chunk) => chunk.rowid)
    const before = { own: rowsOf(ACCOUNT), kept: rowsOf(OTHER_ACCOUNT), vectors: storedVectors(bench.db, index).length }

    disconnectAccount(bench, ACCOUNT)
    await removing(bench)

    expect(before).toMatchObject({ own: [expect.any(Number), expect.any(Number)], vectors: 4 })
    expect(storedVectors(bench.db, index).map((row) => row.rowid)).toEqual(before.kept)
    expect(fullVectorRows(bench.db, index)).toEqual(before.kept)
    expect(embeddings(bench.db).map((row) => row.chunkRowid)).toEqual(before.kept)
    // No vector is left without its chunk for a later start to clear away.
    expect(removeOrphanVectors(bench.db)).toBe(0)
  })

  test("derivations still queued for the account find nothing to do once it is gone", async () => {
    const bench = openBench()
    append(bench, [message("m1"), issue("issue-1")])

    await removed(bench, ACCOUNT)

    expect(await deriveQueued(bench)).toEqual({ done: 2, failed: 0 })
    expect(rows(bench.db, "chunk")).toEqual([])
  })

  test("derivations that run while the account is being removed cut nothing: no chunk is written only to be taken away", async () => {
    const bench = openBench()
    append(bench, [message("m1"), issue("issue-1")])
    disconnectAccount(bench, ACCOUNT)

    expect(await deriveQueued(bench)).toEqual({ done: 2, failed: 0 })

    expect(rows(bench.db, "chunk")).toEqual([])
    expect(held(bench, ACCOUNT)).toEqual([2, 2, 0, 1, 0])
  })

  test("a request that was queued without the mark removes its account all the same: its first step sets the mark", async () => {
    const bench = await twoAccounts()
    enqueue(bench, { kind: DISCONNECT_JOB, key: ACCOUNT, payload: { accountId: ACCOUNT } })

    const first = await runDue(bench, disconnectHandlers(bench), { limit: 1 })
    const marked = readAccount(bench.db, ACCOUNT)?.status
    await removing(bench)

    expect(first).toEqual({ done: 1, failed: 0 })
    expect(marked).toBe("disconnected")
    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(queued(bench)).toEqual([TRUNCATE_LOG_JOB])
  })

  test("a request for an account that is not there is done at its first run, and leaves nothing behind", async () => {
    const bench = await twoAccounts()
    enqueue(bench, { kind: DISCONNECT_JOB, key: "acct-nobody", payload: { accountId: "acct-nobody" } })

    expect(await removing(bench)).toEqual({ done: 1, failed: 0 })

    expect(rows(bench.db, "job")).toEqual([])
    expect([held(bench, ACCOUNT), held(bench, OTHER_ACCOUNT)]).toEqual([
      [4, 3, 2, 1, 1],
      [4, 3, 2, 1, 1]
    ])
  })
})

describe("the steps of a removal", () => {
  const NOTES = 30

  /**
   * A bench whose account holds thirty short notes, each a chunk, and a sweep with an id it gathered, and whose other account
   * holds one note; each has a limit.
   */
  async function withNotes(): Promise<Bench> {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const notes = Array.from({ length: NOTES }, (_, n) =>
      document(`note-${n}`, { title: `Note ${n}`, text: `The heron count stood at ${n}.` })
    )
    append(bench, notes, { cursor: "page-2", failures: [{ source: "gdrive", kind: "document", objectId: "note-x", reason: "too_large" }] })
    append(bench, [document("note-kept", { text: "The quokka census is kept." })], { accountId: OTHER_ACCOUNT })
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) saveLimit(bench.db, { accountId, resource: "core", until: at(60), at: at(0) })
    gathered(bench, ACCOUNT, { streams: 1, ids: 1 })
    await deriveQueued(bench)
    return bench
  }

  test("a step may take 8 chunks of 1,600 bytes in all, 500 days of documents' lines, 500 notes of the versions those were read from, or 100 objects that answers name, 500 heads, 100 events of 1,000,000 bytes in all, 500 failures, 500 cursors, 500 limits, 500 gathered ids or 500 sweeps, the tables in that order", () => {
    expect(REMOVAL_STEPS).toEqual([
      { table: "chunk", rows: 8, bytes: 1_600 },
      { table: "document_line", rows: 500 },
      { table: "document_line_seen", rows: 500 },
      { table: "answer_object", rows: 100 },
      { table: "object_head", rows: 500 },
      { table: "source_event", rows: 100, bytes: 1_000_000 },
      { table: "sync_failure", rows: 500 },
      { table: "sync_stream", rows: 500 },
      { table: "sync_limit", rows: 500 },
      { table: "sweep_item", rows: 500 },
      { table: "sweep", rows: 500 }
    ])
  })

  test("the ids an account's sweeps gathered go 500 to a step, then the sweeps, then the account", async () => {
    const bench = openBench()
    const handlers = disconnectHandlers(bench)
    gathered(bench, ACCOUNT, { streams: 2, ids: 1_001 })
    disconnectAccount(bench, ACCOUNT)
    const left: number[][] = []
    const there: boolean[] = []

    for (let run = 0; run < 5; run++) {
      await runDue(bench, handlers, { limit: 1 })
      left.push(held(bench, ACCOUNT, ["sweep_item", "sweep"]))
      there.push(readAccount(bench.db, ACCOUNT) !== undefined)
    }

    expect(left).toEqual([
      [501, 2],
      [1, 2],
      [0, 2],
      [0, 0],
      [0, 0]
    ])
    expect(there).toEqual([true, true, true, true, false])
  })

  test("a step is bounded by the content it takes too: long chunks and large events go one to a run, however few rows that is", async () => {
    const bench = openBench()
    const handlers = disconnectHandlers(bench)
    const chunkBytes = REMOVAL_STEPS.find((step) => step.table === "chunk")?.bytes ?? 0
    const eventBytes = REMOVAL_STEPS.find((step) => step.table === "source_event")?.bytes ?? 0
    // Four notes whose one chunk each is more than half of what a step may take of chunks, so that no two go together.
    const long = "heron ".repeat(Math.ceil(chunkBytes / 9))
    append(
      bench,
      [0, 1, 2, 3].map((n) => document(`note-${n}`, { text: long }))
    )
    await deriveQueued(bench)
    // Three more, never cut into chunks, whose content is more than half of what a step may take of events.
    const large = "heron ".repeat(Math.ceil(eventBytes / 9))
    append(
      bench,
      [4, 5, 6].map((n) => document(`note-${n}`, { text: large }))
    )
    disconnectAccount(bench, ACCOUNT)
    const left = [held(bench, ACCOUNT)]

    while ((await runDue(bench, handlers, { limit: 1 })).done === 1) left.push(held(bench, ACCOUNT))

    expect([chunkBytes, eventBytes].every((bytes) => bytes > 0)).toBe(true)
    expect(left[0]).toEqual([7, 7, 4, 1, 0])
    expect(left.map(([, , chunks]) => chunks).slice(0, 5)).toEqual([4, 3, 2, 1, 0])
    // The four small events and the first large one are within what a step may take; the other two large ones each go alone.
    expect(left.map(([events]) => events).filter((events, run, all) => events !== all[run - 1])).toEqual([7, 2, 1, 0])
    expect(left.at(-1)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
  })

  test("each run takes rows of one table and no more than a step may, the tables in turn, and the last run the account and its request", async () => {
    const bench = await withNotes()
    const handlers = disconnectHandlers(bench)
    // An answer that was cut from one of the notes: the note of that is a row of the account too, as its limit and its sweep are.
    const everyTable = [...ACCOUNT_TABLES, "document_line", "document_line_seen", "answer_object", "sync_limit", "sweep_item", "sweep"]
    insertAnswer(bench.db, {
      id: "answer-1",
      meetingId: null,
      askedAt: at(0),
      trigger: "typed",
      question: "How many herons?",
      promptVersion: "p"
    })
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    const objects = [{ accountId: ACCOUNT, source: "gdrive", objectId: "note-0" }]
    finishAnswer(bench.db, "answer-1", {
      state: "cited",
      reason: null,
      text: "The heron count stood at 0 [E1]",
      lines: null,
      checkVersion: null,
      timings,
      citations: [],
      objects
    })
    disconnectAccount(bench, ACCOUNT)
    const left = [held(bench, ACCOUNT, everyTable)]
    const waiting: unknown[] = []

    while ((await runDue(bench, handlers, { limit: 1 })).done === 1) {
      left.push(held(bench, ACCOUNT, everyTable))
      waiting.push(...requests(bench))
    }

    // What each run took: the table, and how many of its rows.
    const taken = left.slice(1).map((after, run) => {
      const tables = everyTable.map((table, column) => ({ table, rows: (left[run]?.[column] ?? 0) - (after[column] ?? 0) }))
      return tables.filter((table) => table.rows !== 0)
    })
    const most = new Map(REMOVAL_STEPS.map((step) => [step.table as string, step.rows]))
    expect(left[0]).toEqual([NOTES, NOTES, NOTES, 1, 1, NOTES, NOTES, 1, 1, 1, 1])
    expect(taken.filter((tables) => tables.length > 1)).toEqual([])
    expect(taken.flat().filter(({ table, rows: count }) => count < 1 || count > (most.get(table) ?? 0))).toEqual([])
    expect([...new Set(taken.flat().map(({ table }) => table))]).toEqual(REMOVAL_STEPS.map((step) => step.table))
    // The chunks alone take several runs, and the run after the last table is emptied takes the account.
    expect(taken.filter(([first]) => first?.table === "chunk").length).toBeGreaterThan(2)
    expect(taken.at(-1)).toEqual([])
    expect(taken.slice(0, -1).filter((tables) => tables.length === 0)).toEqual([])
    // Until then the request waits, due at once, and has failed at nothing.
    expect(waiting).toHaveLength(taken.length - 1)
    expect(new Set(waiting.map((request) => JSON.stringify(request)))).toEqual(
      new Set([
        JSON.stringify({
          key: ACCOUNT,
          payload: JSON.stringify({ accountId: ACCOUNT }),
          status: "pending",
          attempts: 0,
          runAt: at(0),
          lastError: null
        })
      ])
    )
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(queued(bench)).toEqual([TRUNCATE_LOG_JOB])
    expect(held(bench, OTHER_ACCOUNT)).toEqual([1, 1, 1, 1, 0])
    assertIndexInStep(bench.db)
  })

  test("between two steps the account is out of every listing, search, load and derivation, and the full-text index is in step", async () => {
    const bench = await withNotes()
    const found = (): number => searchKeyword(bench.db, { query: "heron census", limit: 50 }).length
    const before = { found: found(), listed: listAccounts(bench.db).map((account) => account.id) }
    disconnectAccount(bench, ACCOUNT)
    const handlers = disconnectHandlers(bench)
    const seen: unknown[] = []

    for (let run = 0; run < 3; run++) {
      seen.push({
        chunks: held(bench, ACCOUNT)[2],
        found: found(),
        listed: listAccounts(bench.db).map((account) => account.id),
        cut: deriveUnit(bench, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:note-29" }, { rewrite: true }).written
      })
      expect(() => append(bench, [document("note-new")], { accountId: ACCOUNT })).toThrow(AccountBeingRemovedError)
      assertIndexInStep(bench.db)
      await runDue(bench, handlers, { limit: 1 })
    }

    expect(before).toEqual({ found: NOTES + 1, listed: [OTHER_ACCOUNT, ACCOUNT] })
    // The chunks go a few to a run, and from the first moment not one of them is found.
    expect(seen).toEqual([
      { chunks: NOTES, found: 1, listed: [OTHER_ACCOUNT], cut: 0 },
      { chunks: NOTES - CHUNKS_A_STEP, found: 1, listed: [OTHER_ACCOUNT], cut: 0 },
      { chunks: NOTES - 2 * CHUNKS_A_STEP, found: 1, listed: [OTHER_ACCOUNT], cut: 0 }
    ])
    expect(CHUNKS_A_STEP).toBeGreaterThan(0)
    expect(bench.db.all("SELECT object_id FROM source_event WHERE object_id = 'note-new'")).toEqual([])
  })

  // A core takes due checks, a removal's steps and the log's emptying before every other kind of job: there only those get this turn.
  test("in a queue that takes the oldest job first, another job that falls due while an account is being removed is run after one more step at most, not after the last", async () => {
    const bench = await withNotes()
    const handlers = { ...derivationHandlers(bench), ...disconnectHandlers(bench) }
    disconnectAccount(bench, ACCOUNT)
    /** Runs one job and returns how many chunks the other account then holds. A millisecond passes afterwards, as on a real clock. */
    const run = async (): Promise<number> => {
      await runDue(bench, handlers, { limit: 1 })
      bench.clock.advance(1)
      return held(bench, OTHER_ACCOUNT)[2] ?? -1
    }

    await run()
    append(bench, [issue("issue-1")], { accountId: OTHER_ACCOUNT })
    bench.clock.advance(1)
    const cut = [await run(), await run()]

    // The step that was asked for before the issue arrived runs first; the issue's derivation is next, before any further step.
    expect(cut).toEqual([1, 2])
    expect(held(bench, ACCOUNT)[2]).toBe(NOTES - 2 * CHUNKS_A_STEP)
  })

  test("a step that fails takes nothing: what the steps before it took stays gone, the account stays marked, and the step is tried again", async () => {
    const bench = await twoAccounts()
    const refusal = refuseDeletes(bench, "object_head")
    disconnectAccount(bench, ACCOUNT)

    const failed = await removing(bench)
    const left = { held: held(bench, ACCOUNT), status: readAccount(bench.db, ACCOUNT)?.status, requests: requests(bench) }
    refusal.allow()
    const tooEarly = await removing(bench)
    bench.clock.advance(30 * SECOND)

    expect(failed).toEqual({ done: 4, failed: 1 })
    // What the timeline held of the issue went first, then the chunks and the days of the document's lines in the steps after; the
    // heads, and everything a later step takes, are all there.
    expect(left).toMatchObject({
      held: [4, 3, 0, 1, 1],
      status: "disconnected",
      requests: [{ key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 30), lastError: "ERR_SQLITE_ERROR" }]
    })
    expect(tooEarly).toEqual({ done: 0, failed: 0 })
    expect(await removing(bench)).toMatchObject({ failed: 0 })
    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(queued(bench)).toEqual([TRUNCATE_LOG_JOB])
  })

  test("takes its request away in the step that takes the account: when that step fails, the account stays, marked, and is asked for still", async () => {
    const bench = await twoAccounts()
    refuseDeletes(bench, "job")
    disconnectAccount(bench, ACCOUNT)

    expect(await removing(bench)).toMatchObject({ failed: 1 })

    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toMatchObject({ status: "disconnected" })
    expect(requests(bench)).toMatchObject([{ key: ACCOUNT, status: "pending", attempts: 1 }])
  })
})

describe("resumeRemovals", () => {
  test("asks again for a removal whose request failed for good, and the removal then takes the failed request with the account", async () => {
    const bench = await twoAccounts()
    const refusal = refuseDeletes(bench, "chunk")
    disconnectAccount(bench, ACCOUNT)
    const tried = await removing(bench, { ignoreDelays: true })
    const givenUp = requests(bench)
    refusal.allow()
    const leftAlone = await removing(bench, { ignoreDelays: true })
    bench.clock.advance(SECOND)

    resumeRemovals(bench)
    const asked = requests(bench)

    // The first run took what the timeline held of the account's issue; every run after it met the refusal.
    expect(tried).toEqual({ done: 1, failed: 5 })
    expect(givenUp).toMatchObject([{ key: ACCOUNT, status: "failed", attempts: 5 }])
    expect(leftAlone).toEqual({ done: 0, failed: 0 })
    expect(asked).toMatchObject([
      { key: ACCOUNT, status: "failed", attempts: 5 },
      { key: ACCOUNT, status: "pending", attempts: 0, runAt: at(0, 1) }
    ])
    expect(await removing(bench)).toMatchObject({ failed: 0 })
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(queued(bench)).toEqual([TRUNCATE_LOG_JOB])
  })

  test("makes a removal that waits for another try due at once, and leaves one that is due as it is", async () => {
    const bench = await twoAccounts()
    refuseDeletes(bench, "chunk")
    disconnectAccount(bench, ACCOUNT)
    // Its first run takes what the timeline held of the account's issue: the chunks, which are refused, are the step after.
    await runDue(bench, disconnectHandlers(bench), { limit: 1 })
    bench.clock.advance(SECOND)
    disconnectAccount(bench, OTHER_ACCOUNT)
    // The older of the two requests is run, and fails.
    await runDue(bench, disconnectHandlers(bench), { limit: 1 })
    const before = requests(bench)
    bench.clock.advance(SECOND)

    resumeRemovals(bench)

    expect(before).toMatchObject([
      { key: OTHER_ACCOUNT, status: "pending", attempts: 0, runAt: at(0, 1) },
      { key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 31) }
    ])
    expect(requests(bench)).toMatchObject([
      { key: OTHER_ACCOUNT, status: "pending", attempts: 0, runAt: at(0, 1) },
      { key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 2) }
    ])
  })

  test("asks for nothing while no account is being removed", async () => {
    const bench = await twoAccounts()

    resumeRemovals(bench)

    expect(rows(bench.db, "job")).toEqual([])
  })
})

describe("disconnectHandlers", () => {
  test("a request that names no account fails, and is kept for another try", async () => {
    const bench = await twoAccounts()
    enqueue(bench, { kind: DISCONNECT_JOB, key: "by-hand", payload: { account: ACCOUNT } })

    expect(await removing(bench)).toEqual({ done: 0, failed: 1 })

    expect(requests(bench)).toMatchObject([{ key: "by-hand", status: "pending", attempts: 1, runAt: at(0, 30), lastError: "ZodError" }])
    expect(held(bench, ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })
})
