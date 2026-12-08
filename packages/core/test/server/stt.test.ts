import { RpcError, STT_PROVIDER_NAME_SCHEMA } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { STT_PROVIDER_NAMES, type SttListener } from "../../src/live/stt/types"
import { writeSettings } from "../../src/store/index"
import { ScriptedStt } from "../../src/testing/index"
import { thrownBy } from "../store/support"
import { sttProviderOf } from "../../src/server/stt"
import { liveParts, STT_KEYS } from "./support"

const ASSEMBLYAI_KEY = STT_KEYS["assemblyai.apiKey"]
const DEEPGRAM_KEY = STT_KEYS["deepgram.apiKey"]
const DEAF: SttListener = { partial() {}, final() {}, turnEnd() {}, dropped() {}, closed() {} }

/** The choice of a provider over a bench's settings, with these keys held and the real providers on scripted sockets. */
function choosing(secrets: Record<string, string> = {}) {
  return liveParts({ secrets })
}

describe("the provider a session would use", () => {
  test("is none while the core holds no key, AssemblyAI when it holds a key for both, and otherwise the one it has a key for", () => {
    expect(choosing().stt.configured()).toBeNull()
    expect(choosing(STT_KEYS).stt.configured()).toBe("assemblyai")
    expect(choosing({ "assemblyai.apiKey": ASSEMBLYAI_KEY }).stt.configured()).toBe("assemblyai")
    expect(choosing({ "deepgram.apiKey": DEEPGRAM_KEY }).stt.configured()).toBe("deepgram")
  })

  test("is the one the settings name, when they name one", () => {
    const { bench, stt } = choosing(STT_KEYS)

    writeSettings(bench.db, { "stt.provider": "deepgram" }, bench.logger)

    expect(stt.configured()).toBe("deepgram")
  })

  // Audio goes only where the user chose: a key for the other provider is no reason to send it there.
  test("is none while the provider the settings name has no key, whatever key the other has", () => {
    const { bench, stt } = choosing({ "assemblyai.apiKey": ASSEMBLYAI_KEY })

    writeSettings(bench.db, { "stt.provider": "deepgram" }, bench.logger)

    expect(stt.configured()).toBeNull()
  })

  test("follows the keys and the settings as they change: both are read afresh each time", () => {
    const { bench, secrets, stt } = choosing()
    const seen = [stt.configured()]

    secrets.set("deepgram.apiKey", DEEPGRAM_KEY)
    seen.push(stt.configured())
    secrets.set("assemblyai.apiKey", ASSEMBLYAI_KEY)
    seen.push(stt.configured())
    writeSettings(bench.db, { "stt.provider": "deepgram" }, bench.logger)
    seen.push(stt.configured())
    secrets.set("deepgram.apiKey", null)
    seen.push(stt.configured())
    writeSettings(bench.db, { "stt.provider": null }, bench.logger)

    expect([...seen, stt.configured()]).toEqual([null, "deepgram", "assemblyai", "deepgram", null, "assemblyai"])
  })

  // A window says which provider a meeting would listen with by the protocol's order, so the core must look in that order.
  test("is looked for, while the settings name none, in the order the protocol lists the providers", () => {
    expect([...STT_PROVIDER_NAMES]).toEqual(STT_PROVIDER_NAME_SCHEMA.options)
  })
})

describe("building the provider", () => {
  test("is refused with not_configured while no key is set, naming every key that would do", () => {
    const { stt, allowList } = choosing()

    const refusal = thrownBy(() => stt.provider())

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({
      code: "not_configured",
      message: "no key is set for speech-to-text: set assemblyai.apiKey or deepgram.apiKey",
      details: { secrets: ["assemblyai.apiKey", "deepgram.apiKey"] }
    })
    expect(allowList.hosts()).toEqual([])
  })

  test("is refused naming the key of the provider the settings name, when that is the one without a key", () => {
    const { bench, stt, allowList, sockets } = choosing({ "assemblyai.apiKey": ASSEMBLYAI_KEY })
    writeSettings(bench.db, { "stt.provider": "deepgram" }, bench.logger)

    expect(thrownBy(() => stt.provider())).toMatchObject({
      code: "not_configured",
      message: "no key is set for speech-to-text: set deepgram.apiKey",
      details: { secrets: ["deepgram.apiKey"] }
    })
    expect(allowList.hosts()).toEqual([])
    expect(sockets.sockets).toEqual([])
  })

  test("lets the provider's own host through only once the provider is built, and opens its streams there with the user's key", () => {
    const { stt, allowList, sockets } = choosing(STT_KEYS)
    const before = allowList.hosts()

    const provider = stt.provider()
    provider.open({ keyterms: [], listener: DEAF })

    expect(before).toEqual([])
    expect(provider.name).toBe("assemblyai")
    expect(allowList.hosts()).toEqual(["streaming.assemblyai.com"])
    expect(new URL(sockets.last().url)).toMatchObject({ protocol: "wss:", host: "streaming.assemblyai.com", pathname: "/v3/ws" })
    expect(sockets.last().options.headers).toEqual({ Authorization: ASSEMBLYAI_KEY })
  })

  test("builds Deepgram the same way when that is the provider, with its own host and its own key", () => {
    const { stt, allowList, sockets } = choosing({ "deepgram.apiKey": DEEPGRAM_KEY })

    const provider = stt.provider()
    provider.open({ keyterms: [], listener: DEAF })

    expect(provider.name).toBe("deepgram")
    expect(allowList.hosts()).toEqual(["api.deepgram.com"])
    expect(new URL(sockets.last().url)).toMatchObject({ protocol: "wss:", host: "api.deepgram.com", pathname: "/v1/listen" })
    expect(sockets.last().options.headers).toEqual({ Authorization: `Token ${DEEPGRAM_KEY}` })
  })

  test("sends a stream to the address the settings give for the provider, and lets that host through in place of the provider's own", () => {
    const { bench, stt, allowList, sockets } = choosing(STT_KEYS)
    writeSettings(bench.db, { "stt.endpoints": { assemblyai: "ws://127.0.0.1:8765/made-up/ws" } }, bench.logger)

    stt.provider().open({ keyterms: [], listener: DEAF })

    expect(allowList.hosts()).toEqual(["127.0.0.1:8765"])
    expect(new URL(sockets.last().url)).toMatchObject({ protocol: "ws:", host: "127.0.0.1:8765", pathname: "/made-up/ws" })
    expect(sockets.last().options.headers).toEqual({ Authorization: ASSEMBLYAI_KEY })
  })

  test("leaves the other provider's address out of it: an address counts for its own provider alone", () => {
    const { bench, stt, allowList } = choosing(STT_KEYS)
    writeSettings(bench.db, { "stt.endpoints": { deepgram: "wss://proxy.example.test/v1/listen" } }, bench.logger)

    stt.provider()

    expect(allowList.hosts()).toEqual(["streaming.assemblyai.com"])
  })

  test("builds on the key held at that moment, so a key that was replaced counts from the next time a provider is asked for", () => {
    const { secrets, stt, sockets } = choosing({ "assemblyai.apiKey": ASSEMBLYAI_KEY })
    stt.provider().open({ keyterms: [], listener: DEAF })

    secrets.set("assemblyai.apiKey", "made-up-okapi-key-5555555555")
    stt.provider().open({ keyterms: [], listener: DEAF })

    expect(sockets.sockets.map((socket) => socket.options.headers?.Authorization)).toEqual([ASSEMBLYAI_KEY, "made-up-okapi-key-5555555555"])
  })

  test("hands out the provider its table builds, whichever that is", () => {
    const scripted = new ScriptedStt()
    const { stt, allowList } = liveParts({ secrets: { "deepgram.apiKey": DEEPGRAM_KEY }, provider: scripted })

    expect(stt.provider()).toBe(scripted)
    expect(allowList.hosts()).toEqual([])
  })

  test("logs which provider it built and whether at an address of the user's own, and neither the key nor the address", () => {
    const { bench, stt } = choosing(STT_KEYS)
    stt.provider()
    writeSettings(bench.db, { "stt.endpoints": { assemblyai: "wss://wombat.example.test/v3/ws" } }, bench.logger)
    stt.provider()

    expect(bench.logger.records).toEqual([
      { level: "info", scope: "live", event: "stt_provider_built", fields: { provider: "assemblyai", customAddress: false } },
      { level: "info", scope: "live", event: "stt_provider_built", fields: { provider: "assemblyai", customAddress: true } }
    ])
    bench.logger.assertNoContent([ASSEMBLYAI_KEY, DEEPGRAM_KEY, "quoll", "wombat"])
  })
})

describe("the provider a key is for", () => {
  test("is the speech-to-text provider that is built on the key of that name, and none for the key of a model", () => {
    expect((["assemblyai.apiKey", "deepgram.apiKey", "openai.apiKey", "anthropic.apiKey"] as const).map(sttProviderOf)).toEqual([
      "assemblyai",
      "deepgram",
      undefined,
      undefined
    ])
  })
})
