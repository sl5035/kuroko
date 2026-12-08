import type { DoctorCheck } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { createAnthropicProvider } from "../../src/models/anthropic"
import { CATALOG } from "../../src/models/catalog"
import { createOpenAiProvider } from "../../src/models/openai"
import { createProviderRegistry, type ProviderRegistry } from "../../src/models/registry"
import { type ListedModel, ProviderError, type ProviderName } from "../../src/models/types"
import { createAllowList } from "../../src/platform/http"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { doctorHandlers } from "../../src/server/doctor"
import { readSettings, writeSettings } from "../../src/store/index"
import { createTestPlatform, FakeClock, type RecordedExchange, RecordedHttp } from "../../src/testing/index"
import { NEVER, openBench, type Bench } from "../ingest/support"
import { hasSettled } from "../live/stt/support"
import { answeredGet, API_KEY } from "../models/recordings"
import { eventLoopTurn, liveParts, modelsOver, ownTestCore } from "./support"

/** Two made-up models as a provider lists them: the doctor says how many, and never which. */
const LISTED: ListedModel[] = [
  { id: "made-up-wombat-2", name: "Made-up Wombat 2", kind: "answer", deprecated: false },
  { id: "made-up-quoll-mini", name: "Made-up Quoll Mini", kind: null, deprecated: true }
]
const LISTED_CONTENT = ["made-up-wombat-2", "Made-up Wombat 2", "made-up-quoll-mini", "Made-up Quoll Mini"]
// Where OpenAI's adapter asks for the models, and two of them as OpenAI lists them.
const MODELS = "https://api.openai.com/v1/models"
const MODELS_PAGE = {
  object: "list",
  data: [
    { id: "made-up-wombat-2", object: "model", created: 1796374800, owned_by: "system" },
    { id: "made-up-quoll-mini", object: "model", created: 1796374800, owned_by: "system" }
  ]
}

interface DoctorParts {
  /** The keys the core holds, which say whose key is tried. */
  secrets: Secrets
  /** What builds each model provider's client with its key. */
  providers: Pick<ProviderRegistry, "get">
  /** What tells the doctor of servers' clocks; a double that no reply has reached when omitted. */
  http?: RecordedHttp
}

/**
 * The doctor's methods as a core builds them over a bench, for a core that holds `secrets` and builds its providers' clients
 * with `providers`, and that holds no speech-to-text key and runs no account of a source. What it answers has the doctor run
 * its checks once, for a caller whose connection closes when `signal` aborts.
 */
function doctorOn(bench: Bench, { secrets, providers, http = unreplied(bench) }: DoctorParts) {
  const { stt, sessionService, sockets } = liveParts({ bench })
  const { models } = modelsOver(bench)
  const { files, workers } = createTestPlatform()
  const sources = {
    connectors: CONNECTORS,
    secrets,
    sockets,
    files,
    workers,
    settings: () => ({ "sources.endpoints": {} })
  }
  const handlers = doctorHandlers({ ...bench, ...sources, vectorSearch: false, models, stt, sessionService, http, providers })
  return async (signal: AbortSignal = NEVER): Promise<DoctorCheck[]> => {
    const call = { connectionId: "connection-1", signal, afterResponse: () => {}, publish: () => {} }
    return (await handlers["doctor.run"]({}, call)).checks
  }
}

/** The doctor over a bench whose core holds a made-up key for each model provider named, with a stand-in in each one's place. */
function doctorHolding(keys: readonly ProviderName[], bench: Bench = openBench()) {
  const { secrets, providers, registry } = modelsOver(bench, keys)
  return { bench, providers, run: doctorOn(bench, { secrets, providers: registry }) }
}

/** A double of the HTTP seam on a bench's clock that no reply has reached. */
function unreplied({ clock, logger }: Bench): RecordedHttp {
  return new RecordedHttp([], { allowList: createAllowList(), clock, logger })
}

/** The checks of keys among what the doctor answered with. */
function keysIn(checks: readonly DoctorCheck[]): DoctorCheck[] {
  return checks.filter(({ id }) => id.startsWith("key."))
}

/** The check of a key as the doctor answers with it: its fields always name the provider and say whether it was tried elsewhere. */
function keyCheck(provider: ProviderName, status: DoctorCheck["status"], code: string, fields: DoctorCheck["fields"] = {}): DoctorCheck {
  return { id: `key.${provider}`, status, code, fields: { provider, customAddress: false, ...fields } }
}

describe("the doctor's check of a model provider's key, by its list of models", () => {
  test("is ok with how many models the provider listed for the key, names none of them, and keeps nothing of the listing", async () => {
    const { bench, providers, run } = doctorHolding(["openai"])
    providers.openai.listReply(LISTED)

    const checks = keysIn(await run())

    expect(checks).toEqual([keyCheck("openai", "ok", "key_ok", { models: 2 })])
    expect(providers.openai.listings).toHaveLength(1)
    // A listing is no model call: nothing is metered, and nothing of it is stored.
    expect(bench.db.get("SELECT count(*) AS calls FROM model_call")).toEqual({ calls: 0 })
    for (const content of LISTED_CONTENT) expect(JSON.stringify(checks)).not.toContain(content)
    bench.logger.assertNoContent(["made-up-openai-key", ...LISTED_CONTENT])
  })

  // A provider can refuse to list its models for a key that still answers, so a refused listing is never the key's failure.
  test.each([
    ["refuses for the key with HTTP 401", "warn", "key_not_listed", new ProviderError("openai", "auth", 401), { status: 401 }],
    ["refuses for the key with HTTP 403", "warn", "key_not_listed", new ProviderError("openai", "auth", 403), { status: 403 }],
    ["asks for a wait with HTTP 429", "warn", "rate_limited", new ProviderError("openai", "rate_limited", 429, 2_000), {}],
    ["is away, with HTTP 503", "unknown", "unavailable", new ProviderError("openai", "unavailable", 503), {}],
    ["took too long by its own measure", "unknown", "unavailable", new ProviderError("openai", "timeout"), {}],
    [
      "refuses the request as bad, with HTTP 400",
      "warn",
      "check_failed",
      new ProviderError("openai", "bad_request", 400),
      { failure: "bad_request", status: 400 }
    ],
    [
      "says it was called off while nothing called it off",
      "warn",
      "check_failed",
      new ProviderError("openai", "cancelled"),
      { failure: "cancelled", status: null }
    ],
    // Every adapter fails as its provider did, so this is a fault of Kuroko's own: the check fails, and the others answer.
    [
      "throws what no provider fails with",
      "warn",
      "check_failed",
      new Error("made-up-wombat-2 is unreadable"),
      { failure: "Error", status: null }
    ]
  ] as const)("answers a listing that the provider %s as %s %s", async (_label, status, code, failure, fields) => {
    const { bench, providers, run } = doctorHolding(["openai"])
    providers.openai.listReply(LISTED, [{ fail: failure }])

    const checks = keysIn(await run())

    expect(checks).toEqual([keyCheck("openai", status, code, fields)])
    bench.logger.assertNoContent(["made-up-openai-key", "made-up-wombat-2"])
  })

  test("says the provider did not answer when it listed no model by 10,000 ms, and calls the listing off then and not before", async () => {
    const { bench, providers, run } = doctorHolding(["openai"])
    providers.openai.listReply(LISTED, [{ pauseMs: 10_000 }])
    const running = run()
    bench.clock.advance(9_999)
    const justBefore = { settled: await hasSettled(running), calledOff: providers.openai.listings[0]?.aborted }
    bench.clock.advance(1)

    expect(keysIn(await running)).toEqual([keyCheck("openai", "unknown", "no_reply")])
    expect(justBefore).toEqual({ settled: false, calledOff: false })
    expect(providers.openai.listings[0]?.aborted).toBe(true)
  })

  test("says the provider did not answer, and calls the listing off at once, when the caller's connection closes first", async () => {
    const caller = new AbortController()
    const { providers, run } = doctorHolding(["openai"])
    providers.openai.listReply(LISTED, [{ pauseMs: 20_000 }])
    const running = run(caller.signal)
    caller.abort()

    expect(keysIn(await running)).toEqual([keyCheck("openai", "unknown", "no_reply")])
    expect(providers.openai.listings[0]?.aborted).toBe(true)
  })

  // How many listings each provider was asked for: OpenAI's, then Anthropic's.
  test.each<[string, ProviderName[], string[], [number, number]]>([
    ["no key", [], [], [0, 0]],
    ["the OpenAI key alone", ["openai"], ["key.openai"], [1, 0]],
    ["the Anthropic key alone", ["anthropic"], ["key.anthropic"], [0, 1]],
    ["both keys, Anthropic's set first", ["anthropic", "openai"], ["key.openai", "key.anthropic"], [1, 1]]
  ])("is made, while the core holds %s, for each provider it holds a key for, OpenAI first", async (_label, keys, ids, asked) => {
    const { providers, run } = doctorHolding(keys)

    const checks = keysIn(await run())

    expect(checks.map(({ id }) => id)).toEqual(ids)
    expect([providers.openai.listings.length, providers.anthropic.listings.length]).toEqual(asked)
  })

  test("says the key was tried at an address set in place of the provider's own, which is where the listing went", async () => {
    const { bench, providers, run } = doctorHolding(["openai"])
    writeSettings(bench.db, { "models.endpoints": { openai: "https://models.example.test/v1" } }, bench.logger)
    providers.openai.listReply(LISTED)

    const checks = keysIn(await run())

    expect(checks).toEqual([keyCheck("openai", "ok", "key_ok", { customAddress: true, models: 2 })])
    expect(bench.logger.records).toContainEqual({
      level: "info",
      scope: "models",
      event: "provider_built",
      fields: { provider: "openai", hosts: "models.example.test", ownAddress: false }
    })
  })

  test("says the address set for the provider cannot be used when the core will not send the key there, and asks nothing", async () => {
    const bench = openBench()
    writeSettings(bench.db, { "models.endpoints": { openai: "https://proxy.example.test/v1" } }, bench.logger)
    const { secrets, providers } = modelsOver(bench, ["openai"])
    // The settings take no address the core refuses, so the registry is told of one the HTTP seam refuses: plain http elsewhere.
    const registry = createProviderRegistry({
      adapters: { openai: () => providers.openai, anthropic: () => providers.anthropic },
      catalog: CATALOG,
      secrets,
      settings: () => ({ "models.endpoints": { openai: "http://proxy.example.test/v1" } }),
      http: unreplied(bench),
      allowList: createAllowList(),
      logger: bench.logger
    })
    const run = doctorOn(bench, { secrets, providers: registry })

    const checks = keysIn(await run())

    expect(checks).toEqual([keyCheck("openai", "unknown", "not_configured", { customAddress: true })])
    expect(providers.openai.listings).toEqual([])
  })

  test("comes after the clock, and is logged once as it ends with how long it took, and never with the key", async () => {
    const { bench, providers, run } = doctorHolding(["openai", "anthropic"])
    providers.openai.listReply(LISTED, [{ pauseMs: 1_500 }])
    providers.anthropic.listReply(LISTED, [{ fail: new ProviderError("anthropic", "auth", 401) }])
    const running = run()
    // Anthropic's refusal ends its check before the clock moves.
    await eventLoopTurn()
    bench.clock.advance(1_500)
    const checks = await running

    expect(checks.map(({ id }) => id)).toEqual(["store", "vectors", "clock", "key.openai", "key.anthropic"])
    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([
      { level: "info", scope: "doctor", event: "checked", fields: { id: "store", status: "ok", code: "store_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "vectors", status: "warn", code: "vectors_off", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "key.anthropic", status: "warn", code: "key_not_listed", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "key.openai", status: "ok", code: "key_ok", ms: 1_500 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "clock", status: "unknown", code: "no_server_time", ms: 0 } }
    ])
    bench.logger.assertNoContent(["made-up-openai-key", "made-up-anthropic-key", ...LISTED_CONTENT])
  })

  test("is answered by a whole core over its socket for the key it was handed", async () => {
    const { client, providers } = await ownTestCore({ secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" }) })
    providers.openai.listReply(LISTED)

    const { checks } = await client.call("doctor.run", {})

    expect(checks.map(({ id }) => id)).toEqual(["store", "vectors", "clock", "key.openai"])
    expect(checks[3]).toEqual(keyCheck("openai", "ok", "key_ok", { models: 2 }))
    expect(providers.anthropic.listings).toEqual([])
  })
})

describe("the doctor's check of a model provider's key, on OpenAI's own replies", () => {
  /** The doctor over a bench whose core holds the OpenAI key alone, with OpenAI's own adapter on a seam's double that plays `replies`. */
  function doctorOnReplies(replies: RecordedExchange[], bench: Bench = openBench()) {
    const allowList = createAllowList()
    const http = new RecordedHttp(replies, { allowList, clock: bench.clock, logger: bench.logger })
    const secrets = memorySecrets({ "openai.apiKey": API_KEY })
    const providers = createProviderRegistry({
      adapters: { openai: createOpenAiProvider, anthropic: createAnthropicProvider },
      catalog: CATALOG,
      secrets,
      settings: () => readSettings(bench.db, bench.logger),
      http,
      allowList,
      logger: bench.logger
    })
    return { bench, http, run: doctorOn(bench, { secrets, providers, http }) }
  }

  test.each([
    [200, "ok", "key_ok", MODELS_PAGE, {}, { models: 2 }],
    [
      401,
      "warn",
      "key_not_listed",
      { error: { message: "Incorrect API key provided.", type: "invalid_request_error", param: null, code: "invalid_api_key" } },
      {},
      { status: 401 }
    ],
    [
      403,
      "warn",
      "key_not_listed",
      {
        error: {
          message: "You have insufficient permissions for this operation. Missing scopes: api.model.read.",
          type: "invalid_request_error",
          param: null,
          code: null
        }
      },
      {},
      { status: 403 }
    ],
    [
      429,
      "warn",
      "rate_limited",
      { error: { message: "Rate limit reached.", type: "rate_limit_error", param: null, code: "rate_limit_exceeded" } },
      { "retry-after": "2" },
      {}
    ]
  ] as const)("answers OpenAI's reply of HTTP %i to the listing as %s %s", async (status, verdict, code, body, headers, fields) => {
    const { bench, http, run } = doctorOnReplies([answeredGet(MODELS, status, body, headers)])

    const checks = keysIn(await run())

    expect(checks).toEqual([keyCheck("openai", verdict, code, fields)])
    expect(http.requests.map(({ method, url }) => [method, url])).toEqual([["GET", MODELS]])
    bench.logger.assertNoContent([API_KEY, "made-up-wombat-2", "Missing scopes"])
  })

  test("brings the clock check the time OpenAI's reply told in the same run: the clock is read once the listing has ended", async () => {
    // A second and a half after the moment OpenAI's reply tells.
    const bench = openBench(new FakeClock(Date.UTC(2026, 11, 8, 14, 0, 1, 500)))
    const told = { date: "Tue, 08 Dec 2026 14:00:00 GMT" }
    const { http, run } = doctorOnReplies([answeredGet(MODELS, 200, MODELS_PAGE, told)], bench)
    const before = http.serverTime()

    const [, , clock] = await run()

    expect(before).toBeNull()
    expect(clock).toEqual({ id: "clock", status: "ok", code: "clock_ok", fields: { host: "api.openai.com", macAheadMs: 1_500 } })
  })
})
