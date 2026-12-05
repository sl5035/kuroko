import { describe, expect, test } from "vitest"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { indexHandlers } from "../../src/server/index"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  openBench,
  OTHER_ACCOUNT,
  rows,
  search,
  START,
  TurnHoldingClock,
  type Bench
} from "../ingest/support"
import { eventLoopTurn, greetedPeer, serveRpc, successOf } from "./support"

const NOT_WRITTEN = "Nobody wrote this down."

/** The index methods on a socket, over the bench's store; `wakes` counts the calls to the background work. */
async function rebuilding(bench: Bench) {
  const wakes: string[] = []
  const { socketPath, logger } = await serveRpc(indexHandlers({ ...bench, wake: () => void wakes.push("wake") }))
  const peer = await greetedPeer(socketPath)
  return { rpcLogger: logger, wakes, rebuild: () => peer.request(1, "index.rebuild", {}) }
}

/** A bench whose two accounts hold chunks: an issue and a thread in one, a document in the other. */
async function twoAccounts(): Promise<Bench> {
  const bench = openBench()
  connect(bench.db, OTHER_ACCOUNT)
  append(bench, [issue("issue-1"), message("m1"), message("m2", { parentId: "m1", text: "Monday works." })])
  append(bench, [document("doc-1")], { accountId: OTHER_ACCOUNT })
  await deriveQueued(bench)
  return bench
}

describe("index.rebuild", () => {
  test("cuts the chunks of every account again from the log, and answers with what each account then holds", async () => {
    const bench = await twoAccounts()
    const before = rows(bench.db, "chunk")
    bench.db.run("UPDATE chunk SET text = ?", NOT_WRITTEN)
    const { rebuild } = await rebuilding(bench)

    expect(await rebuild()).toEqual(
      successOf(1, {
        accounts: [
          { accountId: OTHER_ACCOUNT, units: 1, chunks: 1, failed: 0 },
          { accountId: ACCOUNT, units: 2, chunks: 2, failed: 0 }
        ]
      })
    )

    expect(before).toHaveLength(3)
    expect(rows(bench.db, "chunk")).toEqual(before)
    expect(search(bench.db, "nobody")).toEqual([])
    assertIndexInStep(bench.db)
  })

  test("answers with no account when none is connected", async () => {
    const bench = openBench()
    bench.db.run("DELETE FROM source_account")

    expect(await (await rebuilding(bench)).rebuild()).toEqual(successOf(1, { accounts: [] }))
  })

  test("leaves an account whose removal was asked for out of its answer, and that account's chunks as they are", async () => {
    const bench = await twoAccounts()
    bench.db.run("UPDATE chunk SET text = ?", NOT_WRITTEN)
    disconnectAccount(bench, OTHER_ACCOUNT)
    const { rebuild } = await rebuilding(bench)

    expect(await rebuild()).toEqual(successOf(1, { accounts: [{ accountId: ACCOUNT, units: 2, chunks: 2, failed: 0 }] }))

    expect(search(bench.db, "nobody")).toEqual([NOT_WRITTEN])
  })

  test("cuts nothing more of an account whose removal is asked for while it is being rebuilt", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = { ...(await twoAccounts()), clock }
    bench.db.run("UPDATE chunk SET text = ?", NOT_WRITTEN)
    const { rebuild } = await rebuilding(bench)

    const answered = { over: false }
    const answer = rebuild().finally(() => (answered.over = true))
    // The rebuild waits for its turn after the one unit of the other account; this account's two units are still to come.
    while (clock.waiting === 0) await eventLoopTurn()
    disconnectAccount(bench, ACCOUNT)
    while (!answered.over) {
      clock.release()
      await eventLoopTurn()
    }

    expect(await answer).toMatchObject({
      result: {
        accounts: [
          { accountId: OTHER_ACCOUNT, chunks: 1 },
          { accountId: ACCOUNT, chunks: 0 }
        ]
      }
    })
    expect(search(bench.db, "nobody")).toEqual([NOT_WRITTEN, NOT_WRITTEN])
    expect(bench.db.all("SELECT DISTINCT account_id AS id FROM chunk WHERE text <> ?", NOT_WRITTEN)).toEqual([{ id: OTHER_ACCOUNT }])
  })

  test("tells the background work once the chunks are cut, also when the rebuild failed on the way", async () => {
    const done = await rebuilding(await twoAccounts())
    const broken = openBench()
    append(broken, [issue("issue-1")])
    await deriveQueued(broken)
    // Without the table that says which objects are live, a rebuild cannot so much as list what to cut.
    broken.db.exec("DROP TABLE object_head")
    const failed = await rebuilding(broken)

    await done.rebuild()
    const refusal = await failed.rebuild()

    expect(done.wakes).toEqual(["wake"])
    expect(refusal).toMatchObject({ error: { data: { code: "internal" } } })
    expect(failed.wakes).toEqual(["wake"])
  })

  test("says how many units of an account could not be derived, and rebuilds the rest", async () => {
    const bench = openBench()
    // The message's time is no real instant, so the key of its unit cannot be read back.
    append(bench, [issue("issue-1"), message("m1", { createdAt: "2026-13-45T25:61:61.000Z" })])
    await deriveQueued(bench)
    bench.db.run("UPDATE chunk SET text = ?", NOT_WRITTEN)
    const { rebuild } = await rebuilding(bench)

    expect(await rebuild()).toEqual(successOf(1, { accounts: [{ accountId: ACCOUNT, units: 1, chunks: 1, failed: 1 }] }))

    expect(search(bench.db, "nobody")).toEqual([])
  })

  test("logs counts and the account's id, and nothing of what the chunks hold", async () => {
    const bench = await twoAccounts()
    const { rebuild, rpcLogger } = await rebuilding(bench)

    await rebuild()

    expect(bench.logger.records.map((record) => [record.event, record.fields.accountId])).toEqual([
      ["index_rebuilt", OTHER_ACCOUNT],
      ["index_rebuilt", ACCOUNT]
    ])
    for (const logger of [bench.logger, rpcLogger]) logger.assertNoContent(["rollout", "Monday", "Launch plan", "signing keys", "issue-1"])
  })
})
