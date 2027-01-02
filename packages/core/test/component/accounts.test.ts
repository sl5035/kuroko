import { type Client, type MethodResult, SECRET_NAMES } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import type { CheckResult } from "../../src/connectors/contract"
import { SecretNotHeldError } from "../../src/connectors/errors"
import { type BuildOptions, CONNECTORS, type ConnectorRegistry } from "../../src/connectors/registry"
import { openDatabase, type Db } from "../../src/store/index"
import { type RecordedExchange, ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { filesHolding, ownTempHome } from "../platform/support"
import { checkEnded, clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const TOKEN = "made-up-quoll-token"
const OTHER_TOKEN = "made-up-numbat-token"
// Of the form of a user token of Slack's, the one kind its connector sends.
const USER_TOKEN = `xoxp-${TOKEN}`
const OTHER_USER_TOKEN = `xoxp-${OTHER_TOKEN}`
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
    code: [],
    reading: null,
    preparing: null,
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

/**
 * What Slack answers a check of a user token, written from its reference as it stood on 2026-12-06 and not recorded: who
 * the token acts as and the five scopes of channels it holds, then the one channel it may read, the made-up `ledger`.
 */
function slackCheckReplies(): RecordedExchange[] {
  const me = {
    ok: true,
    url: "https://tallybrook.slack.com/",
    team: "Tallybrook",
    user: "mokafor",
    team_id: "T0123ABCD",
    user_id: "U0123ABCD"
  }
  const ledger = {
    id: "C0123ABCD",
    name: "ledger",
    is_channel: true,
    is_im: false,
    is_mpim: false,
    is_private: true,
    is_archived: false,
    is_ext_shared: false
  }
  return [
    {
      request: { method: "POST", url: "https://slack.com/api/auth.test" },
      response: {
        status: 200,
        headers: { "x-oauth-scopes": "channels:history,groups:history,channels:read,groups:read,users:read" },
        body: JSON.stringify(me)
      }
    },
    {
      request: {
        method: "GET",
        url: "https://slack.com/api/users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200"
      },
      response: {
        status: 200,
        body: JSON.stringify({ ok: true, channels: [ledger], response_metadata: { next_cursor: "" } })
      }
    }
  ]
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

  // The settings a connector is built on are the core's own as they stand: an address set there reaches the next one built.
  test("builds an account's connector on the address its settings give the source, and on the source's own once they give none", async () => {
    const tracker = new ScriptedSource()
    const { client } = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })

    await client.call("settings.set", { changes: { "sources.endpoints": { fixture: "http://localhost:4010" } } })
    await client.call("sources.connect", { source: "fixture" })
    await client.call("settings.set", { changes: { "sources.endpoints": {} } })
    await client.call("sources.connect", { source: "fixture" })

    expect(tracker.builds.map((built) => built.baseUrl)).toEqual(["http://localhost:4010", undefined])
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

  // The installed app's core serves none. Linear is no source for development alone, so it connects there as on any core.
  test("connects an account of Linear on a core that serves no development methods, and asks Linear nothing", async () => {
    const testCore = await ownTestCore()
    const { client, platform } = testCore
    const heard = await hearing(client)

    const { accountId } = await client.call("sources.connect", { source: "linear" })

    expect(accountId).toMatch(ACCOUNT_ID)
    expect(await client.call("sources.list", {})).toEqual({
      accounts: [{ ...asConnected(accountId, "linear"), source: "linear", secrets: [{ slot: "apiKey", held: false }] }]
    })
    expect(heard).toEqual([[accountId]])
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "linear" } }
    ])
    expect(platform.http.requests).toEqual([])
  })

  // Notion is no source for development alone either. Its consent is asked in the window, before a credential leaves it.
  test("connects an account of Notion on a core that serves no development methods, and asks Notion nothing", async () => {
    const testCore = await ownTestCore()
    const { client, platform } = testCore
    const heard = await hearing(client)

    const { accountId } = await client.call("sources.connect", { source: "notion" })

    expect(accountId).toMatch(ACCOUNT_ID)
    expect(await client.call("sources.list", {})).toEqual({
      accounts: [{ ...asConnected(accountId, "notion"), source: "notion", secrets: [{ slot: "token", held: false }] }]
    })
    expect(heard).toEqual([[accountId]])
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "notion" } }
    ])
    expect(platform.http.requests).toEqual([])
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
    expect(options?.workers).toBe(platform.workers)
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
  // What the list says of a stream at the moment it was read to its end, beside its next poll: nothing holds it or is set aside,
  // and no sweep is held or was given up.
  const JUST_READ = { lagMs: 0, limitedUntil: null, setAside: 0, sweepHeld: null, sweepFailed: null, reading: null }

  /** The jobs a core's queue holds, as it stores them. */
  function queued(testCore: TestCore): unknown[] {
    return ownConnection(testCore).all("SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt FROM job")
  }

  /** An account's check as the queue holds it once one has ended: it waits to be made again at `runAt`, a day on. */
  function nextCheck(accountId: string, runAt: string) {
    return { kind: "check", key: accountId, payload: `{"accountId":"${accountId}"}`, status: "pending", attempts: 0, runAt }
  }

  /**
   * Resolves once no job of a core is under way. For a read of the real fixture source, which is taken as it is queued, opens a
   * file and tells nobody of its end: the core answers while it waits for the file.
   */
  async function readEnded(client: Client): Promise<void> {
    for (;;) {
      const { running } = (await client.call("health", {})).jobs
      if (running === 0) return
    }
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
    // The check's job waits for the day after it ended. The read was taken as it was queued, found nothing new in a stream
    // with nothing scripted, and waits under the same key for its next poll, a minute on; the stream's first sweep, a day on.
    expect(queued(testCore)).toEqual([
      nextCheck(accountId, "2025-01-02T00:00:03.000Z"),
      {
        kind: "sync",
        key: `${accountId}:issues`,
        payload: `{"accountId":"${accountId}","stream":"issues"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-01T00:01:03.000Z"
      },
      {
        kind: "sweep",
        key: `${accountId}:issues`,
        payload: `{"accountId":"${accountId}","stream":"issues"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-02T00:00:03.000Z"
      }
    ])
    expect(await listed(client, accountId)).toEqual({
      ...checked,
      configured: true,
      containers: ["issues"],
      streams: [
        { stream: "issues", lastOkAt: "2025-01-01T00:00:03.000Z", lastError: null, ...JUST_READ, nextRunAt: "2025-01-01T00:01:03.000Z" }
      ]
    })
    expect(heard).toEqual([[accountId], [accountId], [accountId], [accountId], [accountId]])
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "fixture" } },
      { level: "info", scope: "sources", event: "secret_set", fields: { accountId, slot: "token" } },
      { level: "info", scope: "sources", event: "checked", fields: { accountId, candidate: false, problem: null, containers: 2 } }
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

  test("what a check's answer names no more is in no file of the data folder once the log was emptied, 2,000 ms on", async () => {
    const quokka = "linear:user:u-quokka"
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.checks({
      problem: "forbidden",
      identity: { ref: quokka, name: "Quentin Quokka" },
      missing: ["read:numbat-ledger"],
      containers: [{ id: "team-wombat", name: "Wombat Burrow Plans", visibility: "private" }],
      expiresAt: null
    })
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) })
    const { client, platform } = testCore
    await hearing(client)
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const first = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    await first
    // By the next check the source has deleted the container, the credential lacks nothing and the person goes by another name.
    tracker.checks({ problem: null, identity: { ref: quokka, name: "Q. Quokka" }, missing: [], containers: [], expiresAt: null })
    const second = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const answered = await second
    const holding = (): string[][] =>
      ["Wombat Burrow Plans", "team-wombat", "read:numbat-ledger", "Quentin Quokka"].map((said) => filesHolding(testCore.home, said))

    platform.clock.advance(1_999)
    await client.call("health", {})
    const meanwhile = holding()
    platform.clock.advance(1)
    await client.call("health", {})

    expect(answered).toMatchObject({
      identity: { ref: quokka, name: "Q. Quokka" },
      check: { error: null, answer: { problem: null, missing: [], containers: [], expiresAt: null } }
    })
    // The row holds the new answer alone, and the log's file the pages as they were, until it is emptied.
    expect(meanwhile).toEqual(Array.from({ length: 4 }, () => ["db/kuroko.db-wal"]))
    expect(holding()).toEqual([[], [], [], []])
    // The job that emptied the log went as it ended: what waits is the check of the next day.
    expect(queued(testCore)).toEqual([nextCheck(accountId, "2025-01-02T00:00:00.000Z")])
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
    await readEnded(client)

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
    // The stream was read with no secret held too, and waits for its next poll. This core's clock stands in 2025, before the
    // first event of the folder, so the window of that read held none of them. Its sweep, which asks a folder nothing, waits a day.
    expect(queued(testCore)).toEqual([
      nextCheck(accountId, "2025-01-02T00:00:00.000Z"),
      {
        kind: "sync",
        key: `${accountId}:docs`,
        payload: `{"accountId":"${accountId}","stream":"docs"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-01T00:01:00.000Z"
      },
      {
        kind: "sweep",
        key: `${accountId}:docs`,
        payload: `{"accountId":"${accountId}","stream":"docs"}`,
        status: "pending",
        attempts: 0,
        runAt: "2025-01-02T00:00:00.000Z"
      }
    ])
    expect(await listed(client, accountId)).toEqual({
      ...checked,
      configured: true,
      containers: ["docs"],
      streams: [
        { stream: "docs", lastOkAt: "2025-01-01T00:00:00.000Z", lastError: null, ...JUST_READ, nextRunAt: "2025-01-01T00:01:00.000Z" }
      ]
    })
    // The options are the ones the account was connected with: what it reads is chosen beside them.
    expect(ownConnection(testCore).all("SELECT config_json FROM source_account")).toEqual([
      { config_json: JSON.stringify({ containers: ["docs"], since: null, options }) }
    ])
  })

  // The installed app's core serves no development methods. GitHub is no source for development alone, so it connects there too.
  test("connects an account of GitHub on a core that serves no development methods, and checks its token", async () => {
    const answered = (path: string, body: unknown, headers: Record<string, string> = {}) => ({
      request: { method: "GET", url: `https://api.github.com${path}` },
      response: { status: 200, headers, body: JSON.stringify(body) }
    })
    // What GitHub answers a check with: who the token acts as and when it expires, the one repository it reads, and a row of each list.
    const recordings = [
      answered("/user", { id: 4101, login: "mokafor" }, { "github-authentication-token-expiration": "2027-10-10 12:00:00 +0200" }),
      answered("/user/repos?per_page=100&sort=full_name", [{ id: 7001, full_name: "tallybrook/ledger-service", private: true }]),
      answered("/repositories/7001/issues?state=all&per_page=1", []),
      answered("/repositories/7001/pulls/comments?per_page=1", [])
    ]
    const testCore = await ownTestCore({ recordings })
    const { client, platform } = testCore
    await hearing(client)
    const connected = (accountId: string): Listed => ({ ...asConnected(accountId, "github"), source: "github" })

    const { accountId } = await client.call("sources.connect", { source: "github" })
    const atFirst = [await listed(client, accountId), platform.http.requests.length]
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const checked = await ended

    // An account is there before the core holds its token: connecting it asks GitHub nothing.
    expect(atFirst).toEqual([connected(accountId), 0])
    // The check job takes what GitHub's connector answers: the offset of the expiry is turned to UTC, and each id is a text.
    expect(checked).toEqual({
      ...connected(accountId),
      secrets: [{ slot: "token", held: true }],
      identity: { ref: "github:user:4101", name: "mokafor" },
      check: {
        at: "2025-01-01T00:00:00.000Z",
        error: null,
        answer: {
          problem: null,
          missing: [],
          containers: [{ id: "7001", name: "tallybrook/ledger-service", visibility: "private" }],
          expiresAt: "2027-10-10T10:00:00.000Z"
        }
      }
    })
    expect(platform.http.requests.map(({ url, headers }) => [url, headers.authorization])).toEqual(
      recordings.map(({ request }) => [request.url, `Bearer ${TOKEN}`])
    )
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "github" } },
      { level: "info", scope: "sources", event: "secret_set", fields: { accountId, slot: "token" } },
      { level: "info", scope: "sources", event: "checked", fields: { accountId, candidate: false, problem: null, containers: 1 } }
    ])
    platform.logger.assertNoContent([TOKEN, "quoll", "mokafor", "tallybrook"])
  })

  // Slack is no source for development alone either: the installed app's core connects it, and allows its host once it holds a token.
  test("connects an account of Slack on a core that serves no development methods, and checks its user token", async () => {
    const recordings = slackCheckReplies()
    const testCore = await ownTestCore({ recordings })
    const { client, platform } = testCore
    await hearing(client)
    const connected = (accountId: string): Listed => ({
      ...asConnected(accountId, "slack"),
      source: "slack",
      secrets: [{ slot: "userToken", held: false }]
    })

    const { accountId } = await client.call("sources.connect", { source: "slack" })
    const atFirst = [await listed(client, accountId), platform.http.requests.length, platform.allowList.hosts()]
    await client.call("sources.setSecret", { accountId, slot: "userToken", value: USER_TOKEN })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const checked = await ended

    // An account is there before the core holds its token: connecting it asks Slack nothing, and allows no host.
    expect(atFirst).toEqual([connected(accountId), 0, []])
    expect(checked).toEqual({
      ...connected(accountId),
      secrets: [{ slot: "userToken", held: true }],
      identity: { ref: "slack:user:U0123ABCD", name: "mokafor" },
      check: {
        at: "2025-01-01T00:00:00.000Z",
        error: null,
        answer: { problem: null, missing: [], containers: [{ id: "C0123ABCD", name: "ledger", visibility: "private" }], expiresAt: null }
      }
    })
    expect(platform.allowList.hosts()).toEqual(["slack.com"])
    expect(platform.http.requests.map(({ method, url, headers }) => [method, url, headers.authorization])).toEqual(
      recordings.map(({ request }) => [request.method, request.url, `Bearer ${USER_TOKEN}`])
    )
    expect(accountRecords(testCore)).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "slack" } },
      { level: "info", scope: "sources", event: "secret_set", fields: { accountId, slot: "userToken" } },
      { level: "info", scope: "sources", event: "checked", fields: { accountId, candidate: false, problem: null, containers: 1 } }
    ])
    platform.logger.assertNoContent([USER_TOKEN, "quoll", "mokafor", "tallybrook"])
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
    // The background work rests on the clock after each job, and the removal is the next it takes: one step for the row
    // the first account's read left of its stream, one for the row its stream's sweep was planned in, and one for the account.
    for (let step = 0; step < 3; step++) {
      platform.clock.advance(0)
      await client.call("health", {})
    }

    expect(queued).toEqual([
      { kind: "check", key: first, status: "pending" },
      { kind: "check", key: second, status: "running" },
      { kind: "sweep", key: `${first}:issues`, status: "pending" },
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
    // Every removal leaves the job that empties the database's log file of what went; the check is the other account's next.
    expect(db.all("SELECT id FROM source_account WHERE id = ?", first)).toEqual([])
    expect(jobs(db)).toEqual([
      { kind: "check", key: second, status: "pending" },
      { kind: "truncate-log", key: "truncate-log", status: "pending" }
    ])
    const gone = { accountId: first }
    const refusals = await Promise.allSettled([
      client.call("sources.setSecret", { ...gone, slot: "token", value: TOKEN }),
      client.call("sources.check", gone),
      client.call("sources.configure", { ...gone, containers: [], since: null }),
      client.call("sources.pause", gone),
      client.call("sources.resume", gone),
      client.call("sources.syncNow", gone),
      client.call("sources.remove", gone),
      client.call("sources.replaceCredential", { ...gone, secrets: { token: TOKEN } })
    ])
    expect(refusals.map((refusal) => (refusal.status === "rejected" ? refusal.reason : refusal.value))).toEqual(
      Array.from({ length: 8 }, () => expect.objectContaining({ code: "not_found", message: NOT_THE_CORES }))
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

describe("a core that is offered a credential in an account's place", () => {
  const SCRIPTED = { ref: "linear:user:scripted", name: "Scripted Person" }
  const SOMEBODY_ELSE = { ref: "linear:user:other", name: "Somebody Else" }
  const PASSED = { problem: null, missing: [], containers: [{ id: "issues", name: "issues", visibility: "public" }], expiresAt: null }
  const REFUSED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
  const ANOTHER_HELD =
    "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"
  const OFFER = { secrets: { token: OTHER_TOKEN } }

  /** Every secret a core holds in memory, by the name it is held under. */
  function held({ platform }: Pick<TestCore, "platform">): unknown[] {
    return platform.secrets.names().map((name) => [name, platform.secrets.get(name)])
  }

  /** The records a core's log holds of the checks it made, each with what it says of the check. */
  function checks(testCore: TestCore): unknown[] {
    return accountRecords(testCore).flatMap(({ event, fields }) => (event === "checked" ? [fields] : []))
  }

  /**
   * A core with one account of a tracker that answers by the token it is shown: the offered one acts as `actsAs`, and any other as the
   * tracker's own person. The account's own token has passed a check; `shown` are the tokens the tracker was shown since, in order.
   */
  async function withCheckedAccount(actsAs: { ref: string; name: string }, temp?: TempHome) {
    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues")
    const shown: string[] = []
    tracker.checks((secrets, passed) => {
      shown.push(secrets.token ?? "")
      return secrets.token === OTHER_TOKEN ? { ...passed, identity: actsAs } : passed
    })
    const testCore = await ownTestCore({ devMethods: true, connectors: withScripted(tracker) }, temp)
    const { client } = testCore
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const checked = await ended
    shown.length = 0
    return { ...testCore, tracker, shown, accountId, checked }
  }

  /**
   * Offers a credential while a check of the account's own is under way, and looks at the account just before that check
   * ends, once it has ended, and once the check the offer asked for has ended too. Each check takes 1,000 ms.
   */
  async function offeredDuringACheck(actsAs: { ref: string; name: string }) {
    const account = await withCheckedAccount(actsAs)
    const { client, platform, tracker, accountId } = account
    tracker.checking({ pauseMs: 1_000 })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    // By this answer the check has reached its wait: the offer is made inside it.
    await client.call("health", {})
    const { offerId } = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    platform.clock.advance(999)
    const nearly = await listed(client, accountId)
    platform.clock.advance(1)
    const between = { account: await listed(client, accountId), held: held(account), shown: [...account.shown] }
    // The background work rests on the clock after each job: the check that the offer asked for is the next it takes.
    platform.clock.advance(0)
    await client.call("health", {})
    platform.clock.advance(1_000)
    return { ...account, offerId, nearly, between, settled: await ended }
  }

  test("a new credential that acts as another identity is refused, and the old one still works", async () => {
    const account = await withCheckedAccount(SOMEBODY_ELSE)
    const { client, platform, home, shown, accountId, checked } = account
    platform.clock.advance(1_000)
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    const refused = await settled
    const heldThen = held(account)
    platform.clock.advance(1_000)
    const again = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const rechecked = await again

    expect(offerId).toMatch(ACCOUNT_ID)
    // Who the account acts as and what its source last said of its own credential are what they were.
    expect(checked).toMatchObject({ identity: SCRIPTED, check: { at: "2025-01-01T00:00:00.000Z", error: null, answer: PASSED } })
    expect(refused).toEqual({ ...checked, candidate: { offerId, state: "refused", problem: "other_identity" } })
    expect(heldThen).toEqual([[`source.${accountId}.token`, TOKEN]])
    // The old credential still works: the check asked for next showed the source the account's own token, and passed.
    expect(shown).toEqual([OTHER_TOKEN, TOKEN])
    expect(rechecked).toEqual({ ...refused, check: { at: "2025-01-01T00:00:02.000Z", error: null, answer: PASSED } })
    expect(checks(account)).toEqual([
      { accountId, candidate: false, problem: null, containers: 1 },
      { accountId, candidate: true, error: "other_identity" },
      { accountId, candidate: false, problem: null, containers: 1 }
    ])
    expect([filesHolding(home, TOKEN), filesHolding(home, OTHER_TOKEN)]).toEqual([[], []])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat", "Somebody Else", "linear:user"])
  })

  test("takes a credential that acts as the same identity into use, and says so", async () => {
    const account = await withCheckedAccount(SCRIPTED)
    const { client, platform, home, shown, accountId, checked } = account
    const heard = await hearing(client)
    platform.clock.advance(1_000)
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    const accepted = await settled

    // The candidate's answer is the account's check from here on, and its token the account's own: no offer is held any more.
    expect(accepted).toEqual({
      ...checked,
      check: { at: "2025-01-01T00:00:01.000Z", error: null, answer: PASSED },
      candidate: { offerId, state: "accepted", problem: null }
    })
    expect(held(account)).toEqual([[`source.${accountId}.token`, OTHER_TOKEN]])
    expect(shown).toEqual([OTHER_TOKEN])
    // Said twice: by the call, since an offer is then being checked, and by the check as it ended.
    expect(heard).toEqual([[accountId], [accountId]])
    expect(checks(account).at(-1)).toEqual({ accountId, candidate: true, problem: null, containers: 1 })
    expect([filesHolding(home, TOKEN), filesHolding(home, OTHER_TOKEN)]).toEqual([[], []])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat"])
  })

  // An offer is looked for under every slot the protocol names, in its order: Linear's one slot is not the first of them.
  test("takes a credential offered for an account of Linear into use, on a core that serves no development methods", async () => {
    // What Linear answers a check with, whichever key it is shown: who the key acts as, and the one team it shows.
    const viewer = { id: "5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" }
    const teams = {
      nodes: [{ id: "t1", key: "ENG", name: "Engineering", visibility: "public" }],
      pageInfo: { hasNextPage: false, endCursor: "c1" }
    }
    const checkOfAKey = {
      request: { method: "POST", url: "https://api.linear.app/graphql" },
      response: { status: 200, body: JSON.stringify({ data: { viewer, teams } }) }
    }
    const testCore = await ownTestCore({ recordings: [checkOfAKey, checkOfAKey] })
    const { client, platform } = testCore
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "linear" })
    await client.call("sources.setSecret", { accountId, slot: "apiKey", value: TOKEN })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const checked = await ended
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, secrets: { apiKey: OTHER_TOKEN } })
    const accepted = await settled

    expect(checked).toMatchObject({ identity: { ref: `linear:user:${viewer.id}`, name: "Ada Lindqvist" }, candidate: null })
    expect(accepted).toEqual({ ...checked, candidate: { offerId, state: "accepted", problem: null } })
    // The offered key is the account's own from here on, and no offer is held any more.
    expect(held(testCore)).toEqual([[`source.${accountId}.apiKey`, OTHER_TOKEN]])
    // Each check showed Linear the key it was about: the account's own, then the one offered in its place.
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual([TOKEN, OTHER_TOKEN])
    expect(checks(testCore)).toEqual([
      { accountId, candidate: false, problem: null, containers: 1 },
      { accountId, candidate: true, problem: null, containers: 1 }
    ])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat", "Lindqvist", "Engineering"])
  })

  // Slack's one slot is the last the protocol names.
  test("takes a credential offered for an account of Slack into use, on a core that serves no development methods", async () => {
    const testCore = await ownTestCore({ recordings: [...slackCheckReplies(), ...slackCheckReplies()] })
    const { client, platform } = testCore
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "slack" })
    await client.call("sources.setSecret", { accountId, slot: "userToken", value: USER_TOKEN })
    const ended = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const checked = await ended
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, secrets: { userToken: OTHER_USER_TOKEN } })
    const accepted = await settled

    expect(checked).toMatchObject({ identity: { ref: "slack:user:U0123ABCD", name: "mokafor" }, candidate: null })
    expect(accepted).toEqual({ ...checked, candidate: { offerId, state: "accepted", problem: null } })
    // The offered token is the account's own from here on, and no offer is held any more.
    expect(held(testCore)).toEqual([[`source.${accountId}.userToken`, OTHER_USER_TOKEN]])
    // Each check showed Slack the token it was about, at both of its requests: the account's own, then the one offered in its place.
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(
      [USER_TOKEN, USER_TOKEN, OTHER_USER_TOKEN, OTHER_USER_TOKEN].map((token) => `Bearer ${token}`)
    )
    expect(checks(testCore)).toEqual([
      { accountId, candidate: false, problem: null, containers: 1 },
      { accountId, candidate: true, problem: null, containers: 1 }
    ])
    platform.logger.assertNoContent([USER_TOKEN, OTHER_USER_TOKEN, "quoll", "numbat", "mokafor", "tallybrook"])
  })

  test("answers at once, says checking meanwhile, and refuses a second offer", async () => {
    const account = await withCheckedAccount(SCRIPTED)
    const { client, platform, tracker, accountId, checked } = account
    tracker.checking({ pauseMs: 1_000 })
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    // The call was answered while its source is still being asked about the offer.
    const asked = await listed(client, accountId)
    platform.clock.advance(999)
    const nearly = [await listed(client, accountId), held(account)]
    const second = client.call("sources.replaceCredential", { accountId, secrets: { token: "made-up-wombat-token" } })
    await expect(second).rejects.toMatchObject({ code: "conflict", message: "a credential offered for the account is still being checked" })
    const heldMeanwhile = held(account)
    platform.clock.advance(1)
    const accepted = await settled

    const checking = { ...checked, checking: true, candidate: { offerId, state: "checking", problem: null } }
    const both = [
      [`source.${accountId}.token`, TOKEN],
      [`candidate.${accountId}.token`, OTHER_TOKEN]
    ]
    expect(asked).toEqual(checking)
    expect(nearly).toEqual([checking, both])
    // The offer that is being checked is the first still: nothing of the second is held.
    expect(heldMeanwhile).toEqual(both)
    expect(accepted).toEqual({
      ...checked,
      check: { at: "2025-01-01T00:00:01.000Z", error: null, answer: PASSED },
      candidate: { offerId, state: "accepted", problem: null }
    })
    expect(held(account)).toEqual([[`source.${accountId}.token`, OTHER_TOKEN]])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat", "wombat"])
  })

  test("a credential offered while a check is under way is asked about itself, and refused when it acts as somebody else", async () => {
    const { accountId, checked, offerId, nearly, between, settled, shown, ...account } = await offeredDuringACheck(SOMEBODY_ELSE)

    const checking = { offerId, state: "checking", problem: null }
    const passedAt = (at: string) => ({ at, error: null, answer: PASSED })
    expect(nearly).toEqual({ ...checked, checking: true, candidate: checking })
    // The check that was under way has ended and stored its own answer. It settled nothing of the offer, whose check is due.
    expect(between).toEqual({
      account: { ...checked, checking: true, check: passedAt("2025-01-01T00:00:01.000Z"), candidate: checking },
      held: [
        [`source.${accountId}.token`, TOKEN],
        [`candidate.${accountId}.token`, OTHER_TOKEN]
      ],
      shown: [TOKEN]
    })
    expect(settled).toEqual({
      ...checked,
      check: passedAt("2025-01-01T00:00:01.000Z"),
      candidate: { offerId, state: "refused", problem: "other_identity" }
    })
    expect(held(account)).toEqual([[`source.${accountId}.token`, TOKEN]])
    // Asked twice: about the account's own token, and then about the offered one.
    expect(shown).toEqual([TOKEN, OTHER_TOKEN])
    expect(checks(account).slice(-2)).toEqual([
      { accountId, candidate: false, problem: null, containers: 1 },
      { accountId, candidate: true, error: "other_identity" }
    ])
  })

  test("a credential offered while a check is under way is accepted by its own check, not by the one under way", async () => {
    const { accountId, checked, offerId, between, settled, shown, ...account } = await offeredDuringACheck(SCRIPTED)

    const passedAt = (at: string) => ({ at, error: null, answer: PASSED })
    // Still being checked when the check of the account's own token has ended: that answer was about another credential.
    expect(between).toEqual({
      account: {
        ...checked,
        checking: true,
        check: passedAt("2025-01-01T00:00:01.000Z"),
        candidate: { offerId, state: "checking", problem: null }
      },
      held: [
        [`source.${accountId}.token`, TOKEN],
        [`candidate.${accountId}.token`, OTHER_TOKEN]
      ],
      shown: [TOKEN]
    })
    expect(settled).toEqual({
      ...checked,
      check: passedAt("2025-01-01T00:00:02.000Z"),
      candidate: { offerId, state: "accepted", problem: null }
    })
    expect(held(account)).toEqual([[`source.${accountId}.token`, OTHER_TOKEN]])
    expect(shown).toEqual([TOKEN, OTHER_TOKEN])
  })

  test("a standing names the offer it is of", async () => {
    const { client, platform, tracker, accountId } = await withCheckedAccount(SCRIPTED)
    const accepted = checkEnded(client, accountId)
    const first = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    await accepted
    // The second offer's check takes its time, so that the offer can be seen while it is being checked.
    tracker.checking({ pauseMs: 1_000 })
    const settled = checkEnded(client, accountId)

    // Sent one after the other on one connection, which a core answers in order: the list is of the moment before the offer.
    const [before, second] = await Promise.all([
      client.call("sources.list", {}),
      client.call("sources.replaceCredential", { accountId, secrets: { token: "made-up-wombat-token" } })
    ])
    const after = await listed(client, accountId)
    platform.clock.advance(1_000)

    expect(second.offerId).not.toBe(first.offerId)
    expect(before.accounts.map(({ candidate }) => candidate)).toEqual([{ offerId: first.offerId, state: "accepted", problem: null }])
    expect(after?.candidate).toEqual({ offerId: second.offerId, state: "checking", problem: null })
    expect((await settled).candidate).toEqual({ offerId: second.offerId, state: "accepted", problem: null })
  })

  test("replaces a credential the source had refused", async () => {
    const account = await withCheckedAccount(SCRIPTED)
    const { client, platform, tracker, accountId, checked } = account
    // The source has come to refuse the account's own token: it names nobody then, and who the account acts as stays.
    tracker.checks((secrets, passed) => (secrets.token === OTHER_TOKEN ? passed : REFUSED))
    platform.clock.advance(1_000)
    const refusedAt = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const refused = await refusedAt
    platform.clock.advance(1_000)
    const settled = checkEnded(client, accountId)

    const { offerId } = await client.call("sources.replaceCredential", { accountId, ...OFFER })
    const replaced = await settled
    platform.clock.advance(1_000)
    const again = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    const rechecked = await again

    const refusal = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
    const accepted = { offerId, state: "accepted", problem: null }
    expect(refused).toEqual({ ...checked, check: { at: "2025-01-01T00:00:01.000Z", error: null, answer: refusal } })
    expect(replaced).toEqual({ ...checked, check: { at: "2025-01-01T00:00:02.000Z", error: null, answer: PASSED }, candidate: accepted })
    // The check passes again from here on, with the token that was offered.
    expect(rechecked).toEqual({ ...replaced, check: { at: "2025-01-01T00:00:03.000Z", error: null, answer: PASSED } })
    expect(held(account)).toEqual([[`source.${accountId}.token`, OTHER_TOKEN]])
  })

  // After an accepted offer that the shell could not save, the vault still holds the token from before, and hands it over again.
  test("the vault's older secret is refused once another was accepted", async () => {
    const account = await withCheckedAccount(SCRIPTED)
    const { client, platform, accountId } = account
    const settled = checkEnded(client, accountId)
    await client.call("sources.replaceCredential", { accountId, ...OFFER })
    await settled
    const heard = await hearing(client)

    const older = client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await expect(older).rejects.toMatchObject({ code: "conflict", message: ANOTHER_HELD })
    const heldThen = held(account)
    const same = await client.call("sources.setSecret", { accountId, slot: "token", value: OTHER_TOKEN })

    expect(heldThen).toEqual([[`source.${accountId}.token`, OTHER_TOKEN]])
    expect(same).toEqual({})
    expect(held(account)).toEqual(heldThen)
    // Neither call changed what the listing says of the account, so neither told of it.
    await client.call("health", {})
    expect(heard).toEqual([])
    platform.logger.assertNoContent([TOKEN, OTHER_TOKEN, "quoll", "numbat"])
  })

  test("forgets a credential that is being checked when its account is removed", async () => {
    const account = await withCheckedAccount(SCRIPTED)
    const { client, platform, tracker, shown, accountId } = account
    tracker.checking({ pauseMs: 1_000 })
    await client.call("sources.replaceCredential", { accountId, ...OFFER })
    // By this answer the offer's check has reached its wait: the account is removed inside it.
    const offered = [(await listed(client, accountId))?.candidate?.state, held(account)]

    await client.call("sources.remove", { accountId })
    const removed = held(account)
    platform.clock.advance(1_000)
    await client.call("health", {})
    // The background work rests on the clock after each job: the removal is the next it takes.
    platform.clock.advance(0)
    await client.call("health", {})

    expect(offered).toEqual([
      "checking",
      [
        [`source.${accountId}.token`, TOKEN],
        [`candidate.${accountId}.token`, OTHER_TOKEN]
      ]
    ])
    expect([removed, held(account)]).toEqual([[], []])
    // The offer's check was called off with the removal, 1,000 ms before the source would have answered: it was shown no token,
    // no check is on record, and there is no account to hold one.
    expect(tracker.calls.at(-1)).toMatchObject({ method: "check", signal: { aborted: true } })
    expect(shown).toEqual([])
    expect(checks(account)).toEqual([{ accountId, candidate: false, problem: null, containers: 1 }])
    expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
    expect(platform.logger.records.filter(({ level }) => level === "warn" || level === "error")).toEqual([])
  })

  test("a core that starts again has forgotten a candidate", async () => {
    const temp = ownTempHome()
    const first = await withCheckedAccount(SCRIPTED, temp)
    const { accountId, checked, tracker } = first
    tracker.checking({ pauseMs: 1_000 })
    const { offerId } = await first.client.call("sources.replaceCredential", { accountId, ...OFFER })
    const offered = [(await listed(first.client, accountId))?.candidate, held(first)]

    await first.core.stop()
    await first.client.closed
    const second = await ownTestCore({ devMethods: true, connectors: withScripted(tracker), clock: first.platform.clock }, temp)

    expect(offered).toEqual([
      { offerId, state: "checking", problem: null },
      [
        [`source.${accountId}.token`, TOKEN],
        [`candidate.${accountId}.token`, OTHER_TOKEN]
      ]
    ])
    // What the account stores is there, and nothing a core holds in memory: neither secret, nor that one was offered.
    expect(await listed(second.client, accountId)).toEqual({ ...checked, secrets: [{ slot: "token", held: false }] })
    expect(held(second)).toEqual([])
    expect([filesHolding(temp.home, TOKEN), filesHolding(temp.home, OTHER_TOKEN)]).toEqual([[], []])
  })
})
