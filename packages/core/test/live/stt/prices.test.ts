import { describe, expect, test } from "vitest"
import { STT_PROVIDERS } from "../../../src/live/stt/index"
import { STT_PRICES, STT_PRICES_READ_ON, sttCostOf, type BilledStream } from "../../../src/live/stt/prices"
import { STT_PROVIDER_NAMES } from "../../../src/live/stt/types"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform } from "../../../src/testing/index"
import { listening } from "./support"

const HOUR = 3_600_000
const NOTHING = { openMs: 0, audioMs: 0 }

/** A stream that was open 60 s and was sent 45 s of audio and no key terms; `rest` says what is otherwise. */
function stream(rest: Partial<BilledStream> = {}): BilledStream {
  return { openedAt: "2026-12-06T09:00:00.000Z", openMs: 60_000, audioMs: 45_000, keyterms: false, ...rest }
}

describe("STT_PRICES", () => {
  test("has a price for every provider that can be named, and no other", () => {
    expect(Object.keys(STT_PRICES)).toEqual([...STT_PROVIDER_NAMES])
  })

  test("prices AssemblyAI by the time a stream is open and Deepgram by the audio it is sent, at these prices", () => {
    expect(STT_PRICES).toEqual({
      assemblyai: { model: "assemblyai-stt-3-7-realtime", basis: "open", usdPerHour: 0.3, keytermsUsdPerHour: 0 },
      deepgram: { model: "nova-3", basis: "audio", usdPerHour: 0.288, keytermsUsdPerHour: 0.078, validThrough: "2027-02-13" }
    })
  })

  test("says on which day its prices were read", () => {
    expect(STT_PRICES_READ_ON).toBe("2026-12-06")
    expect(Number.isNaN(Date.parse(STT_PRICES_READ_ON))).toBe(false)
  })

  // The table names each model itself: a client that asks for another model would have its streams priced as this one's.
  test.each(STT_PROVIDER_NAMES)("prices for %s the model its client asks for", (name) => {
    const platform = createTestPlatform({ allowList: createAllowList([...STT_PROVIDERS[name].hosts]) })
    STT_PROVIDERS[name].create({ ...platform, apiKey: "a-made-up-key" }).open({ keyterms: [], listener: listening().listener })

    expect([...new URL(platform.sockets.last().url).searchParams.values()]).toContain(STT_PRICES[name].model)
  })
})

describe("sttCostOf", () => {
  test("prices a stream open 60 s that was sent 45 s of audio by the 45 s at Deepgram and by the 60 s at AssemblyAI", () => {
    expect(sttCostOf("deepgram", stream())).toBeCloseTo(0.0036, 12)
    expect(sttCostOf("assemblyai", stream())).toBeCloseTo(0.005, 12)
  })

  test("prices an hour of what a provider bills by at its price of an hour", () => {
    expect(sttCostOf("deepgram", stream({ audioMs: HOUR }))).toBeCloseTo(0.288, 12)
    expect(sttCostOf("assemblyai", stream({ openMs: HOUR }))).toBeCloseTo(0.3, 12)
  })

  test("adds what key terms cost at Deepgram, and nothing at AssemblyAI, where they are included", () => {
    expect(sttCostOf("deepgram", stream({ keyterms: true }))).toBeCloseTo(0.004575, 12)
    expect(sttCostOf("deepgram", stream({ audioMs: HOUR, keyterms: true }))).toBeCloseTo(0.366, 12)
    expect(sttCostOf("assemblyai", stream({ keyterms: true }))).toBeCloseTo(0.005, 12)
  })

  test("leaves out what a provider does not bill by: the time open at Deepgram, and the audio sent at AssemblyAI", () => {
    expect(sttCostOf("deepgram", stream({ audioMs: 0, openMs: HOUR }))).toBe(0)
    expect(sttCostOf("assemblyai", stream({ openMs: 0, audioMs: HOUR }))).toBe(0)
  })

  test.each(STT_PROVIDER_NAMES)("the %s provider's stream that was sent nothing and was open no time costs 0, which is a price", (name) => {
    expect(sttCostOf(name, stream(NOTHING))).toBe(0)
    expect(sttCostOf(name, stream({ ...NOTHING, keyterms: true }))).toBe(0)
  })

  test("prices a Deepgram stream opened on the last day its price is known to hold, and none opened after that day", () => {
    expect(sttCostOf("deepgram", stream({ openedAt: "2027-02-13T23:59:59.999Z" }))).toBeCloseTo(0.0036, 12)
    expect(sttCostOf("deepgram", stream({ openedAt: "2027-02-14T00:00:00.000Z" }))).toBeNull()
    // Not even nothing is a price there: the row of a stream that was just opened says that its cost is not known.
    expect(sttCostOf("deepgram", stream({ openedAt: "2027-02-14T00:00:00.000Z", ...NOTHING }))).toBeNull()
  })

  // A date is compared whole. By the day of the month alone all three would come out wrong, and by the month and the day two.
  test("prices a Deepgram stream opened as the year before that day ends, and none opened as the next month or year begins", () => {
    expect(sttCostOf("deepgram", stream({ openedAt: "2026-12-31T23:59:59.999Z" }))).toBeCloseTo(0.0036, 12)
    expect(sttCostOf("deepgram", stream({ openedAt: "2027-03-01T00:00:00.000Z" }))).toBeNull()
    expect(sttCostOf("deepgram", stream({ openedAt: "2028-01-01T00:00:00.000Z" }))).toBeNull()
  })

  test("prices an AssemblyAI stream opened the day after Deepgram's price ends as on any other day: its own has no end in sight", () => {
    expect(sttCostOf("assemblyai", stream({ openedAt: "2027-02-14T00:00:00.000Z" }))).toBeCloseTo(0.005, 12)
  })
})
