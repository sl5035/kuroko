import { describe, expect, test } from "vitest"
import { DISCONNECT_JOB, disconnectAccount, disconnectHandlers } from "../../src/ingest/disconnect"
import { drain, enqueue } from "../../src/ingest/jobs"
import { readAccount } from "../../src/store"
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
  type Bench
} from "./support"

const ACCOUNT_TABLES = ["source_event", "object_head", "chunk", "sync_stream", "sync_failure"] as const

/** How many rows each table holds for an account. */
function held(bench: Bench, accountId: string): number[] {
  return ACCOUNT_TABLES.map(
    (table) => bench.db.get<{ total: number }>(`SELECT count(*) AS total FROM ${table} WHERE account_id = ?`, accountId)?.total ?? -1
  )
}

/** The removals that were asked for and are not done, as the job queue holds them. */
function requests(bench: Bench): unknown[] {
  return bench.db.all(
    `SELECT key, payload_json AS payload, status, attempts, run_at AS runAt, last_error AS lastError FROM job
     WHERE kind = 'disconnect' ORDER BY key`
  )
}

/** Makes the database refuse to delete a row of a table, so that a removal fails part-way; `allow` lifts it again. */
function refuseDeletes(bench: Bench, table: "chunk" | "job"): { allow(): void } {
  bench.db.exec(`CREATE TRIGGER refuse_deletes BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)
  return { allow: () => bench.db.exec("DROP TRIGGER refuse_deletes") }
}

/** Fills two accounts with events, chunks, a cursor and a failure each. */
async function twoAccounts(): Promise<Bench> {
  const bench = openBench()
  connect(bench.db, OTHER_ACCOUNT)
  for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
    const failures = [{ source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }]
    append(bench, [message("m1"), issue("issue-1"), document("doc-1")], { accountId, cursor: "page-2", failures })
    append(bench, [removal("tombstone", message("m1"), at(5))], { accountId })
  }
  await deriveQueued(bench)
  return bench
}

describe("disconnectAccount", () => {
  test("removes the account's events, heads, chunks, cursors and failures, and the account itself", async () => {
    const bench = await twoAccounts()
    const before = held(bench, ACCOUNT)

    disconnectAccount(bench, ACCOUNT)

    expect(before).toEqual([4, 3, 2, 1, 1])
    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
  })

  test("leaves every other account as it was", async () => {
    const bench = await twoAccounts()
    const before = [...ACCOUNT_TABLES, "source_account" as const].map((table) =>
      rows(bench.db, table).filter((row) => !Object.values(row).includes(ACCOUNT))
    )

    disconnectAccount(bench, ACCOUNT)

    expect([...ACCOUNT_TABLES, "source_account" as const].map((table) => rows(bench.db, table))).toEqual(before)
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
    expect(readAccount(bench.db, OTHER_ACCOUNT)).toMatchObject({ id: OTHER_ACCOUNT, status: "connected" })
  })

  test("removes each of them itself, without leaning on the database to follow a deleted account", async () => {
    const bench = await twoAccounts()
    bench.db.exec("PRAGMA foreign_keys = OFF")

    disconnectAccount(bench, ACCOUNT)

    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })

  test("takes the account's text out of the full-text index, and leaves the index in step", async () => {
    const bench = await twoAccounts()
    const before = search(bench.db, "signing")

    disconnectAccount(bench, ACCOUNT)
    assertIndexInStep(bench.db)
    const between = search(bench.db, "signing")
    disconnectAccount(bench, OTHER_ACCOUNT)
    assertIndexInStep(bench.db)

    expect([before.length, between.length, search(bench.db, "signing").length]).toEqual([2, 1, 0])
  })

  test("derivations still queued for the account find nothing to do", async () => {
    const bench = openBench()
    append(bench, [message("m1"), issue("issue-1")])

    disconnectAccount(bench, ACCOUNT)

    expect(await deriveQueued(bench)).toEqual({ done: 2, failed: 0 })
    expect(rows(bench.db, "chunk")).toEqual([])
  })

  test("does nothing for an account that is not there, and can be called again for one that is gone", async () => {
    const bench = await twoAccounts()

    disconnectAccount(bench, "acct-nobody")
    disconnectAccount(bench, ACCOUNT)
    disconnectAccount(bench, ACCOUNT)

    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })

  test("a removal that fails takes nothing of the account: it stays connected and whole, and its events stay guarded", async () => {
    const bench = await twoAccounts()
    const before = [...ACCOUNT_TABLES, "source_account" as const].map((table) => rows(bench.db, table))
    bench.db.exec("CREATE TRIGGER refuse_chunks BEFORE DELETE ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")

    expect([...ACCOUNT_TABLES, "source_account" as const].map((table) => rows(bench.db, table))).toEqual(before)
    expect(readAccount(bench.db, ACCOUNT)).toMatchObject({ status: "connected" })
    expect(() => bench.db.run("DELETE FROM source_event WHERE account_id = ?", ACCOUNT)).toThrow(
      "source_event is append-only: rows are removed only with a disconnected account"
    )
  })

  test("a removal that failed can be tried again, and then removes the account", async () => {
    const bench = await twoAccounts()
    bench.db.exec("CREATE TRIGGER refuse_chunks BEFORE DELETE ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")
    bench.db.exec("DROP TRIGGER refuse_chunks")

    disconnectAccount(bench, ACCOUNT)

    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })
})

describe("a removal that was asked for and is not done", () => {
  test("stays asked for when it fails: its request waits in the job queue, due at once", async () => {
    const bench = await twoAccounts()
    bench.clock.advance(MINUTE)
    refuseDeletes(bench, "chunk")

    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")

    expect(requests(bench)).toEqual([
      { key: ACCOUNT, payload: JSON.stringify({ accountId: ACCOUNT }), status: "pending", attempts: 0, runAt: at(1), lastError: null }
    ])
  })

  test("is finished by the background work, which takes the request with the account", async () => {
    const bench = await twoAccounts()
    const refusal = refuseDeletes(bench, "chunk")
    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")
    refusal.allow()

    expect(await drain(bench, disconnectHandlers(bench))).toEqual({ done: 1, failed: 0 })

    expect(held(bench, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(held(bench, OTHER_ACCOUNT)).toEqual([4, 3, 2, 1, 1])
    expect(rows(bench.db, "job")).toEqual([])
  })

  test("that the background work cannot finish either leaves the account whole, and is tried again after a while", async () => {
    const bench = await twoAccounts()
    refuseDeletes(bench, "chunk")
    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")

    expect(await drain(bench, disconnectHandlers(bench))).toEqual({ done: 0, failed: 1 })

    expect(held(bench, ACCOUNT)).toEqual([4, 3, 2, 1, 1])
    expect(readAccount(bench.db, ACCOUNT)).toMatchObject({ status: "connected" })
    expect(requests(bench)).toMatchObject([
      { key: ACCOUNT, status: "pending", attempts: 1, runAt: at(0, 30), lastError: "ERR_SQLITE_ERROR" }
    ])
  })

  test("leaves no request behind once it is done, whether the account was there or not", async () => {
    const bench = await twoAccounts()

    disconnectAccount(bench, ACCOUNT)
    disconnectAccount(bench, "acct-nobody")

    expect(rows(bench.db, "job")).toEqual([])
  })

  test("takes its request away in the transaction that removes the account: when that fails, nothing is removed", async () => {
    const bench = await twoAccounts()
    const before = [...ACCOUNT_TABLES, "source_account" as const].map((table) => rows(bench.db, table))
    refuseDeletes(bench, "job")

    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")

    expect([...ACCOUNT_TABLES, "source_account" as const].map((table) => rows(bench.db, table))).toEqual(before)
    expect(requests(bench)).toHaveLength(1)
  })

  test("takes a request that had failed for good away too, once the removal is asked for again and done", async () => {
    const bench = await twoAccounts()
    const refusal = refuseDeletes(bench, "chunk")
    expect(() => disconnectAccount(bench, ACCOUNT)).toThrow("refused by the test")
    const tried = await drain(bench, disconnectHandlers(bench), { ignoreDelays: true })
    const givenUp = requests(bench)
    refusal.allow()

    disconnectAccount(bench, ACCOUNT)

    expect(tried).toEqual({ done: 0, failed: 5 })
    expect(givenUp).toMatchObject([{ key: ACCOUNT, status: "failed", attempts: 5 }])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(rows(bench.db, "job")).toEqual([])
  })
})

describe("disconnectHandlers", () => {
  test("a request that names no account fails, and is kept for another try", async () => {
    const bench = await twoAccounts()
    enqueue(bench, { kind: DISCONNECT_JOB, key: "by-hand", payload: { account: ACCOUNT } })

    expect(await drain(bench, disconnectHandlers(bench))).toEqual({ done: 0, failed: 1 })

    expect(requests(bench)).toMatchObject([{ key: "by-hand", status: "pending", attempts: 1, runAt: at(0, 30), lastError: "ZodError" }])
    expect(held(bench, ACCOUNT)).toEqual([4, 3, 2, 1, 1])
  })
})
