import { RpcError, SETTINGS, type Settings } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createProviderRegistry, type ProviderOptions, type ProviderRegistry } from "../../src/models/registry"
import type { ProviderName } from "../../src/models/types"
import { createAllowList, HostNotAllowedError, type AllowList } from "../../src/platform/http"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { FakeClock, MemoryLogger, RecordedHttp, ScriptedLlm, type RecordedExchange } from "../../src/testing/index"
import { thrownBy } from "../store/support"
import { failureOf } from "./support"

const WOMBAT_KEY = "made-up-wombat-key-0001"
const BILBY_KEY = "made-up-bilby-key-0002"

interface Bench {
  registry: ProviderRegistry
  secrets: Secrets
  allowList: AllowList
  logger: MemoryLogger
  /** What the registry reads the endpoints from at every use: a test changes it in place. */
  endpoints: Settings["models.endpoints"]
  /** What each adapter was handed, one entry for every client it built. */
  built: Record<ProviderName, ProviderOptions[]>
}

/** A registry over two adapters that build scripted doubles, with a key for each provider unless the test says which have one. */
function setup(
  keys: Record<string, string> = { "openai.apiKey": WOMBAT_KEY, "anthropic.apiKey": BILBY_KEY },
  recordings: RecordedExchange[] = []
): Bench {
  const clock = new FakeClock()
  const logger = new MemoryLogger()
  const allowList = createAllowList()
  const secrets = memorySecrets(keys)
  const endpoints: Settings["models.endpoints"] = {}
  const built: Bench["built"] = { openai: [], anthropic: [] }
  const adapter = (name: ProviderName) => (options: ProviderOptions) => {
    built[name].push(options)
    return new ScriptedLlm({ clock, name })
  }
  const registry = createProviderRegistry({
    adapters: { openai: adapter("openai"), anthropic: adapter("anthropic") },
    catalog: {
      openai: { hosts: ["api.wombat.example.test"] },
      anthropic: { hosts: ["api.bilby.example.test", "files.bilby.example.test"] }
    },
    secrets,
    settings: () => ({ "models.endpoints": endpoints }),
    http: new RecordedHttp(recordings, { allowList, clock, logger }),
    allowList,
    logger
  })
  return { registry, secrets, allowList, logger, endpoints, built }
}

describe("the provider registry", () => {
  test("allows no host and builds nothing until a provider is asked for", () => {
    const { allowList, built, logger } = setup()

    expect(allowList.hosts()).toEqual([])
    expect(built).toEqual({ openai: [], anthropic: [] })
    expect(logger.records).toEqual([])
  })

  test("builds a provider when it is first asked for, with its key, its own address and the Http seam's fetch", () => {
    const { registry, built } = setup()

    const client = registry.get("openai")

    expect(client.name).toBe("openai")
    expect(built.openai).toEqual([{ apiKey: WOMBAT_KEY, baseUrl: undefined, fetch: expect.any(Function) }])
    expect(built.anthropic).toEqual([])
  })

  test("adds the hosts the catalog lists for the provider to the allow-list at that moment, and no other provider's", () => {
    const { registry, allowList } = setup()

    registry.get("openai")
    const afterTheFirst = allowList.hosts()
    registry.get("anthropic")

    expect(afterTheFirst).toEqual(["api.wombat.example.test"])
    expect(allowList.hosts()).toEqual(["api.bilby.example.test", "api.wombat.example.test", "files.bilby.example.test"])
  })

  test("hands the adapter a fetch that reaches the provider's hosts, and refuses every other", async () => {
    const answered: RecordedExchange = {
      request: { method: "POST", url: "https://api.wombat.example.test/v1/replies" },
      response: { status: 200, body: "{}" }
    }
    const { registry, built } = setup(undefined, [answered])
    registry.get("openai")
    const [handed] = built.openai
    if (handed === undefined) throw new Error("the adapter was handed nothing")

    const response = await handed.fetch("https://api.wombat.example.test/v1/replies", { method: "POST", body: "{}" })
    const elsewhere = await failureOf(handed.fetch("https://api.bilby.example.test/v1/replies", { method: "POST", body: "{}" }))

    expect(response.status).toBe(200)
    expect(elsewhere).toBeInstanceOf(HostNotAllowedError)
  })

  test("keeps the client it built: asking again builds nothing", () => {
    const { registry, built } = setup()

    const first = registry.get("openai")
    const second = registry.get("openai")

    expect(second).toBe(first)
    expect(built.openai).toHaveLength(1)
  })

  test("builds a provider again when its key has changed, with the new key", () => {
    const { registry, secrets, built } = setup()
    const first = registry.get("openai")

    secrets.set("openai.apiKey", "made-up-wombat-key-0003")
    const second = registry.get("openai")

    expect(second).not.toBe(first)
    expect(built.openai.map((options) => options.apiKey)).toEqual([WOMBAT_KEY, "made-up-wombat-key-0003"])
    expect(registry.get("openai")).toBe(second)
  })

  test("builds a provider again when its endpoint has changed, and leaves the other provider's client as it is", () => {
    const { registry, endpoints, built } = setup()
    const first = registry.get("openai")
    const other = registry.get("anthropic")

    endpoints.openai = "https://proxy.example.test/wombat/v1"
    const second = registry.get("openai")
    endpoints.openai = "https://proxy.example.test/wombat/v2"
    const third = registry.get("openai")
    delete endpoints.openai
    const fourth = registry.get("openai")

    expect(new Set([first, second, third, fourth]).size).toBe(4)
    expect(built.openai.map((options) => options.baseUrl)).toEqual([
      undefined,
      "https://proxy.example.test/wombat/v1",
      "https://proxy.example.test/wombat/v2",
      undefined
    ])
    expect(registry.get("anthropic")).toBe(other)
    expect(built.anthropic).toHaveLength(1)
  })

  test("with an endpoint of its own, allows that endpoint's host and not the provider's usual ones", () => {
    const { registry, allowList, endpoints } = setup()
    endpoints.anthropic = "https://proxy.example.test:8443/bilby"

    registry.get("anthropic")

    expect(allowList.hosts()).toEqual(["proxy.example.test:8443"])
  })

  test("allows the hosts of the address a provider is reached at now, and none of an address it has left", () => {
    const { registry, allowList, endpoints } = setup()
    const allowedAfter = (change: () => void): string[] => {
      change()
      registry.get("openai")
      return allowList.hosts()
    }

    const atItsOwnAddress = allowedAfter(() => {})
    const atTheFirstEndpoint = allowedAfter(() => (endpoints.openai = "https://first-proxy.example.test"))
    const atTheSecondEndpoint = allowedAfter(() => (endpoints.openai = "https://second-proxy.example.test"))
    const backAtItsOwnAddress = allowedAfter(() => delete endpoints.openai)

    expect(atItsOwnAddress).toEqual(["api.wombat.example.test"])
    expect(atTheFirstEndpoint).toEqual(["first-proxy.example.test"])
    expect(atTheSecondEndpoint).toEqual(["second-proxy.example.test"])
    expect(backAtItsOwnAddress).toEqual(["api.wombat.example.test"])
  })

  test("takes the hosts of an address off the list when the endpoint that replaces it may not be used", () => {
    const { registry, allowList, endpoints } = setup()
    registry.get("openai")
    registry.get("anthropic")
    endpoints.openai = "http://proxy.example.test/v1"

    expect(() => registry.get("openai")).toThrow(RpcError)

    expect(allowList.hosts()).toEqual(["api.bilby.example.test", "files.bilby.example.test"])
  })

  test.each([
    ["http://localhost:8787/v1", "localhost:8787"],
    ["http://127.0.0.1:8787", "127.0.0.1:8787"],
    ["http://[::1]:8787/v1", "[::1]:8787"]
  ])("takes the plain http endpoint %s, which is this Mac's own", (endpoint, host) => {
    const { registry, allowList, endpoints, built } = setup()
    endpoints.openai = endpoint

    registry.get("openai")

    expect(allowList.hosts()).toEqual([host])
    expect(built.openai).toMatchObject([{ baseUrl: endpoint }])
  })

  // Prompts sent over plain http to another machine could be read on the way, so such an endpoint is never used.
  test.each(["http://proxy.example.test/v1", "http://192.168.1.20:8787", "http://localhost.example.test:8787", "http://0.0.0.0:8787"])(
    "refuses the plain http endpoint %s, which is not this Mac's own, and neither builds nor allows anything for it",
    (endpoint) => {
      const { registry, allowList, endpoints, built } = setup()
      endpoints.openai = endpoint

      const thrown = thrownBy(() => registry.get("openai"))

      expect(thrown).toBeInstanceOf(RpcError)
      expect(thrown).toMatchObject({
        code: "not_configured",
        message: expect.stringMatching(
          /^the endpoint the settings give openai may not be used: request to \S+ refused: plain http is allowed only to a loopback host$/
        ),
        details: { setting: "models.endpoints", provider: "openai" }
      })
      expect(allowList.hosts()).toEqual([])
      expect(built.openai).toEqual([])
    }
  )

  test.each([
    ["an address that is no URL", "proxy.example.test", "the URL has no host"],
    ["an address of another scheme", "ftp://proxy.example.test/v1", "the URL is not https"],
    [
      "an address that carries a key",
      "https://made-up-user:made-up-password@proxy.example.test/v1",
      "the URL carries a username or password"
    ]
  ])("refuses %s for an endpoint, as the Http seam would refuse a request to it", (_label, endpoint, reason) => {
    const { registry, allowList, endpoints, built, logger } = setup()
    endpoints.anthropic = endpoint

    const thrown = thrownBy(() => registry.get("anthropic"))

    expect(thrown).toMatchObject({ code: "not_configured", message: expect.stringContaining(`refused: ${reason}`) })
    expect(allowList.hosts()).toEqual([])
    expect(built.anthropic).toEqual([])
    expect(JSON.stringify([thrown, String(thrown)])).not.toContain("made-up-password")
    logger.assertNoContent(["made-up-password", "made-up-user"])
  })

  // An address that is stored and then refused at every call would fail each answer as if a key were missing.
  test.each([
    ["https://proxy.example.test/v1", true],
    ["https://proxy.example.test:8443/wombat", true],
    ["http://localhost:8787/v1", true],
    ["http://LOCALHOST:8787", true],
    ["http://127.0.0.1:8787", true],
    ["http://[::1]:8787/v1", true],
    ["http://proxy.example.test/v1", false],
    ["http://192.168.1.20:8787/v1", false],
    ["http://localhost.example.test:8787", false],
    ["http://0.0.0.0:8787", false],
    ["http://[::ffff:127.0.0.1]:8787", false],
    ["https://made-up-user:made-up-password@proxy.example.test/v1", false],
    ["ftp://proxy.example.test/v1", false],
    ["wss://proxy.example.test", false],
    ["proxy.example.test", false],
    ["https://", false]
  ])("is of one mind with the settings about the endpoint %s: whether both take it is %s", (endpoint, taken) => {
    const { registry, endpoints } = setup()
    endpoints.openai = endpoint

    const built = thrownBy(() => registry.get("openai")) === undefined
    const stored = SETTINGS["models.endpoints"].schema.safeParse({ openai: endpoint }).success

    expect({ built, stored }).toEqual({ built: taken, stored: taken })
  })

  test("goes on refusing a bad endpoint at every use, and builds the provider once the endpoint is put right", () => {
    const { registry, endpoints, built } = setup()
    endpoints.openai = "http://proxy.example.test/v1"

    expect(() => registry.get("openai")).toThrow(RpcError)
    expect(() => registry.get("openai")).toThrow(RpcError)
    endpoints.openai = "https://proxy.example.test/v1"

    expect(registry.get("openai").name).toBe("openai")
    expect(built.openai).toMatchObject([{ baseUrl: "https://proxy.example.test/v1" }])
  })

  test("is not configured for a provider that has no key, and the error names the key", () => {
    const { registry, allowList, built } = setup({ "anthropic.apiKey": BILBY_KEY })

    const thrown = thrownBy(() => registry.get("openai"))

    expect(thrown).toBeInstanceOf(RpcError)
    expect(thrown).toMatchObject({
      code: "not_configured",
      message: "openai cannot be used: the key openai.apiKey is not set",
      details: { missing: ["openai.apiKey"] }
    })
    expect(allowList.hosts()).toEqual([])
    expect(built.openai).toEqual([])
  })

  test("lets go of a client once its key is gone, and builds a new one when the same key comes back", () => {
    const { registry, secrets, allowList, built } = setup()
    const first = registry.get("openai")

    secrets.set("openai.apiKey", null)
    expect(() => registry.get("openai")).toThrow(RpcError)
    const allowedWithoutTheKey = allowList.hosts()
    secrets.set("openai.apiKey", WOMBAT_KEY)

    expect(registry.get("openai")).not.toBe(first)
    expect(built.openai).toHaveLength(2)
    expect(allowedWithoutTheKey).toEqual([])
    expect(allowList.hosts()).toEqual(["api.wombat.example.test"])
  })

  // Nothing asks for a provider whose key is gone, so the registry is told of a change and does not wait to be asked.
  test("told that a key is gone, takes that provider's hosts off the list at once and leaves the other provider's", () => {
    const { registry, secrets, allowList, built } = setup()
    registry.get("openai")
    const other = registry.get("anthropic")

    secrets.set("openai.apiKey", null)
    registry.mayHaveChanged()

    expect(allowList.hosts()).toEqual(["api.bilby.example.test", "files.bilby.example.test"])
    expect(registry.get("anthropic")).toBe(other)
    expect(built.anthropic).toHaveLength(1)
  })

  test("told that an endpoint has changed, takes the hosts of the address that was left off the list before anything asks again", () => {
    const { registry, allowList, endpoints, built } = setup()
    registry.get("openai")

    endpoints.openai = "https://proxy.example.test/v1"
    registry.mayHaveChanged()

    expect(allowList.hosts()).toEqual([])
    expect(built.openai).toHaveLength(1)
  })

  test("told of a change that is none of a provider's, keeps the client it built and the hosts it allowed", () => {
    const { registry, allowList, built } = setup()
    const first = registry.get("openai")

    registry.mayHaveChanged()

    expect(allowList.hosts()).toEqual(["api.wombat.example.test"])
    expect(registry.get("openai")).toBe(first)
    expect(built.openai).toHaveLength(1)
  })

  test("keeps a host on the list for as long as one of the providers is still reached there", () => {
    const { registry, secrets, allowList, endpoints } = setup()
    endpoints.openai = "https://gateway.example.test/wombat/v1"
    endpoints.anthropic = "https://Gateway.example.test/bilby"
    registry.get("openai")
    registry.get("anthropic")

    secrets.set("openai.apiKey", null)
    registry.mayHaveChanged()
    const allowedForTheOther = allowList.hosts()
    secrets.set("anthropic.apiKey", null)
    registry.mayHaveChanged()

    expect(allowedForTheOther).toEqual(["gateway.example.test"])
    expect(allowList.hosts()).toEqual([])
  })

  test("leaves a client it has let go of with a fetch that reaches nothing: its hosts are refused like any other", async () => {
    const { registry, secrets, built } = setup()
    registry.get("openai")
    const [handed] = built.openai
    if (handed === undefined) throw new Error("the adapter was handed nothing")

    secrets.set("openai.apiKey", null)
    registry.mayHaveChanged()
    const refused = await failureOf(handed.fetch("https://api.wombat.example.test/v1/replies", { method: "POST", body: "{}" }))

    expect(refused).toBeInstanceOf(HostNotAllowedError)
  })

  test("logs each build by the provider's name and its hosts, and never the key it was built with", () => {
    const { registry, endpoints, logger } = setup()

    registry.get("anthropic")
    endpoints.anthropic = "http://localhost:8787/v1"
    registry.get("anthropic")

    expect(logger.records).toEqual([
      {
        level: "info",
        scope: "models",
        event: "provider_built",
        fields: { provider: "anthropic", hosts: "api.bilby.example.test files.bilby.example.test", ownAddress: true }
      },
      {
        level: "info",
        scope: "models",
        event: "provider_built",
        fields: { provider: "anthropic", hosts: "localhost:8787", ownAddress: false }
      }
    ])
    logger.assertNoContent([BILBY_KEY, WOMBAT_KEY])
  })
})
