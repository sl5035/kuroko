import { describe, expect, test } from "vitest"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { syncStream } from "../../src/ingest/sync"
import type { SttProviderName } from "../../src/live/stt/types"
import { createKeytermSource, KEYTERM_PEOPLE_MS } from "../../src/server/keyterms"
import { writeSetting, writeSettings } from "../../src/store/index"
import { createTestPlatform } from "../../src/testing/index"
import { ACCOUNT, NEVER, openBench, type Bench } from "../ingest/support"
import { planOf } from "../store/support"
import { clockAfter, SMALL_WORKSPACE } from "./support"

// What the sample workspace gives, in the order the terms are chosen in, with the clock just after its last moment.
const FROM_SAMPLE = [
  "Jonas Reiter",
  "Ines Calder",
  "Theo Brandt",
  "Maya Okafor",
  "Sam Whitlock",
  "Billing migration",
  "ledger-service",
  "ENG"
]

// How each setting is read: by its key.
const SETTING_READ = "SEARCH settings USING INDEX sqlite_autoindex_settings_1 (key=?)"

/** So many made-up terms of the user's own, each with its number. */
const numbered = (count: number): string[] => Array.from({ length: count }, (_value, index) => `Made-up term ${index}`)

/** A bench that holds the sample workspace, with the clock just after its last moment: 2026-11-07T00:00:00.000Z. */
async function sampleBench(): Promise<Bench> {
  const bench = openBench(clockAfter(SMALL_WORKSPACE))
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream, signal: NEVER })
  return bench
}

/** The engine's steps for each statement that one call for the provider runs, one entry a statement, less the reads of a setting. */
function storeReadsOfACall(bench: Bench, provider: SttProviderName): string[] {
  return planOf(bench.db, (db) => createKeytermSource({ ...bench, db })(provider))
    .split(" || ")
    .filter((steps) => steps !== SETTING_READ)
}

describe("the key terms for a provider", () => {
  test("are none while key terms are switched off, which is how a core starts", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const keyterms = createKeytermSource(bench)

    expect([keyterms("deepgram"), keyterms("assemblyai")]).toEqual([[], []])
  })

  test("are the user's own, then the people named in the last 30 days, the open projects, the repositories and the issue prefixes", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook", "dual-write"] }, bench.logger)
    const keyterms = createKeytermSource(bench)

    expect([keyterms("deepgram"), keyterms("assemblyai")]).toEqual([
      ["Tallybrook", "dual-write", ...FROM_SAMPLE],
      ["Tallybrook", "dual-write", ...FROM_SAMPLE]
    ])
  })

  test("name a person an event named exactly 30 days ago, and not one named a millisecond before that", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const keyterms = createKeytermSource(bench)
    // Sam Whitlock was last named at 2026-10-30T16:05:00.000Z, the earliest of the five.
    bench.clock.advance(Date.parse("2026-10-30T16:05:00.000Z") + 2_592_000_000 - bench.clock.now())
    const atTheEdge = keyterms("deepgram")
    bench.clock.advance(1)

    expect(atTheEdge).toEqual(FROM_SAMPLE)
    expect(keyterms("deepgram")).toEqual(FROM_SAMPLE.filter((term) => term !== "Sam Whitlock"))
  })

  test("are 50 at the most for Deepgram and 100 for AssemblyAI", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource(bench)
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": numbered(100) }, bench.logger)
    const full = [keyterms("deepgram"), keyterms("assemblyai")]
    writeSettings(bench.db, { "stt.ownTerms": numbered(49) }, bench.logger)
    const deepgram = keyterms("deepgram")
    writeSettings(bench.db, { "stt.ownTerms": numbered(99) }, bench.logger)
    const assemblyai = keyterms("assemblyai")

    expect(full).toEqual([numbered(50), numbered(100)])
    expect(deepgram).toEqual([...numbered(49), "Jonas Reiter"])
    expect(assemblyai).toEqual([...numbered(99), "Jonas Reiter"])
  })

  test("leave out what is blocked, wherever it comes from", async () => {
    const bench = await sampleBench()
    const changes = { "stt.keyterms": true, "stt.ownTerms": ["Okafor", "Tallybrook"], "stt.blockedTerms": ["okafor", "ENG"] }
    writeSettings(bench.db, changes, bench.logger)

    expect(createKeytermSource(bench)("assemblyai")).toEqual([
      "Tallybrook",
      "Jonas Reiter",
      "Ines Calder",
      "Theo Brandt",
      "Sam Whitlock",
      "Billing migration",
      "ledger-service"
    ])
  })

  test("are read afresh at each call: a term stored between two calls is in the second list, and the switch turned off empties the third", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource(bench)
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const first = keyterms("deepgram")
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const second = keyterms("deepgram")
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)

    expect([first, second, keyterms("deepgram")]).toEqual([FROM_SAMPLE, ["Tallybrook", ...FROM_SAMPLE], []])
  })

  test("cannot be read while the stored list of blocked terms does not fit its schema, unless key terms are switched off", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource(bench)
    writeSettings(bench.db, { "stt.keyterms": true, "stt.blockedTerms": ["Okafor"] }, bench.logger)
    const readable = keyterms("deepgram")
    // As a build with other limits, or a hand on the file, would leave it: a term of 51 characters.
    writeSetting(bench.db, "stt.blockedTerms", ["Okafor", "q".repeat(51)])

    expect(readable).toEqual(FROM_SAMPLE.filter((term) => term !== "Maya Okafor"))
    // Read as empty, the list would block nothing; the message names the setting and nothing that was stored.
    expect(() => keyterms("deepgram")).toThrow(/^setting stt\.blockedTerms does not match its schema$/)
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)
    expect(keyterms("deepgram")).toEqual([])
  })

  test("are read from nothing but the settings while key terms are switched off, or while the user's own terms fill the list", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": numbered(50) }, bench.logger)
    const off = storeReadsOfACall(bench, "deepgram")
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const filled = storeReadsOfACall(bench, "deepgram")
    const roomForMore = storeReadsOfACall(bench, "assemblyai")

    expect([off, filled]).toEqual([[], []])
    // With room for more the people are read, through the index of their person: a read of the store is seen where there is one.
    expect(roomForMore.join(" || ")).toContain("SCAN i USING INDEX identity_principal")
  })
})

describe("how long ago an event may have named a person for their name to be a key term", () => {
  test("is 30 days: 2,592,000,000 ms", () => {
    expect(KEYTERM_PEOPLE_MS).toBe(2_592_000_000)
  })
})
