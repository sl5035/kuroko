import { describe, expect, test } from "vitest"
import { STT_PROVIDERS } from "../../../src/live/stt/index"
import { STT_PROVIDER_NAMES } from "../../../src/live/stt/types"
import { createAllowList, HostNotAllowedError } from "../../../src/platform/http"
import { createTestPlatform } from "../../../src/testing/index"
import { listening } from "./support"

describe("STT_PROVIDERS", () => {
  test("has an entry for every provider that can be named, and no other", () => {
    expect(Object.keys(STT_PROVIDERS)).toEqual([...STT_PROVIDER_NAMES])
  })

  test("pins the hosts that each provider's streams reach", () => {
    const hosts = Object.fromEntries(STT_PROVIDER_NAMES.map((name) => [name, STT_PROVIDERS[name].hosts]))

    expect(hosts).toEqual({ assemblyai: ["streaming.assemblyai.com"], deepgram: ["api.deepgram.com"] })
  })

  test.each(STT_PROVIDER_NAMES)("builds the %s provider, whose streams need its hosts on the allow-list and no other", (name) => {
    const platform = createTestPlatform({ allowList: createAllowList([...STT_PROVIDERS[name].hosts]) })
    const provider = STT_PROVIDERS[name].create({ ...platform, apiKey: "a-made-up-key" })
    provider.open({ keyterms: [], listener: listening().listener })

    expect(provider.name).toBe(name)
    expect(STT_PROVIDERS[name].hosts).toContain(new URL(platform.sockets.last().url).host)
  })

  test.each(STT_PROVIDER_NAMES)("the %s provider reaches nothing while its hosts are not on the allow-list", (name) => {
    const others = STT_PROVIDER_NAMES.filter((other) => other !== name).flatMap((other) => STT_PROVIDERS[other].hosts)
    const platform = createTestPlatform({ allowList: createAllowList(others) })
    const provider = STT_PROVIDERS[name].create({ ...platform, apiKey: "a-made-up-key" })

    expect(() => provider.open({ keyterms: [], listener: listening().listener })).toThrow(HostNotAllowedError)
    expect(platform.sockets.sockets).toEqual([])
  })
})
