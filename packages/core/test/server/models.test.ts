import { MODELS_NOT_LISTED } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { ProviderError, type ListedModel } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import type { LogRecord, MemoryLogger, ScriptedLlm } from "../../src/testing/index"
import { aborted, eventLoopTurn, greetedPeer, ownTestCore, requestOf } from "./support"

const KEY = "made-up-openai-key-0123456789"
/** Two models as OpenAI's adapter lists them: one of Kuroko's own catalog, and one nothing else knows of, which is retiring. */
const LISTED: ListedModel[] = [
  { id: "gpt-6.2-sol", name: "gpt-6.2-sol", kind: null, deprecated: false },
  { id: "made-up-wombat-2", name: "made-up-wombat-2", kind: null, deprecated: true }
]

/** A whole core that holds the OpenAI key, with a stand-in in the provider's place, on a clock the test moves. */
function keyedCore() {
  return ownTestCore({ secrets: memorySecrets({ "openai.apiKey": KEY }) })
}

/** Lets the core take the call until the stand-in has been handed its listing: the request is then under way, and timed. */
async function listingBegun(provider: ScriptedLlm): Promise<AbortSignal> {
  for (let turns = 0; turns < 500 && provider.listings.length === 0; turns++) await eventLoopTurn()
  const [signal] = provider.listings
  if (signal === undefined) throw new Error("the stand-in was never handed a listing")
  return signal
}

/** Lets the core run until it has logged that a listing failed, which it does with no answer to wait for once the caller is gone. */
async function listingFailed(logger: MemoryLogger): Promise<LogRecord[]> {
  const failed = (): LogRecord[] => logger.records.filter(({ scope, event }) => scope === "models" && event === "list_failed")
  for (let turns = 0; turns < 500 && failed().length === 0; turns++) await eventLoopTurn()
  return failed()
}

describe("models.list", () => {
  test("is refused as not_configured, naming the key, by a core that holds no key for the provider, which then asks nothing and allows no host", async () => {
    const { client, providers, platform } = await ownTestCore()

    const refusal = client.call("models.list", { provider: "openai" })

    await expect(refusal).rejects.toMatchObject({ code: "not_configured", details: { missing: ["openai.apiKey"] } })
    await expect(refusal).rejects.toThrow("openai.apiKey")
    expect(providers.openai.listings).toEqual([])
    expect(platform.allowList.hosts()).toEqual([])
  })

  test("answers with the models the provider lists for the key, each with what it serves and whether Kuroko can price it", async () => {
    const { client, providers } = await keyedCore()
    providers.openai.listReply(LISTED)

    const answer = await client.call("models.list", { provider: "openai" })

    expect(answer).toEqual({
      models: [
        { id: "gpt-6.2-sol", name: "gpt-6.2-sol", kind: "answer", deprecated: false, priced: true },
        { id: "made-up-wombat-2", name: "made-up-wombat-2", kind: "other", deprecated: true, priced: false }
      ]
    })
    expect(providers.openai.listings).toHaveLength(1)
    expect(providers.anthropic.listings).toEqual([])
  })

  test("logs a listing as its provider and how many models it answered with, and nothing of any model", async () => {
    const { client, providers, platform } = await keyedCore()
    providers.openai.listReply(LISTED)

    await client.call("models.list", { provider: "openai" })

    expect(platform.logger.records.filter(({ scope, event }) => scope === "models" && event === "listed")).toEqual([
      { level: "info", scope: "models", event: "listed", fields: { provider: "openai", models: 2 } }
    ])
    platform.logger.assertNoContent([KEY, "gpt-6.2-sol", "made-up-wombat-2"])
  })

  // A key restricted from listing models can still answer: a refusal says so under its own key, and never calls the key invalid.
  test.each([
    ["refuses the key", new ProviderError("openai", "auth", 401), { code: "provider_error", messageKey: MODELS_NOT_LISTED }],
    ["asks for a wait", new ProviderError("openai", "rate_limited", 429, 2_000), { code: "rate_limited", messageKey: undefined }],
    ["is away", new ProviderError("openai", "unavailable", 503), { code: "provider_error", messageKey: undefined }]
  ])("fails as the provider does when it %s, and logs that once, by the failure's kind and status", async (_label, failure, refused) => {
    const { client, providers, platform } = await keyedCore()
    providers.openai.listReply(LISTED, [{ fail: failure }])

    await expect(client.call("models.list", { provider: "openai" })).rejects.toMatchObject(refused)

    expect(platform.logger.records.filter(({ level }) => level === "warn" || level === "error")).toEqual([
      {
        level: "warn",
        scope: "models",
        event: "list_failed",
        fields: { provider: "openai", failure: failure.failure, status: failure.status }
      }
    ])
    platform.logger.assertNoContent([KEY])
  })

  test("fails as provider_error once the provider has not listed its models in 10,000 ms, and calls the listing off then and not before", async () => {
    const { client, providers, platform } = await keyedCore()
    providers.openai.listReply(LISTED, [{ pauseMs: 20_000 }])
    const settled: string[] = []
    const listing = client.call("models.list", { provider: "openai" })
    void listing.then(
      () => settled.push("answered"),
      () => settled.push("refused")
    )
    const signal = await listingBegun(providers.openai)

    platform.clock.advance(9_999)
    // The core serves a connection in order, so an answer sent before this one would have arrived first.
    await client.call("health", {})
    const justBefore = [[...settled], signal.aborted]
    platform.clock.advance(1)

    await expect(listing).rejects.toMatchObject({ code: "provider_error", messageKey: undefined })
    expect(justBefore).toEqual([[], false])
    expect(signal.aborted).toBe(true)
    expect(platform.logger.records.filter(({ level }) => level === "warn" || level === "error")).toEqual([
      { level: "warn", scope: "models", event: "list_failed", fields: { provider: "openai", failure: "time_limit" } }
    ])
  })

  test("calls the listing off when the connection that asked for it closes, and logs it as cancelled, not as out of time", async () => {
    const { core, providers, platform } = await keyedCore()
    providers.openai.listReply(LISTED, [{ pauseMs: 20_000 }])
    const peer = await greetedPeer(core.socketPath)
    peer.sendJson(requestOf(1, "models.list", { provider: "openai" }))
    const signal = await listingBegun(providers.openai)
    const whileAsked = signal.aborted

    peer.close()
    await aborted(signal)
    const logged = await listingFailed(platform.logger)

    expect([whileAsked, signal.aborted]).toEqual([false, true])
    expect(logged).toEqual([{ level: "warn", scope: "models", event: "list_failed", fields: { provider: "openai", failure: "cancelled" } }])
  })

  test("asks the provider again at each call, and answers with what it lists then", async () => {
    const { client, providers } = await keyedCore()
    providers.openai.listReply(LISTED)
    await client.call("models.list", { provider: "openai" })
    providers.openai.listReply([{ id: "made-up-numbat-3", name: "Made-up Numbat 3", kind: "answer", deprecated: false }])

    const again = await client.call("models.list", { provider: "openai" })

    expect(again).toEqual({
      models: [{ id: "made-up-numbat-3", name: "Made-up Numbat 3", kind: "answer", deprecated: false, priced: false }]
    })
    expect(providers.openai.listings).toHaveLength(2)
  })

  test("is refused as not_configured once the core is told to forget the key it listed with, and asks the provider nothing more", async () => {
    const { client, providers } = await keyedCore()
    providers.openai.listReply(LISTED)
    await client.call("models.list", { provider: "openai" })
    await client.call("secrets.set", { name: "openai.apiKey", value: null })

    const refusal = client.call("models.list", { provider: "openai" })

    await expect(refusal).rejects.toMatchObject({ code: "not_configured", details: { missing: ["openai.apiKey"] } })
    expect(providers.openai.listings).toHaveLength(1)
  })

  test("is answered internal when the listing fails as no provider does, which is not logged as a failure of the provider's", async () => {
    const { client, providers, platform } = await keyedCore()
    providers.openai.listReply(LISTED, [{ fail: new Error("a made-up fault of the core's own") }])

    await expect(client.call("models.list", { provider: "openai" })).rejects.toMatchObject({ code: "internal" })

    expect(providers.openai.listings).toHaveLength(1)
    expect(platform.logger.records.filter(({ level }) => level === "warn" || level === "error")).toMatchObject([
      { level: "error", scope: "rpc", event: "handler_failed", fields: { method: "models.list" } }
    ])
  })
})
