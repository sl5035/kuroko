import { SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { GOOGLE_HOSTS, GOOGLE_RATE_PROFILE } from "../../src/connectors/google/token"
import { CONNECTORS } from "../../src/connectors/registry"
import { CATALOG } from "../../src/models/catalog"
import type { RateProfile } from "../../src/platform/http"
import { memorySecrets } from "../../src/platform/secrets"
import { FakeClock, ScriptedSource, type TestCoreOptions } from "../../src/testing/index"
import { HOUR, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { checkEnded, clockAfter, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"

// Every host the core can ever reach a model provider at of its own accord: the providers' own addresses. A host joins this
// list by hand, on purpose, and in no other way: the test below fails for one the catalog names and this list does not.
const HOSTS = ["api.anthropic.com", "api.openai.com"]
const KEYS = { "openai.apiKey": "made-up-openai-key-0123456789", "anthropic.apiKey": "made-up-anthropic-key-0123456789" }
// Every host the core can ever reach a source at of its own accord: the sources' own addresses. It grows as HOSTS does, by
// hand: the test of the sources' hosts fails for one a connector declares and this list does not.
const SOURCE_HOSTS = [
  "api.github.com",
  "api.linear.app",
  "api.notion.com",
  "calendarmcp.googleapis.com",
  "oauth2.googleapis.com",
  "slack.com"
]

/** A core that has loaded the small workspace, holding the keys it is given. */
async function loadedCore(secrets: Record<string, string>) {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets: memorySecrets(secrets) })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return testCore
}

/** Asks a question and waits for the stand-in of the provider to have been sent the request that answers it. */
async function askOf(testCore: Awaited<ReturnType<typeof loadedCore>>, provider: "openai" | "anthropic"): Promise<void> {
  const asked = testCore.providers[provider].requests.length
  testCore.providers[provider].reply(["NOT_RECORDED\n"])
  await testCore.client.call("answer.ask", { question: "Who owns the billing migration now?" })
  for (let turns = 0; turns < 500 && testCore.providers[provider].requests.length === asked; turns++) await eventLoopTurn()
  expect(testCore.providers[provider].requests).toHaveLength(asked + 1)
}

describe("the hosts the core may reach a model provider at", () => {
  test("are the ones written out here, and each provider's are its own", () => {
    const named = Object.values(CATALOG).flatMap((provider) => provider.hosts)

    expect([...named].sort()).toEqual(HOSTS)
    expect(new Set(named).size).toBe(named.length)
    expect(CATALOG.openai.hosts).toEqual(["api.openai.com"])
    expect(CATALOG.anthropic.hosts).toEqual(["api.anthropic.com"])
  })

  test("are none at all for a core that holds no key, whatever it is asked", async () => {
    const testCore = await loadedCore({})

    await testCore.client.call("answer.ask", { question: "Who owns the billing migration now?" })
    await testCore.client.call("search.query", { query: "billing migration" })
    for (const provider of ["openai", "anthropic"] as const) {
      await expect(testCore.client.call("models.list", { provider })).rejects.toMatchObject({ code: "not_configured" })
    }
    for (let turns = 0; turns < 20; turns++) await eventLoopTurn()

    expect(testCore.platform.allowList.hosts()).toEqual([])
  })

  test("are a provider's own once a core that holds its key is asked for its models, and never another provider's", async () => {
    const testCore = await ownTestCore({ secrets: memorySecrets({ "openai.apiKey": KEYS["openai.apiKey"] }) })
    const beforeTheListing = testCore.platform.allowList.hosts()

    await testCore.client.call("models.list", { provider: "openai" })

    expect(beforeTheListing).toEqual([])
    expect(testCore.platform.allowList.hosts()).toEqual(["api.openai.com"])
  })

  test("are a provider's own once the core holds its key and has called it, and never another provider's", async () => {
    const testCore = await loadedCore({ "openai.apiKey": KEYS["openai.apiKey"] })

    await askOf(testCore, "openai")

    expect(testCore.platform.allowList.hosts()).toEqual(["api.openai.com"])
  })

  test("are no more than the list here for a core that has called every provider it has", async () => {
    const testCore = await loadedCore(KEYS)
    await askOf(testCore, "openai")
    const anthropic = { provider: "anthropic", model: "claude-sonnet-5-5", effort: "low" } as const
    await testCore.client.call("settings.set", {
      changes: { "models.roles": { "answer.fast": anthropic, "answer.deep": null, classify: null, extract: null } }
    })

    await askOf(testCore, "anthropic")

    expect(testCore.platform.allowList.hosts()).toEqual(HOSTS)
  })

  test("are those of the address a provider is reached at now: an endpoint's host takes the place of the provider's own, and gives it back", async () => {
    const testCore = await loadedCore({ "openai.apiKey": KEYS["openai.apiKey"] })
    const allowedOnceAskedWith = async (endpoints: { openai?: string }): Promise<string[]> => {
      await testCore.client.call("settings.set", { changes: { "models.endpoints": endpoints } })
      await askOf(testCore, "openai")
      return testCore.platform.allowList.hosts()
    }

    const atTheEndpoint = await allowedOnceAskedWith({ openai: "https://proxy.example.test/v1" })
    const backAtItsOwnAddress = await allowedOnceAskedWith({})

    expect(atTheEndpoint).toEqual(["proxy.example.test"])
    expect(backAtItsOwnAddress).toEqual(["api.openai.com"])
  })

  test("are none again once the core is told to forget the key, before anything more is asked of it", async () => {
    const testCore = await loadedCore({ "openai.apiKey": KEYS["openai.apiKey"] })
    await askOf(testCore, "openai")
    const allowedWithTheKey = testCore.platform.allowList.hosts()

    await testCore.client.call("secrets.set", { name: "openai.apiKey", value: null })

    expect(allowedWithTheKey).toEqual(["api.openai.com"])
    expect(testCore.platform.allowList.hosts()).toEqual([])
  })

  // One address can serve both, such as a proxy of the user's own: the streams a meeting still opens go there.
  test("stay for a session whose speech-to-text is reached at the same host, when the core is told to forget the model's key", async () => {
    const testCore = await loadedCore({ "openai.apiKey": KEYS["openai.apiKey"], "assemblyai.apiKey": "made-up-assemblyai-key-0123456789" })
    await testCore.client.call("settings.set", {
      changes: {
        "models.endpoints": { openai: "https://gateway.example.test/v1" },
        "stt.endpoints": { assemblyai: "wss://gateway.example.test/v3/ws" }
      }
    })
    await testCore.client.call("session.start", { source: "audio" })
    await askOf(testCore, "openai")

    await testCore.client.call("secrets.set", { name: "openai.apiKey", value: null })
    testCore.client.sendAudio({ channel: 1, firstSample: 0, samples: new Int16Array(320) })
    // The core serves a connection in order, so by this answer it has taken the frame.
    await testCore.client.call("session.get", {})

    expect(testCore.platform.sockets.sockets.map((socket) => new URL(socket.url).host)).toEqual(["gateway.example.test"])
    expect(testCore.platform.allowList.hosts()).toEqual(["gateway.example.test"])
  })
})

describe("the hosts the core may reach a source at", () => {
  const TRACKER_HOST = "api.tracker.example.test"
  /** How a made-up tracker's responses tell of its rate limit: by no budget at all. */
  const PROFILE: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
  const TOKEN = "made-up-quoll-token"

  /** What starts a core with a tracker in the fixture's place that is reached at the given host, an hour after the shared events. */
  function withTrackerAt(host: string, clock = new FakeClock(START + HOUR)): TestCoreOptions {
    const tracker = new ScriptedSource({ source: "linear", hosts: [host], rateProfile: PROFILE })
    return { devMethods: true, clock, connectors: { ...CONNECTORS, fixture: tracker.entry } }
  }

  test("are the ones written out here, and each source's are its own", () => {
    const declared = Object.values(CONNECTORS).flatMap((entry) => entry.hosts)

    expect([...declared].sort()).toEqual(SOURCE_HOSTS)
    expect(new Set(declared).size).toBe(declared.length)
    // The fixture reads a folder, and so does a folder on this Mac.
    expect(CONNECTORS.fixture.hosts).toEqual([])
    expect(CONNECTORS.linear.hosts).toEqual(["api.linear.app"])
    expect(CONNECTORS.github.hosts).toEqual(["api.github.com"])
    expect(CONNECTORS.slack.hosts).toEqual(["slack.com"])
    expect(CONNECTORS.google.hosts).toEqual(["calendarmcp.googleapis.com", "oauth2.googleapis.com"])
    expect(CONNECTORS.notion.hosts).toEqual(["api.notion.com"])
    expect(CONNECTORS.localfs.hosts).toEqual([])
  })

  test("are allowed while an account of the source holds a credential, and leave with the last", async () => {
    const { client, platform } = await ownTestCore(withTrackerAt(TRACKER_HOST))
    const { allowList } = platform
    const { accountId: first } = await client.call("sources.connect", { source: "fixture" })
    const { accountId: second } = await client.call("sources.connect", { source: "fixture" })
    const connected = allowList.hosts()

    await client.call("sources.setSecret", { accountId: first, slot: "token", value: TOKEN })
    const held = [allowList.hosts(), allowList.profile(TRACKER_HOST)]
    await client.call("sources.setSecret", { accountId: second, slot: "token", value: "made-up-numbat-token" })
    // An address of this Mac in the source's place, as a stand-in in development has one, and then none again.
    await client.call("settings.set", { changes: { "sources.endpoints": { fixture: "http://localhost:4010" } } })
    const atTheAddress = [allowList.hosts(), allowList.profile("localhost:4010")]
    await client.call("settings.set", { changes: { "sources.endpoints": {} } })
    const atItsOwn = allowList.hosts()
    await client.call("sources.remove", { accountId: first })
    const withOneLeft = allowList.hosts()
    await client.call("sources.remove", { accountId: second })

    expect(connected).toEqual([])
    expect(held).toEqual([[TRACKER_HOST], PROFILE])
    expect(atTheAddress).toEqual([["localhost:4010"], PROFILE])
    expect([atItsOwn, withOneLeft]).toEqual([[TRACKER_HOST], [TRACKER_HOST]])
    expect(allowList.hosts()).toEqual([])
  })

  test("are Google's two once an account of Google holds all three of its secrets, and leave with it once the revocation of its grant went out", async () => {
    const revocation = { request: { method: "POST", url: "https://oauth2.googleapis.com/revoke" }, response: { status: 200 } }
    const { client, platform } = await ownTestCore({ clock: new FakeClock(START + HOUR), recordings: [revocation] })
    const { allowList } = platform
    const { accountId } = await client.call("sources.connect", { source: "google" })
    const allowed: string[][] = []
    for (const slot of SOURCE_SECRET_SLOTS.google) {
      await client.call("sources.setSecret", { accountId, slot, value: `made-up-quoll-${slot}` })
      allowed.push(allowList.hosts())
    }
    const profiles = GOOGLE_HOSTS.map((host) => allowList.profile(host))

    await client.call("sources.remove", { accountId })

    expect(allowed).toEqual([[], [], ["calendarmcp.googleapis.com", "oauth2.googleapis.com"]])
    expect(profiles).toEqual([GOOGLE_RATE_PROFILE, GOOGLE_RATE_PROFILE])
    // The removal's one request passed the list while the hosts were on it: they leave only with the account's secrets.
    expect(platform.http.requests.map(({ method, url }) => `${method} ${url}`)).toEqual(["POST https://oauth2.googleapis.com/revoke"])
    expect(allowList.hosts()).toEqual([])
  })

  test("are allowed from the start by a core that holds an account's secret as it starts", async () => {
    const temp = ownTempHome()
    const clock = new FakeClock(START + HOUR)
    const first = await ownTestCore(withTrackerAt(TRACKER_HOST, clock), temp)
    const { accountId } = await first.client.call("sources.connect", { source: "fixture" })
    await first.core.stop()
    await first.client.closed
    // A second core draws its ids from the same seed: on a clock that had not moved it would draw the first one's again.
    clock.advance(1_000)

    const secrets = memorySecrets({ [`source.${accountId}.token`]: TOKEN })
    const second = await ownTestCore({ ...withTrackerAt(TRACKER_HOST, clock), secrets }, temp)

    expect(first.platform.allowList.hosts()).toEqual([])
    expect(second.platform.allowList.hosts()).toEqual([TRACKER_HOST])
  })

  // An offer is the one credential such an account holds: the look that takes its host away again is the one after its check.
  test("leave again when a credential offered to an account that holds none of its own is refused", async () => {
    const temp = ownTempHome()
    const clock = new FakeClock(START + HOUR)
    const tracker = new ScriptedSource({ source: "linear", hosts: [TRACKER_HOST], rateProfile: PROFILE })
    const overTheTracker: TestCoreOptions = { devMethods: true, clock, connectors: { ...CONNECTORS, fixture: tracker.entry } }
    const first = await ownTestCore(overTheTracker, temp)
    await first.client.subscribe(["sources.changed"])
    const { accountId } = await first.client.call("sources.connect", { source: "fixture" })
    await first.client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    // An offer is taken only for an account that a check has named somebody for.
    const named = checkEnded(first.client, accountId)
    await first.client.call("sources.check", { accountId })
    await named
    await first.core.stop()
    await first.client.closed
    clock.advance(1_000)
    // The core that starts next is handed no secret: the account is there, as its check named it, with no credential of its own.
    const { client, platform } = await ownTestCore(overTheTracker, temp)
    await client.subscribe(["sources.changed"])
    const withNoSecret = platform.allowList.hosts()
    tracker.checking({ pauseMs: 1_000 })
    tracker.checks((_secrets, passed) => ({ ...passed, identity: { ref: "linear:user:other", name: "Somebody Else" } }))

    const settled = checkEnded(client, accountId)
    await client.call("sources.replaceCredential", { accountId, secrets: { token: "made-up-numbat-token" } })
    const offered = platform.allowList.hosts()
    clock.advance(1_000)
    const refused = await settled

    expect([withNoSecret, offered]).toEqual([[], [TRACKER_HOST]])
    expect(refused.candidate).toMatchObject({ state: "refused", problem: "other_identity" })
    expect(platform.allowList.hosts()).toEqual([])
  })

  // Each of the two keeps the host on a part of the list of its own, and revokes it there alone.
  test("stay for a model provider reached at the same host when the source's last credential goes, and for the source when the provider's key does", async () => {
    const secrets = memorySecrets({ "openai.apiKey": KEYS["openai.apiKey"] })
    const testCore = await ownTestCore({ ...withTrackerAt("gateway.example.test", clockAfter(SMALL_WORKSPACE)), secrets })
    const { client, platform } = testCore
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    await client.call("settings.set", { changes: { "models.endpoints": { openai: "https://gateway.example.test/v1" } } })
    await askOf(testCore, "openai")
    const connectedWithItsSecret = async (): Promise<string> => {
      const { accountId } = await client.call("sources.connect", { source: "fixture" })
      await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
      return accountId
    }

    await client.call("sources.remove", { accountId: await connectedWithItsSecret() })
    const withoutTheSource = platform.allowList.hosts()
    const accountId = await connectedWithItsSecret()
    await client.call("secrets.set", { name: "openai.apiKey", value: null })
    const withoutTheKey = platform.allowList.hosts()
    await client.call("sources.remove", { accountId })

    expect([withoutTheSource, withoutTheKey]).toEqual([["gateway.example.test"], ["gateway.example.test"]])
    expect(platform.allowList.hosts()).toEqual([])
  })

  // One address can serve both, such as a gateway of the user's own: the streams a meeting still opens go there.
  test("stay for a session whose speech-to-text is reached at the same host, when the source's last credential goes", async () => {
    const secrets = memorySecrets({ "assemblyai.apiKey": "made-up-assemblyai-key-0123456789" })
    const { client, platform } = await ownTestCore({ ...withTrackerAt("gateway.example.test"), secrets })
    await client.call("settings.set", { changes: { "stt.endpoints": { assemblyai: "wss://gateway.example.test/v3/ws" } } })
    const { accountId } = await client.call("sources.connect", { source: "fixture" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await client.call("session.start", { source: "audio" })

    await client.call("sources.remove", { accountId })
    client.sendAudio({ channel: 1, firstSample: 0, samples: new Int16Array(320) })
    // The core serves a connection in order, so by this answer it has taken the frame.
    await client.call("session.get", {})

    expect(platform.sockets.sockets.map((socket) => new URL(socket.url).host)).toEqual(["gateway.example.test"])
    expect(platform.allowList.hosts()).toEqual(["gateway.example.test"])
  })
})
