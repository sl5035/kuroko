import type { ErrorCode } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { LONGEST_RETRY_MS } from "../../src/models/run"
import { ProviderError, type ProviderFailure } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import type { TestCore } from "../../src/testing/index"
import { until } from "../component/support"
import { errorOf, greetedPeer, ownTestCore, successOf } from "./support"

const QUESTION = "How many quolls were counted at the wombat crossing?"
const NO_MODEL = "nothing can be embedded: no provider that has an embedding model is set up with its key"
const NO_SUCH_METHOD = "the request names a method that is not in the method table"

/** A whole core that serves the development methods and holds a key for the scripted OpenAI stand-in, unless told otherwise. */
function timingCore({ devMethods = true, key = true } = {}): Promise<TestCore> {
  return ownTestCore({ devMethods, secrets: memorySecrets(key ? { "openai.apiKey": "made-up-openai-key" } : {}) })
}

/** Has the core time the question, over a connection of the test's own: the answer as it travels. */
async function timed({ core }: TestCore): Promise<unknown> {
  const peer = await greetedPeer(core.socketPath)
  return peer.request(1, "dev.embedQuestion", { text: QUESTION })
}

describe("dev.embedQuestion", () => {
  test("sends the question once, as a question, to the model in use, and answers the provider's time by the core's clock", async () => {
    const testCore = await timingCore()
    const { openai } = testCore.providers
    openai.embedReply([{ pauseMs: 412 }])

    const answer = timed(testCore)
    await until(testCore, () => openai.embedRequests.length === 1)
    testCore.platform.clock.advance(412)

    expect(await answer).toEqual(successOf(1, { model: "text-embedding-3-small", dimensions: 512, ms: 412 }))
    expect(openai.embedRequests).toEqual([
      { model: "text-embedding-3-small", dimensions: 512, texts: [QUESTION], purpose: "query", signal: expect.any(AbortSignal) }
    ])
    expect(await testCore.client.call("usage.summary", {})).toMatchObject({ usage: [{ role: "embed", calls: 1 }] })
    testCore.platform.logger.assertNoContent([QUESTION, "quolls", "wombat crossing"])
  })

  test("answers a time of nothing at all for a provider that answers at once", async () => {
    const testCore = await timingCore()

    expect(await timed(testCore)).toEqual(successOf(1, { model: "text-embedding-3-small", dimensions: 512, ms: 0 }))
  })

  test("answers the length of the vector the provider gave, though the model is set to another", async () => {
    const testCore = await timingCore()
    const { openai } = testCore.providers
    openai.embedReply([{ dimensions: 256 }])

    expect(await timed(testCore)).toEqual(successOf(1, { model: "text-embedding-3-small", dimensions: 256, ms: 0 }))
    expect(openai.embedRequests).toMatchObject([{ model: "text-embedding-3-small", dimensions: 512 }])
  })

  test.each<[ProviderFailure, number | undefined, ErrorCode, string]>([
    ["rate_limited", 429, "rate_limited", "openai call failed: rate_limited (HTTP 429)"],
    ["auth", 401, "not_configured", "openai call failed: auth (HTTP 401)"],
    ["timeout", undefined, "provider_error", "openai call failed: timeout"]
  ])(
    "is refused when the provider fails as %s, by the code an answer that failed so is given, and is not tried again",
    async (failure, status, code, message) => {
      const testCore = await timingCore()
      const { openai } = testCore.providers
      openai.embedReply([{ fail: new ProviderError("openai", failure, status) }]).embedReply([])

      const answer = timed(testCore)
      await until(testCore, () => openai.embedRequests.length === 1)
      // A second try would go out once its wait is over, and be answered by the step after the failure.
      testCore.platform.clock.advance(LONGEST_RETRY_MS)

      expect(await answer).toEqual(errorOf(1, code, message))
      expect(openai.embedRequests).toHaveLength(1)
      testCore.platform.logger.assertNoContent([QUESTION, "quolls", "wombat crossing"])
    }
  )

  test("is refused as not configured while no key is held, and nothing is sent", async () => {
    const testCore = await timingCore({ key: false })

    expect(await timed(testCore)).toEqual(errorOf(1, "not_configured", NO_MODEL))
    expect([testCore.providers.openai.embedRequests, testCore.providers.anthropic.embedRequests]).toEqual([[], []])
  })

  test("is no method at all to a core that does not serve the development methods, and nothing is sent", async () => {
    const testCore = await timingCore({ devMethods: false })

    expect(await timed(testCore)).toEqual(errorOf(1, "method_not_found", NO_SUCH_METHOD))
    expect(testCore.providers.openai.embedRequests).toEqual([])
  })
})
