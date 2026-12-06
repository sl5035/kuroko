import { type Client, type MethodResult, SECRET_NAMES } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import { SecretNotHeldError } from "../../src/connectors/errors"
import { type BuildOptions, CONNECTORS, type ConnectorRegistry } from "../../src/connectors/registry"
import { openDatabase, type Db } from "../../src/store/index"
import { ScriptedSource, type TestCore } from "../../src/testing/index"
import { filesHolding } from "../platform/support"
import { checkEnded, clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const TOKEN = "made-up-quoll-token"
const OTHER_TOKEN = "made-up-numbat-token"
const NOT_THE_CORES = "no account of that id is the core's to change"
// The id of an account a core connects: 26 characters of Crockford's base 32.
const ACCOUNT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** How a core lists an account it has just connected, of a source that keeps one secret: nothing is held, checked or chosen. */
function asConnected(accountId: string, label = "fixture"): Listed {
  return {
    accountId,
    source: "fixture",
    label,
    status: "connected",
    managed: true,
    configured: false,
    containers: [],
    since: null,
    identity: null,
    checking: false,
    check: null,
    secrets: [{ slot: "token", held: false }],
    candidate: null,
    streams: [],
    events: 0,
    chunks: 0,
    failures: 0
  }
}

/** A registry with a scripted source in the fixture's place, as a core that serves the development methods is handed one. */
function withScripted(tracker: ScriptedSource): ConnectorRegistry {
  return { ...CONNECTORS, fixture: tracker.entry }
}

/** Asks to hear of changed accounts, and keeps the accounts each event names in the order the client hears them. */
async function hearing(client: Client): Promise<string[][]> {
  const heard: string[][] = []
  client.on("sources.changed", ({ accountIds }) => void heard.push(accountIds))
  await client.subscribe(["sources.changed"])
  return heard
}

/** The account of that id as a core lists it now. */
async function listed(client: Client, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

/** A connection of the test's own to a running core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** The records a core's log holds of its accounts. */
function accountRecords({ platform }: TestCore) {
  return platform.logger.records.filter((record) => record.scope === "sources")
}

describe("a core that connects an account", () => {
  test("connects an account through the registry the core was handed", async () => {
    const tracker = new ScriptedSource()
    const { client } = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const heard = await hearing(client)

    const { accountId } = await client.call("sources.connect", { source: "fixture" })

    expect(accountId).toMatch(ACCOUNT_ID)
    expect(await client.call("sources.list", {})).toEqual({ accounts: [asConnected(accountId)] })
    expect(heard).toEqual([[accountId]])
    // The scripted source built the account's connector, from what a new account stores, and was asked nothing.
    expect(tracker.builds).toEqual([{ config: { containers: [], since: null, options: {} }, baseUrl: undefined }])
    expect(tracker.calls).toEqual([])
  })

  test("the real registry refuses what the scripted one takes", async () => {
    const testCore = await ownTestCore({ devMethods: true })
    const { client } = testCore
    const heard = await hearing(client)

    const refusal = client.call("sources.connect", { source: "fixture" })

    await expect(refusal).rejects.toMatchObject({
      code: "invalid_params",
      message: "the fixture connector's config is invalid: options.path: invalid_type"
    })
    expect([await client.call("sources.list", {}), heard, accountRecords(testCore)]).toEqual([{ accounts: [] }, [], []])
    const { accountId } = await client.call("sources.connect", { source: "fixture", options: { path: SMALL_WORKSPACE } })
    expect(await client.call("sources.list", {})).toEqual({ accounts: [asConnected(accountId)] })
    expect(heard).toEqual([[accountId]])
    // The options are stored as they were given, beside nothing chosen: what a check of the account builds its connector from.
    expect(ownConnection(testCore).all("SELECT id, config_json FROM source_account")).toEqual([
      { id: accountId, config_json: JSON.stringify({ containers: [], since: null, options: { path: SMALL_WORKSPACE } }) }
    ])
  })

  test("refuses the fixture source on a core that serves no development methods", async () => {
    const testCore = await ownTestCore()
    const { client } = testCore
    const heard = await hearing(client)

    const refusal = client.call("sources.connect", { source: "fixture", options: { path: SMALL_WORKSPACE } })

    await expect(refusal).rejects.toMatchObject({
      code: "not_found",
      message: "that source connects only on a core that serves the development methods"
    })
    expect([await client.call("sources.list", {}), heard, accountRecords(testCore)]).toEqual([{ accounts: [] }, [], []])
  })

  test("calls an account by its source's name unless it is given one, and logs neither", async () => {
    const tracker = new ScriptedSource()
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const { client, platform } = testCore
    const label = "The quoll tracker ".padEnd(100, "w")

    const unnamed = await client.call("sources.connect", { source: "fixture" })
    platform.clock.advance(1)
    const named = await client.call("sources.connect", { source: "fixture", label })

    expect(label).toHaveLength(100)
    expect(await client.call("sources.list", {})).toEqual({
      accounts: [asConnected(unnamed.accountId), asConnected(named.accountId, label)]
    })
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId: unnamed.accountId, source: "fixture" } },
      { level: "info", scope: "sources", event: "connected", fields: { accountId: named.accountId, source: "fixture" } }
    ])
    platform.logger.assertNoContent(["quoll", "wwww"])
  })

  test("hands an account's connector its own seams, and the secrets it holds for that account", async () => {
    const tracker = new ScriptedSource()
    const built: BuildOptions<"fixture">[] = []
    const build = (options: BuildOptions<"fixture">) => {
      built.push(options)
      return tracker.entry.build(options)
    }
    const { client, platform } = await ownTestCore({
      devMethods: true,
      connectors: { ...CONNECTORS, fixture: { ...tracker.entry, build } }
    })

    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    const [options] = built
    const unheld = await options?.secret("token").catch((err: unknown) => err)
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })

    expect(built).toHaveLength(1)
    // What reaches a source is the core's own, so that it is held to the core's allow-list, timed by its clock and logged in its log.
    expect(options?.http).toBe(platform.http)
    expect(options?.sockets).toBe(platform.sockets)
    expect(options?.clock).toBe(platform.clock)
    expect(options?.logger).toBe(platform.logger)
    expect(unheld).toBeInstanceOf(SecretNotHeldError)
    expect(await options?.secret("token")).toBe(TOKEN)
  })
})

describe("a core that is handed a secret of an account", () => {
  test("holds a secret in memory alone", async () => {
    const tracker = new ScriptedSource()
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const { client, platform, home } = testCore
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    const heard = await hearing(client)

    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })

    expect(platform.secrets.names().map((name) => [name, platform.secrets.get(name)])).toEqual([[`source.${accountId}.token`, TOKEN]])
    expect(await client.call("sources.list", {})).toEqual({
      accounts: [{ ...asConnected(accountId), secrets: [{ slot: "token", held: true }] }]
    })
    expect(heard).toEqual([[accountId]])
    expect(filesHolding(home, TOKEN)).toEqual([])
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "fixture" } },
      { level: "info", scope: "sources", event: "secret_set", fields: { accountId, slot: "token" } }
    ])
    platform.logger.assertNoContent([TOKEN, "quoll"])
    // A source's secret is no key: the method that says which keys are set goes on naming the keys alone.
    expect(await client.call("secrets.status", {})).toEqual({ secrets: SECRET_NAMES.map((name) => ({ name, set: false })) })
    expect(tracker.calls).toEqual([])
  })

  test("answers not_found for an account it did not connect itself, and holds nothing for it", async () => {
    const { client, platform } = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
    const { accountId } = await client.call("dev.seed", { path: SMALL_WORKSPACE })

    const refusal = client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })

    await expect(refusal).rejects.toMatchObject({ code: "not_found", message: "no account of that id is the core's to change" })
    expect(platform.secrets.names()).toEqual([])
    platform.logger.assertNoContent(["quoll"])
  })
})

describe("a core that checks an account and is told what it reads", () => {
  // What no job fills in yet for a stream, and what a stream says of its reading before any run.
  const NOT_READ = { lastOkAt: null, lastError: null, lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null }

  /** The jobs a core's queue holds, as it stores them. */
  function queued(testCore: TestCore): unknown[] {
    return ownConnection(testCore).all("SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt FROM job")
  }

  test("connect, set the secret, check, configure: then a read of each chosen stream is queued", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues")
    tracker.stream("comments")
    tracker.checking({ pauseMs: 3_000 })
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const { client, platform } = testCore
    const heard = await hearing(client)
    const label = "The okapi tracker"

    const { accountId } = await client.call("sources.connect", { source: "fixture", label })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const held = { ...asConnected(accountId, label), secrets: [{ slot: "token", held: true }] }
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    // The call was answered while its source is still being asked: nothing is known of the credential yet.
    const asked = await listed(client, accountId)
    const early = client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await expect(early).rejects.toMatchObject({
      code: "conflict",
      message: "the account's credential has not passed a check: check it first"
    })
    platform.clock.advance(2_999)
    const nearly = [await listed(client, accountId), [...heard]]
    platform.clock.advance(1)
    const checked = await ended
    const toldOfTheCheck = heard.length
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })

    expect(asked).toEqual({ ...held, checking: true })
    // One event each for the account, its secret and the check that was asked for, and none more until the source has answered.
    expect(nearly).toEqual([{ ...held, checking: true }, [[accountId], [accountId], [accountId]]])
    expect(checked).toEqual({
      ...held,
      identity: { ref: "linear:user:scripted", name: "Scripted Person" },
      check: {
        at: "2025-01-01T00:00:03.000Z",
        error: null,
        answer: {
          problem: null,
          missing: [],
          containers: [
            { id: "issues", name: "issues", visibility: "public" },
            { id: "comments", name: "comments", visibility: "public" }
          ],
          expiresAt: null
        }
      }
    })
    expect(toldOfTheCheck).toBe(4)
    // The one job there is: the check's went as it ended, and nothing reads a stream yet.
    expect(queued(testCore)).toEqual([
      {
        kind: "sync",
        key: `${accountId}:issues`,
        payload: `{"accountId":"${accountId}","stream":"issues"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-01T00:00:03.000Z"
      }
    ])
    expect(await listed(client, accountId)).toEqual({
      ...checked,
      configured: true,
      containers: ["issues"],
      streams: [{ stream: "issues", ...NOT_READ }]
    })
    expect(heard).toEqual([[accountId], [accountId], [accountId], [accountId], [accountId]])
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "fixture" } },
      { level: "info", scope: "sources", event: "secret_set", fields: { accountId, slot: "token" } },
      { level: "info", scope: "sources", event: "checked", fields: { accountId, problem: null, containers: 2 } }
    ])
    platform.logger.assertNoContent([TOKEN, "quoll", "okapi"])
  })

  test("the check job of a running core tells every listener when it has ended", async () => {
    const tracker = new ScriptedSource()
    tracker.checking({ pauseMs: 1_000 })
    const { core, client, platform } = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const other = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => other.close())
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const [heard, heardByOther] = [await hearing(client), await hearing(other)]
    const ended = checkEnded(client, accountId)

    await client.call("sources.check", { accountId })
    // The core answers a connection in order, so by this answer the other connection has heard what the call told.
    await other.call("health", {})
    const asked = [[...heard], [...heardByOther]]
    platform.clock.advance(1_000)
    await ended
    await other.call("health", {})

    expect(asked).toEqual([[[accountId]], [[accountId]]])
    expect([heard, heardByOther]).toEqual([
      [[accountId], [accountId]],
      [[accountId], [accountId]]
    ])
  })

  test("checks the real fixture source with no secret held", async () => {
    const testCore = await ownTestCore({ devMethods: true })
    const { client, platform } = testCore
    await hearing(client)
    const options = { path: SMALL_WORKSPACE }
    const { accountId } = await client.call("sources.connect", { source: "fixture", options })
    const ended = checkEnded(client, accountId)

    await client.call("sources.check", { accountId })
    const checked = await ended
    await client.call("sources.configure", { accountId, containers: ["docs"], since: null })

    // A folder takes no credential: its check passes with none held, names nobody and offers each stream the folder holds.
    expect(checked).toEqual({
      ...asConnected(accountId),
      check: {
        at: "2025-01-01T00:00:00.000Z",
        error: null,
        answer: {
          problem: null,
          missing: [],
          containers: ["docs", "github", "linear", "meetings", "people", "slack"].map((id) => ({ id, name: id, visibility: "public" })),
          expiresAt: null
        }
      }
    })
    expect(platform.secrets.names()).toEqual([])
    expect(queued(testCore)).toEqual([
      {
        kind: "sync",
        key: `${accountId}:docs`,
        payload: `{"accountId":"${accountId}","stream":"docs"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-01T00:00:00.000Z"
      }
    ])
    expect(await listed(client, accountId)).toEqual({
      ...checked,
      configured: true,
      containers: ["docs"],
      streams: [{ stream: "docs", ...NOT_READ }]
    })
    // The options are the ones the account was connected with: what it reads is chosen beside them.
    expect(ownConnection(testCore).all("SELECT config_json FROM source_account")).toEqual([
      { config_json: JSON.stringify({ containers: ["docs"], since: null, options }) }
    ])
  })
})

describe("a core that is asked to remove an account", () => {
  /** The jobs a core's queue holds, by kind and key, with whether a runner holds each. */
  function jobs(db: Db): unknown[] {
    return db.all("SELECT kind, key, status FROM job ORDER BY kind, key")
  }

  test("sources.remove on the account of kept meetings answers not_found", async () => {
    const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
    const { client } = testCore
    await client.call("session.start", { source: "transcript" })
    await client.call("session.transcriptEvent", {
      kind: "final",
      channel: "system",
      text: "The heron count is in.",
      startMs: 0,
      endMs: 900
    })
    await client.call("session.finish", {})
    const { accountId: loaded } = await client.call("dev.seed", { path: SMALL_WORKSPACE })
    const heard = await hearing(client)
    const before = await client.call("sources.list", {})
    const queued = jobs(ownConnection(testCore))

    for (const accountId of ["meetings", loaded]) {
      await expect(client.call("sources.remove", { accountId })).rejects.toMatchObject({ code: "not_found", message: NOT_THE_CORES })
    }

    // Neither is an account the core connected: the meeting's line and the workspace's events are listed as before.
    expect(before.accounts.map(({ accountId, managed, events }) => ({ accountId, managed, events }))).toEqual([
      { accountId: "fixture-small", managed: false, events: 70 },
      { accountId: "meetings", managed: false, events: 1 }
    ])
    expect(await client.call("sources.list", {})).toEqual(before)
    expect([heard, accountRecords(testCore), jobs(ownConnection(testCore))]).toEqual([[], [], queued])
  })

  test("removes an account at once from the listing and in the background from the store, with its jobs and its secrets, and leaves the next account whole", async () => {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues")
    tracker.stream("comments")
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    const heard = await hearing(client)
    // Two accounts of the one tracker, each with a token and a stream of its own: the first is checked and set up.
    const { accountId: first } = await client.call("sources.connect", { source: "fixture", label: "The first" })
    await client.call("sources.setSecret", { accountId: first, slot: "token", value: TOKEN })
    const firstChecked = checkEnded(client, first)
    await client.call("sources.check", { accountId: first })
    await firstChecked
    await client.call("sources.configure", { accountId: first, containers: ["issues"], since: null })
    platform.clock.advance(1)
    const { accountId: second } = await client.call("sources.connect", { source: "fixture", label: "The second" })
    await client.call("sources.setSecret", { accountId: second, slot: "token", value: OTHER_TOKEN })
    // The second account's check holds the queue: a core runs one job at a time, so what the removal queues waits behind it.
    tracker.checking({ pauseMs: 1_000 })
    const secondChecked = checkEnded(client, second)
    await client.call("sources.check", { accountId: second })
    await client.call("sources.check", { accountId: first })
    const queued = jobs(db)

    await client.call("sources.remove", { accountId: first })
    const meanwhile = {
      listed: (await client.call("sources.list", {})).accounts.map(({ accountId }) => accountId),
      told: heard.at(-1),
      stored: db.all("SELECT status FROM source_account WHERE id = ?", first),
      jobs: jobs(db),
      held: platform.secrets.names()
    }
    platform.clock.advance(1_000)
    const checked = await secondChecked
    // The background work rests on the clock after each job: the removal is the next it takes.
    platform.clock.advance(0)
    await client.call("health", {})

    expect(queued).toEqual([
      { kind: "check", key: first, status: "pending" },
      { kind: "check", key: second, status: "running" },
      { kind: "sync", key: `${first}:issues`, status: "pending" }
    ])
    expect(meanwhile).toEqual({
      listed: [second],
      told: [first],
      stored: [{ status: "disconnected" }],
      jobs: [
        { kind: "check", key: second, status: "running" },
        { kind: "disconnect", key: first, status: "pending" }
      ],
      held: [`source.${second}.token`]
    })
    // Every removal leaves the job that empties the database's log file of what went.
    expect(db.all("SELECT id FROM source_account WHERE id = ?", first)).toEqual([])
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: "truncate-log" }])
    const gone = { accountId: first }
    const refusals = await Promise.allSettled([
      client.call("sources.setSecret", { ...gone, slot: "token", value: TOKEN }),
      client.call("sources.check", gone),
      client.call("sources.configure", { ...gone, containers: [], since: null }),
      client.call("sources.pause", gone),
      client.call("sources.resume", gone),
      client.call("sources.syncNow", gone),
      client.call("sources.remove", gone)
    ])
    expect(refusals.map((refusal) => (refusal.status === "rejected" ? refusal.reason : refusal.value))).toEqual(
      Array.from({ length: 7 }, () => expect.objectContaining({ code: "not_found", message: NOT_THE_CORES }))
    )
    // The account beside it is what its own check made of it, with its secret still held.
    expect(checked).toEqual({
      ...asConnected(second, "The second"),
      secrets: [{ slot: "token", held: true }],
      identity: { ref: "linear:user:scripted", name: "Scripted Person" },
      check: {
        at: "2025-01-01T00:00:01.001Z",
        error: null,
        answer: {
          problem: null,
          missing: [],
          containers: ["issues", "comments"].map((id) => ({ id, name: id, visibility: "public" })),
          expiresAt: null
        }
      }
    })
    expect(await client.call("sources.list", {})).toEqual({ accounts: [checked] })
    expect(platform.secrets.names().map((name) => [name, platform.secrets.get(name)])).toEqual([[`source.${second}.token`, OTHER_TOKEN]])
    expect(accountRecords(testCore).filter((record) => record.event === "removed")).toEqual([
      { level: "info", scope: "sources", event: "removed", fields: { accountId: first } }
    ])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat"])
  })
})
