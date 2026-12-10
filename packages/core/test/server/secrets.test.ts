import { SECRET_NAMES } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { memorySecrets } from "../../src/platform/secrets"
import { secretsHandlers } from "../../src/server/secrets"
import { MemoryLogger } from "../../src/testing/index"
import { errorOf, greetedPeer, serveRpc, successOf } from "./support"

const KEY = "made-up-quoll-key-0123456789"
const OTHER_KEY = "made-up-numbat-key-9876543210"
const NONE_SET = SECRET_NAMES.map((name) => ({ name, set: false }))

/**
 * The secrets methods on a socket, over a store of keys the test can look into; `logs` are the handlers' and the server's.
 * `told` holds the keys the store held each time the wiring was told that the models may have changed, and `changed`
 * each key it was told is now another than it was.
 */
async function keeping(initial: Record<string, string> = {}) {
  const secrets = memorySecrets(initial)
  const logger = new MemoryLogger()
  const told: string[][] = []
  const changed: string[] = []
  const configurationMayHaveChanged = (): void => void told.push(secrets.names())
  // Noted with whether the store holds the key by then: whoever is told asks the store what the key is now.
  const keyChanged = (name: string): void => void changed.push(`${name} ${secrets.has(name) ? "held" : "gone"}`)
  const { socketPath, logger: rpcLogger } = await serveRpc(secretsHandlers({ secrets, logger, configurationMayHaveChanged, keyChanged }))
  const peer = await greetedPeer(socketPath)
  return {
    secrets,
    logger,
    told,
    changed,
    logs: [logger, rpcLogger],
    set: (name: string, value: unknown) => peer.request(1, "secrets.set", { name, value }),
    status: () => peer.request(2, "secrets.status", {})
  }
}

describe("secrets.status", () => {
  test("says of every name a key can have, in the protocol's order, that no key is set in a core that was handed none", async () => {
    const { status } = await keeping()

    expect(await status()).toEqual(successOf(2, { secrets: NONE_SET }))
  })

  test("says which keys the core was started with, and never what they are", async () => {
    const { status } = await keeping({ "deepgram.apiKey": KEY, "openai.apiKey": OTHER_KEY })

    const answer = await status()

    expect(answer).toEqual(
      successOf(2, {
        secrets: [
          { name: "openai.apiKey", set: true },
          { name: "anthropic.apiKey", set: false },
          { name: "assemblyai.apiKey", set: false },
          { name: "deepgram.apiKey", set: true }
        ]
      })
    )
    expect(JSON.stringify(answer)).not.toMatch(/quoll|numbat/)
  })

  test("leaves out what the core holds under any other name", async () => {
    const { status } = await keeping({ "slack.token": KEY })

    expect(await status()).toEqual(successOf(2, { secrets: NONE_SET }))
  })
})

describe("secrets.set", () => {
  test("hands the core a key, which it holds from then on, and answers with nothing", async () => {
    const { secrets, set, status } = await keeping()

    expect(await set("anthropic.apiKey", KEY)).toEqual(successOf(1, {}))

    expect(secrets.get("anthropic.apiKey")).toBe(KEY)
    expect(secrets.names()).toEqual(["anthropic.apiKey"])
    expect(await status()).toMatchObject({ result: { secrets: [{ set: false }, { set: true }, { set: false }, { set: false }] } })
  })

  test("tells the wiring that the models may be others once a key is set or forgotten, and not for a key it refuses", async () => {
    const { set, told } = await keeping({ "deepgram.apiKey": OTHER_KEY })

    await set("openai.apiKey", KEY)
    await set("openai.apiKey", "")
    await set("deepgram.apiKey", null)

    // Each time with the keys as they then stand: the change is made before it is told.
    expect(told).toEqual([["deepgram.apiKey", "openai.apiKey"], ["openai.apiKey"]])
  })

  test("replaces the key a name had", async () => {
    const { secrets, set } = await keeping({ "openai.apiKey": OTHER_KEY })

    await set("openai.apiKey", KEY)

    expect(secrets.get("openai.apiKey")).toBe(KEY)
  })

  test("forgets a key when it is given null, and is as content when there was none to forget", async () => {
    const { secrets, set, status } = await keeping({ "openai.apiKey": KEY })

    expect(await set("openai.apiKey", null)).toEqual(successOf(1, {}))
    expect(await set("deepgram.apiKey", null)).toEqual(successOf(1, {}))

    expect(secrets.names()).toEqual([])
    expect(await status()).toEqual(successOf(2, { secrets: NONE_SET }))
  })

  test("logs the name of a key it was handed or told to forget, and nothing else", async () => {
    const { logger, logs, set } = await keeping()

    await set("assemblyai.apiKey", KEY)
    await set("assemblyai.apiKey", null)

    expect(logger.records).toEqual([
      { level: "info", scope: "secrets", event: "set", fields: { name: "assemblyai.apiKey" } },
      { level: "info", scope: "secrets", event: "forgotten", fields: { name: "assemblyai.apiKey" } }
    ])
    for (const log of logs) log.assertNoContent([KEY, "quoll"])
  })

  test.each([
    ["under a name no key has", "voyage.apiKey", KEY, "name", "invalid_value"],
    ["with a line break in it", "openai.apiKey", `${KEY}\nx-injected: quoll`, "value", "invalid_format"],
    // What an editor can make of a pasted key: no request to a provider could carry it, so no stream could be opened with it.
    [
      "with an ellipsis in it",
      "deepgram.apiKey",
      `${KEY.slice(0, 4)}${String.fromCharCode(0x2026)}${KEY.slice(-4)}`,
      "value",
      "invalid_format"
    ],
    ["that ends in a zero-width space", "assemblyai.apiKey", `${KEY}${String.fromCharCode(0x200b)}`, "value", "invalid_format"],
    ["with a zero-width space in it", "openai.apiKey", `made-up-quoll${String.fromCharCode(0x200b)}key`, "value", "invalid_format"],
    [
      "with the ellipsis of a masked key in it",
      "openai.apiKey",
      `made-up-quoll-${String.fromCharCode(0x2026)}x9Qf`,
      "value",
      "invalid_format"
    ],
    ["of 1,025 characters", "openai.apiKey", `${KEY}${"k".repeat(1_025 - KEY.length)}`, "value", "too_big"],
    ["with nothing in it", "openai.apiKey", "", "value", "too_small"],
    ["that is white space alone", "openai.apiKey", "          ", "value", "invalid_format"]
  ])(
    "refuses a key %s, saying where it is wrong and nothing of what it was, and keeps the key it had",
    async (_label, name, value, path, code) => {
      const { secrets, logs, set } = await keeping({ "openai.apiKey": OTHER_KEY })

      const refusal = await set(name, value)

      expect(refusal).toEqual(
        errorOf(1, "invalid_params", `secrets.set params are invalid: ${path}: ${code}`, { details: { issues: [{ path: [path], code }] } })
      )
      expect(JSON.stringify(refusal)).not.toMatch(/quoll|numbat/)
      expect(secrets.names()).toEqual(["openai.apiKey"])
      expect(secrets.get("openai.apiKey")).toBe(OTHER_KEY)
      for (const log of logs) log.assertNoContent([KEY, OTHER_KEY, "quoll", "numbat"])
    }
  )
})

describe("a key that secrets.set leaves another than it was", () => {
  test("is told to the wiring once the store holds the change: one that is set where none was, replaced, or forgotten", async () => {
    const { set, changed } = await keeping({ "openai.apiKey": KEY })

    await set("deepgram.apiKey", KEY)
    await set("deepgram.apiKey", OTHER_KEY)
    await set("openai.apiKey", null)

    expect(changed).toEqual(["deepgram.apiKey held", "deepgram.apiKey held", "openai.apiKey gone"])
  })

  // The shell hands a core every key again each time it has reached it, and whatever was built with a key still holds that key.
  test("is not one that is set to the value it has, nor one that is forgotten and was not held", async () => {
    const { set, changed, told } = await keeping({ "deepgram.apiKey": KEY })

    await set("deepgram.apiKey", KEY)
    await set("assemblyai.apiKey", null)

    expect(changed).toEqual([])
    expect(told).toHaveLength(2)
  })
})
