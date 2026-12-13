import type { Client, MethodResult } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { isoTime } from "../../src/ingest/encoding"
import { chunksHolding } from "../../src/store/chunks"
import { openDatabase, type Db } from "../../src/store/index"
import { FakeClock, type ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { afterMs, HOUR, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { checkEnded, ownTestCore } from "../server/support"
import { replyText, SMALL_REPLIES } from "./smallReplies"

/** An account as sources.list lists it. */
export type Listed = MethodResult<"sources.list">["accounts"][number]

/** The token a test hands a core for an account of the tracker. */
export const TOKEN = "made-up-quoll-token"

/** A clock set to the moment every test here starts its first core at. */
export function clockAtStart(): FakeClock {
  return new FakeClock(START + HOUR)
}

/** The time so many milliseconds after the moment a test started its first core at. */
export function sinceStart(ms: number): string {
  return afterMs(HOUR + ms)
}

/** A whole core that serves the development methods over a tracker, with a client that hears of changed accounts. */
export async function coreOver(tracker: ScriptedSource, clock: FakeClock, temp: TempHome = ownTempHome()): Promise<TestCore> {
  const testCore = await ownTestCore({ devMethods: true, clock, connectors: { ...CONNECTORS, fixture: tracker.entry } }, temp)
  await testCore.client.subscribe(["sources.changed"])
  return testCore
}

/** The key of the unit whose chunks hold an object. */
export function unitOf(db: Db, object: { source: string; objectId: string }): string | undefined {
  return chunksHolding(db, object)[0]?.unitKey
}

/** Puts every unit a core lists to the model once, in the listing's order, each answered by the reply written for the small workspace. */
export async function readEveryUnit({
  client,
  providers,
  db,
  accountId
}: Pick<TestCore, "client" | "providers"> & { db: Db; accountId: string }): Promise<MethodResult<"dev.extractUnit">[]> {
  const { units } = await client.call("dev.listUnits", { accountId })
  const readings: MethodResult<"dev.extractUnit">[] = []
  for (const unit of units) {
    const written = SMALL_REPLIES.find((reply) => unitOf(db, reply) === unitOf(db, unit))
    if (written === undefined) throw new Error("a unit the core lists has no reply written for it")
    providers.openai.extractReply([replyText(written)])
    readings.push(await client.call("dev.extractUnit", { accountId, ...unit }))
  }
  return readings
}

/** A connection of the test's own to a core's database, which stays open when that core is stopped and another started on its folder. */
export function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/**
 * How many vectors each index of a core holds in its two tables of the vector extension, which `health` does not read: it counts
 * the core's note of which chunk has a vector.
 */
export function vectorsHeld({ core, platform }: TestCore): number[] {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  try {
    const tables = db.all<{ name: string }>("SELECT name FROM vector_index ORDER BY name").flatMap(({ name }) => [name, `${name}_full`])
    return tables.map((table) => db.get<{ vectors: number }>(`SELECT count(*) AS vectors FROM ${table}`)?.vectors ?? -1)
  } finally {
    db.close()
  }
}

/** Stops a core and leaves its folder where it is, for the next core to start on. */
export async function stopped({ core, client }: TestCore): Promise<void> {
  await core.stop()
  await client.closed
}

/** Asks for a check of an account, and resolves with the account as it is listed once the check has ended. */
export async function checked(client: Client, accountId: string): Promise<Listed> {
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  return ended
}

/** Connects an account of the tracker, hands the core its token and has it checked: its id, once that check has ended. */
export async function checkedAccount({ client }: TestCore): Promise<string> {
  const { accountId } = await client.call("sources.connect", { source: "fixture" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  await checked(client, accountId)
  return accountId
}

/** A core over a tracker with one account of it, checked and with its token held: what it reads is still to be chosen. */
export async function withAccount(tracker: ScriptedSource, clock: FakeClock, temp?: TempHome) {
  const testCore = await coreOver(tracker, clock, temp)
  return { testCore, client: testCore.client, db: ownConnection(testCore), accountId: await checkedAccount(testCore) }
}

/**
 * Gives the background work its turns with no time passing: it rests on the clock after each job, and takes one that is due at
 * each turn. For a source that is scripted, whose answers wait on nothing but the clock.
 */
export async function settled({ client, platform }: TestCore, turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    platform.clock.advance(0)
    await client.call("health", {})
  }
}

/** Gives the background work its turns, with no time passing, until `done` says so: a wait that never ends fails the test in words. */
export async function until(testCore: TestCore, done: () => boolean): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (done()) return
    await settled(testCore, 1)
  }
  throw new Error("what the test waits for did not come about")
}

/** Lets the background work take every job whose time has come, with no time passing: one that waits for a later time is left. */
export function caughtUp(testCore: TestCore, db: Db): Promise<void> {
  const now = isoTime(testCore.platform.clock.now())
  const dueOrUnderWay = "SELECT 1 FROM job WHERE status = 'running' OR (status = 'pending' AND run_at <= ?) LIMIT 1"
  return until(testCore, () => db.get(dueOrUnderWay, now) === undefined)
}

/** Every job the queue holds, by kind and key and then in the order they were made. */
export function jobs(db: Db): { kind: string; key: string; status: string; attempts: number; runAt: string }[] {
  return db.all("SELECT kind, key, status, attempts, run_at AS runAt FROM job ORDER BY kind, key, rowid")
}

/** The highest number the meter gave a model call so far: the rows written after it have higher ones. */
export function lastCallRow(db: Db): number {
  return db.get<{ rowid: number }>("SELECT coalesce(max(rowid), 0) AS rowid FROM model_call")?.rowid ?? 0
}

/** The model calls the meter kept after the one numbered `rowid`, with who each was for and what it was made for. */
export function callsAfter(db: Db, rowid: number): { role: string; budget: string; purposeRef: string | null }[] {
  return db.all("SELECT role, budget, purpose_ref AS purposeRef FROM model_call WHERE rowid > ? ORDER BY rowid", rowid)
}

/** The role and the class of each call of these that was made for this purpose, sorted: calls can end in any order. */
export function callsFor(calls: ReturnType<typeof callsAfter>, purposeRef: string | null): string[] {
  return calls
    .filter((call) => call.purposeRef === purposeRef)
    .map(({ role, budget }) => `${role} ${budget}`)
    .sort()
}

/** A job of an account as the queue holds it while it waits, due so long after the test's start. */
export function waiting(kind: "check" | "sync" | "refetch" | "sweep", key: string, dueAfterMs: number) {
  return { kind, key, status: "pending", attempts: 0, runAt: sinceStart(dueAfterMs) }
}

/** The ids the tracker was asked for by id, call by call. */
export function fetched(tracker: ScriptedSource): string[][] {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [call.items.map((item) => item.objectId)] : []))
}

/** The records a core's log holds of jobs whose run failed. */
export function failedJobs({ platform }: TestCore) {
  return platform.logger.records.filter(({ event }) => event === "job_failed")
}
