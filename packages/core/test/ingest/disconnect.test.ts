import { describe, expect, test } from "vitest"
import { disconnectAccount } from "../../src/ingest/disconnect"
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

  test("a removal that fails changes nothing: the account stays connected and whole, and its events stay guarded", async () => {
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
