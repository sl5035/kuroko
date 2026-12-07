import { describe, expect, onTestFinished, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { appendBatch } from "../../src/ingest/append"
import { derivationHandlers } from "../../src/ingest/derive"
import { disconnectAccount, disconnectHandlers, DISCONNECT_JOB, REMOVAL_STEPS } from "../../src/ingest/disconnect"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { drain, enqueue } from "../../src/ingest/jobs"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { seededRandom } from "../../src/platform/random"
import { finishAnswer, insertAnswer, openDatabase, openStore, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger, type TestCore } from "../../src/testing/index"
import { ACCOUNT, assertIndexInStep, at, connect, document, issue, message, OTHER_ACCOUNT, START } from "../ingest/support"
import { filesHolding, ownTempHome, startProcess, temporary } from "../platform/support"
import { eventLoopTurn, ownTestCore } from "../server/support"

const HELD_TABLES = ["source_event", "object_head", "chunk", "sync_stream", "sync_failure"]
const NOTES = 40
// The most rows one step of a removal takes, of any table, and the most chunks.
const MOST_A_STEP = Math.max(...REMOVAL_STEPS.map((step) => step.rows))
const CHUNKS_A_STEP = REMOVAL_STEPS.find((step) => step.table === "chunk")?.rows ?? 0

/** How many rows each table holds for an account. */
function held(db: Db, accountId: string): number[] {
  return HELD_TABLES.map(
    (table) => db.get<{ held: number }>(`SELECT count(*) AS held FROM ${table} WHERE account_id = ?`, accountId)?.held ?? -1
  )
}

/** So many short notes, each a chunk of its own, all telling of herons. */
function notes(count: number): SourceEvent[] {
  return Array.from({ length: count }, (_, n) => document(`note-${n}`, { title: `Note ${n}`, text: `The heron count stood at ${n}.` }))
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
  // Cut into chunks, and each issue's facts read: nothing waits in the queue but what a test puts there.
  await drain(seams, { ...derivationHandlers(seams), ...factDerivationHandlers(seams) }, { ignoreDelays: true })
  return { temp, db, seams }
}

/** A connection of the test's own to a running core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** What a removal that came to its end leaves queued: the emptying of the database's log file, which waits for further erasures. */
const LOG_TO_EMPTY = { jobs: { pending: 1, running: 0, failed: 0 }, queued: [{ kind: TRUNCATE_LOG_JOB }] }

/** How many jobs a core says it has, and which kinds its queue holds. */
async function queueOf({ client }: TestCore, own: Db) {
  return { jobs: (await client.call("health", {})).jobs, queued: own.all("SELECT kind FROM job") }
}

/**
 * Lets a core's background work go on, one job each time its clock lets it, until no step of a removal is queued. Returns
 * what the account held after each job, and what the core answered a call with meanwhile.
 */
async function whileItWorks({ client, platform }: TestCore, own: Db, accountId: string) {
  const left: number[][] = []
  const answers: unknown[] = []
  while ((own.get<{ jobs: number }>("SELECT count(*) AS jobs FROM job WHERE kind = 'disconnect'")?.jobs ?? 0) > 0) {
    answers.push((await client.call("health", {})).jobs)
    platform.clock.advance(0)
    await eventLoopTurn()
    left.push(held(own, accountId))
  }
  return { left, answers }
}

/** The greatest number of rows that went, of all tables together, between two of the moments given. */
function mostTaken(left: number[][]): number {
  const total = (rows: number[] | undefined): number => (rows ?? []).reduce((sum, count) => sum + count, 0)
  return Math.max(...left.slice(1).map((after, index) => total(left[index]) - total(after)))
}

describe("a core started on a data folder in which the removal of an account was begun", () => {
  test("serves at once and takes the account away a step at a time, answering calls and leaving the other account whole", async () => {
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, notes(NOTES)],
      [OTHER_ACCOUNT, [document("note-kept", { text: "The heron census is kept." })]]
    ])
    disconnectAccount(seams, ACCOUNT)
    const asked = held(db, ACCOUNT)
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client } = testCore
    const own = ownConnection(testCore)
    const atStart = held(own, ACCOUNT)
    const listed = await client.call("sources.list", {})
    const found = (await client.call("search.query", { query: "heron", limit: 50 })).hits.map((hit) => hit.title)
    const { left, answers } = await whileItWorks(testCore, own, ACCOUNT)

    expect(asked).toEqual([NOTES, NOTES, NOTES, 1, 0])
    // The start took one step and no more: the core was serving while nearly all of the account was still there.
    expect(atStart).toEqual([NOTES, NOTES, NOTES - CHUNKS_A_STEP, 1, 0])
    expect(listed).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: 1, chunks: 1 }] })
    expect(listed.accounts).toHaveLength(1)
    expect(found).toEqual(["Launch plan"])
    expect(left.length).toBeGreaterThan(5)
    expect(mostTaken([atStart, ...left])).toBeLessThanOrEqual(MOST_A_STEP)
    expect(answers).toEqual(left.map(() => ({ pending: 1, running: 0, failed: 0 })))
    expect(left.at(-1)).toEqual([0, 0, 0, 0, 0])
    expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
    expect(held(own, OTHER_ACCOUNT)).toEqual([1, 1, 1, 1, 0])
    expect(await queueOf(testCore, own)).toEqual(LOG_TO_EMPTY)
    assertIndexInStep(own)
  })

  test("tells whoever asked to hear of it which answer lost its lines to the removal, once they are erased, and names no answer of another account", async () => {
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, notes(1)],
      [OTHER_ACCOUNT, notes(1)]
    ])
    const text = "The heron count stood at 0 [E1]"
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    for (const [id, accountId] of [
      ["answer-of-the-account", ACCOUNT],
      ["answer-of-the-other", OTHER_ACCOUNT]
    ] as const) {
      insertAnswer(db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "How many herons?", promptVersion: "p" })
      const objects = [{ accountId, source: "gdrive", objectId: "note-0" }]
      finishAnswer(db, id, { state: "cited", reason: null, text, lines: null, checkVersion: null, timings, citations: [], objects })
    }
    disconnectAccount(seams, ACCOUNT)
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const own = ownConnection(testCore)
    const stored = (): unknown[] => own.all("SELECT id, text FROM answer ORDER BY id")
    const changes: { answerIds: string[]; stored: unknown[] }[] = []
    testCore.client.on("answers.changed", ({ answerIds }) => void changes.push({ answerIds, stored: stored() }))
    await testCore.client.subscribe(["answers.changed"])
    // The start took the account's one chunk and no more: what the answers said is still there for a step to take.
    const atStart = stored()
    await whileItWorks(testCore, own, ACCOUNT)
    await testCore.client.call("health", {})

    const erased = [
      { id: "answer-of-the-account", text: null },
      { id: "answer-of-the-other", text }
    ]
    expect(atStart).toEqual(erased.map((answer) => ({ ...answer, text })))
    expect(changes).toEqual([{ answerIds: ["answer-of-the-account"], stored: erased }])
    expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
  })

  test("empties the database's log file two seconds after the last step, and then no file of the data folder holds the account's text", async () => {
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, notes(NOTES)],
      [OTHER_ACCOUNT, [document("note-kept", { text: "The quokka census is kept." })]]
    ])
    disconnectAccount(seams, ACCOUNT)
    db.close()
    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { platform } = testCore
    const own = ownConnection(testCore)
    await whileItWorks(testCore, own, ACCOUNT)
    const whenItWasGone = { accounts: own.all("SELECT id FROM source_account"), files: filesHolding(testCore.home, "heron count stood") }

    platform.clock.advance(1_999)
    const justBefore = { ...(await queueOf(testCore, own)), files: filesHolding(testCore.home, "heron count stood") }
    platform.clock.advance(1)
    const after = await queueOf(testCore, own)

    // Every row is gone, and both files still hold its text: the database file until the log is copied into it, and the
    // log, which holds the pages as they were, until it is emptied.
    const stillHeld = ["db/kuroko.db", "db/kuroko.db-wal"]
    expect(whenItWasGone).toEqual({ accounts: [{ id: OTHER_ACCOUNT }], files: stillHeld })
    expect(justBefore).toEqual({ ...LOG_TO_EMPTY, files: stillHeld })
    expect(after).toEqual({ jobs: { pending: 0, running: 0, failed: 0 }, queued: [] })
    expect(filesHolding(testCore.home, "heron count stood")).toEqual([])
    expect(filesHolding(testCore.home, "quokka census")).toContain("db/kuroko.db")
  })

  test("takes up a removal that was queued with the account still marked connected, and is serving before that removal is done", async () => {
    const objects = [issue("issue-1"), message("m1", { text: "The rollout starts on Monday." }), ...notes(NOTES)]
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, objects],
      [OTHER_ACCOUNT, objects]
    ])
    // The request alone, as an earlier build left it when it was cut short: nothing says yet that the account is on its way out.
    enqueue(seams, { kind: DISCONNECT_JOB, key: ACCOUNT, payload: { accountId: ACCOUNT } })
    const queued = held(db, ACCOUNT)
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client } = testCore
    const own = ownConnection(testCore)
    const atStart = { held: held(own, ACCOUNT), accounts: own.all("SELECT id, status FROM source_account ORDER BY id") }
    const hits = (await client.call("search.query", { query: "signing keys rollout", limit: 50 })).hits
    const { left } = await whileItWorks(testCore, own, ACCOUNT)

    expect(queued).toEqual([NOTES + 2, NOTES + 2, NOTES + 2, 1, 0])
    expect(atStart.held[0]).toBe(NOTES + 2)
    expect(atStart.held[2]).toBeGreaterThan(NOTES / 2)
    expect(atStart.accounts).toEqual([
      { id: OTHER_ACCOUNT, status: "connected" },
      { id: ACCOUNT, status: "disconnected" }
    ])
    expect(hits).toHaveLength(2)
    expect(left.at(-1)).toEqual([0, 0, 0, 0, 0])
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: NOTES + 2 }] })
    expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
  })

  test("asks again for a removal whose request had failed for good, and finishes it", async () => {
    const objects = [issue("issue-1"), message("m1", { text: "The rollout starts on Monday." })]
    const { temp, db, seams } = await storeHolding([
      [ACCOUNT, objects],
      [OTHER_ACCOUNT, objects]
    ])
    db.exec("CREATE TRIGGER refuse_chunks BEFORE DELETE ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    disconnectAccount(seams, ACCOUNT)
    const tried = await drain(seams, disconnectHandlers(seams), { ignoreDelays: true })
    db.exec("DROP TRIGGER refuse_chunks")
    const givenUp = { held: held(db, ACCOUNT), requests: db.all("SELECT kind, key, status, attempts FROM job") }
    db.close()

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client } = testCore
    const own = ownConnection(testCore)
    const { left } = await whileItWorks(testCore, own, ACCOUNT)

    // The first run took what the timeline held of the account's issue; every run after it met the refusal.
    expect(tried).toEqual({ done: 1, failed: 5 })
    expect(givenUp).toEqual({ held: [2, 2, 2, 1, 0], requests: [{ kind: "disconnect", key: ACCOUNT, status: "failed", attempts: 5 }] })
    expect(left.at(-1)).toEqual([0, 0, 0, 0, 0])
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: 2, chunks: 2 }] })
    expect((await client.call("search.query", { query: "signing keys rollout" })).hits).toHaveLength(2)
    expect(await queueOf(testCore, own)).toEqual(LOG_TO_EMPTY)
    expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
  })

  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  test(
    "finishes a removal that a kill cut short in the middle of a step, in the process that was doing it",
    { timeout: 60_000 },
    async () => {
      const STEPS_TAKEN = 2
      const { temp, db } = await storeHolding([
        [ACCOUNT, notes(NOTES)],
        [OTHER_ACCOUNT, [document("note-kept", { text: "The quokka census is kept." })]]
      ])
      const before = held(db, ACCOUNT)

      const remover = startProcess("test/component/remove-account.ts", [temporary(temp.home), ACCOUNT, String(STEPS_TAKEN)])
      remover.stdout.setEncoding("utf8")
      const ended = new Promise((resolve) => remover.once("close", resolve))
      // The process says so once it holds the request and has deleted, and not committed, what its next step takes.
      const said = await Promise.race([new Promise((resolve) => remover.stdout.once("data", resolve)), ended])
      remover.kill("SIGKILL")
      await ended
      const left = {
        signal: remover.signalCode,
        held: held(db, ACCOUNT),
        accounts: db.all("SELECT id, status FROM source_account ORDER BY id"),
        requests: db.all("SELECT kind, key, status, locked_until IS NOT NULL AS isHeld FROM job")
      }
      db.close()

      const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
      const { client } = testCore
      const own = ownConnection(testCore)
      const atStart = held(own, ACCOUNT)
      const { left: afterEachJob } = await whileItWorks(testCore, own, ACCOUNT)

      // The steps the process finished stand, and the one it died in took nothing: its request is still held, as by a runner.
      expect(said).toBe(`removing ${CHUNKS_A_STEP}\n`)
      expect(before).toEqual([NOTES, NOTES, NOTES, 1, 0])
      expect(left).toEqual({
        signal: "SIGKILL",
        held: [NOTES, NOTES, NOTES - STEPS_TAKEN * CHUNKS_A_STEP, 1, 0],
        accounts: [
          { id: OTHER_ACCOUNT, status: "connected" },
          { id: ACCOUNT, status: "disconnected" }
        ],
        requests: [{ kind: "disconnect", key: ACCOUNT, status: "running", isHeld: 1 }]
      })
      // The core lets go of the dead process's hold and takes the next step as it starts.
      expect(atStart).toEqual([NOTES, NOTES, NOTES - (STEPS_TAKEN + 1) * CHUNKS_A_STEP, 1, 0])
      expect(afterEachJob.at(-1)).toEqual([0, 0, 0, 0, 0])
      expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: OTHER_ACCOUNT, events: 1, chunks: 1 }] })
      expect(await queueOf(testCore, own)).toEqual(LOG_TO_EMPTY)
      expect(own.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
      assertIndexInStep(own)
    }
  )
})
