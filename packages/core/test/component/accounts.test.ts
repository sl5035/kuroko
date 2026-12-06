import { type Client, type MethodResult, SECRET_NAMES } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { SecretNotHeldError } from "../../src/connectors/errors"
import { type BuildOptions, CONNECTORS, type ConnectorRegistry } from "../../src/connectors/registry"
import { openDatabase, type Db } from "../../src/store/index"
import { ScriptedSource, type TestCore } from "../../src/testing/index"
import { filesHolding } from "../platform/support"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type Listed = MethodResult<"sources.list">["accounts"][number]

const TOKEN = "made-up-quoll-token"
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
