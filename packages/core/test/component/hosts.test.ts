import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { CATALOG } from "../../src/models/catalog"
import { memorySecrets } from "../../src/platform/secrets"
import { clockAfter, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"

// Every host the core can ever reach a model provider at of its own accord: the providers' own addresses. A host joins this
// list by hand, on purpose, and in no other way: the test below fails for one the catalog names and this list does not.
const HOSTS = ["api.anthropic.com", "api.openai.com"]
const KEYS = { "openai.apiKey": "made-up-openai-key-0123456789", "anthropic.apiKey": "made-up-anthropic-key-0123456789" }
// Every host the core can ever reach a source at of its own accord: the sources' own addresses. It grows as HOSTS does, by
// hand: the test of the sources' hosts fails for one a connector declares and this list does not.
const SOURCE_HOSTS: string[] = []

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
    for (let turns = 0; turns < 20; turns++) await eventLoopTurn()

    expect(testCore.platform.allowList.hosts()).toEqual([])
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
  test("are the ones written out here, and each source's are its own", () => {
    const declared = Object.values(CONNECTORS).flatMap((entry) => entry.hosts)

    expect([...declared].sort()).toEqual(SOURCE_HOSTS)
    expect(new Set(declared).size).toBe(declared.length)
    // The fixture reads a folder.
    expect(CONNECTORS.fixture.hosts).toEqual([])
  })
})
