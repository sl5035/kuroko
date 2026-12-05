import { describe, expect, onTestFinished, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { appendBatch } from "../../src/ingest/append"
import { derivationHandlers } from "../../src/ingest/derive"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { drain } from "../../src/ingest/jobs"
import { seededRandom } from "../../src/platform/random"
import { openDatabase, openStore, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger, type TestCore } from "../../src/testing/index"
import { ACCOUNT, assertIndexInStep, at, connect, document, issue, message, OTHER_ACCOUNT, START } from "../ingest/support"
import { ownTempHome, startProcess, temporary } from "../platform/support"
import { eventLoopTurn, ownTestCore } from "../server/support"

const HELD_TABLES = ["source_event", "object_head", "chunk", "sync_stream", "sync_failure"]
// Enough made-up text that taking it out of the store and its index takes far longer than a kill takes to arrive.
const LONG_NOTES = 600
const WORDS_PER_NOTE = 400

/** How many rows each table holds for an account. */
function held(db: Db, accountId: string): unknown[] {
  return HELD_TABLES.map((table) => db.get<{ held: number }>(`SELECT count(*) AS held FROM ${table} WHERE account_id = ?`, accountId)?.held)
}

/** A data folder whose store holds the given events, each lot in an account of its own and all of it cut into chunks. */
async function storeHolding(lots: [accountId: string, events: SourceEvent[]][]) {
  const temp = ownTempHome()
  const clock = new FakeClock(START)
  const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
  const seams = { db, clock, random: seededRandom(7), logger: new MemoryLogger() }
  for (const [accountId, events] of lots) {
    connect(db, accountId)
    appendBatch(seams, { accountId, stream: "main", batch: { events, cursor: 1, failures: [] }, windowEnd: at(0) })
  }
  await drain(seams, derivationHandlers(seams), { ignoreDelays: true })
  return { temp, db, seams }
}

/** A connection of the test's own to a running core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

describe("a core started on a data folder in which the removal of an account was cut short", () => {
  test("finishes a removal that failed part-way at once, and leaves the other account whole", async () => {
    const objects = [issue("issue-1"), message("m1", { text: "The rollout starts on Monday." })]
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, objects],
      [OTHER_ACCOUNT, objects]
    ])
    db.exec("CREATE TRIGGER refuse_chunks BEFORE DELETE ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    expect(() => disconnectAccount(seams, ACCOUNT)).toThrow("refused by the test")
    db.exec("DROP TRIGGER refuse_chunks")
    const leftWhole = held(db, ACCOUNT)
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client } = testCore
    const own = ownConnection(testCore)

    expect(leftWhole).toEqual([2, 2, 2, 1, 0])
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: 2, chunks: 2 }] })
    expect((await client.call("search.query", { query: "signing keys rollout" })).hits).toHaveLength(2)
    expect(await client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    expect(held(own, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
  })

  // Cutting hundreds of long notes into chunks, starting a process and taking the notes out again takes seconds.
  test("finishes a removal that a kill cut short in the process that was doing it", { timeout: 60_000 }, async () => {
    const words = (note: number): string =>
      Array.from({ length: WORDS_PER_NOTE }, (_, word) => `heron${(note * 31 + word * 7) % 5000}`).join(" ")
    const { temp, db } = await storeHolding([
      [ACCOUNT, Array.from({ length: LONG_NOTES }, (_, note) => document(`note-${note}`, { text: words(note) }))],
      [OTHER_ACCOUNT, [document("note-kept", { text: "The quokka census is kept." })]]
    ])
    const before = held(db, ACCOUNT)
    const requests = (): unknown[] => db.all("SELECT kind, key, status FROM job")

    const remover = startProcess("test/component/remove-account.ts", [temporary(temp.home), ACCOUNT])
    const said: string[] = []
    remover.stdout.setEncoding("utf8").on("data", (text: string) => said.push(text))
    const ended = new Promise((resolve) => remover.once("close", resolve))
    // The removal is asked for in the store before anything is removed: from then on the kill lands in the middle of it.
    while (requests().length === 0 && remover.exitCode === null) await eventLoopTurn()
    remover.kill("SIGKILL")
    await ended
    const left = { said: said.join(""), signal: remover.signalCode, held: held(db, ACCOUNT), requests: requests() }
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client } = testCore
    const own = ownConnection(testCore)

    // The process had begun the removal and never said that it was done: the account was whole, and its removal asked for.
    expect(left).toEqual({
      said: "removing\n",
      signal: "SIGKILL",
      held: before,
      requests: [{ kind: "disconnect", key: ACCOUNT, status: "pending" }]
    })
    expect(before[0]).toBe(LONG_NOTES)
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: 1, chunks: 1 }] })
    expect(await client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    expect(held(own, ACCOUNT)).toEqual([0, 0, 0, 0, 0])
    assertIndexInStep(own)
  })
})
