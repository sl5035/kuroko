import fs from "node:fs"
import { STOP_WORD_COUNT } from "@kuroko/core/bench"
import { FakeClock } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { BENCH_RESULT_FILE, DEFAULT_BENCH_CHUNKS, parseBenchArgs } from "../../src/bench/command"
import { SOURCE_SHARES } from "../../src/bench/corpus"
import { benchSearch, type SearchBenchResult } from "../../src/bench/search"
import { run } from "../../src/cli"
import { fakeHost, ownTempFolder } from "../support"

// A run writes a few thousand chunks with their vectors and searches them some thousand times: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

const NOON = Date.UTC(2026, 11, 4, 12)
const STEP_MS = 0.5

/** A clock on which every reading of the time that only moves forward comes half a millisecond after the one before. */
class SteppingClock extends FakeClock {
  override monotonic(): number {
    this.advance(STEP_MS)
    return super.monotonic()
  }
}

describe("benchSearch", () => {
  test("builds a database of made-up chunks, times every kind of search over it on the clock it is handed, and removes it", async () => {
    const temporary = ownTempFolder()
    const stages: string[] = []
    const whileRunning: string[][] = []
    const onStage = (stage: string): void => {
      stages.push(stage)
      whileRunning.push(fs.readdirSync(temporary))
    }

    const result = await benchSearch({ chunks: 2_000, seed: 1, clock: new SteppingClock(NOON), temporaryDir: temporary, onStage })

    const stepped = { p50: STEP_MS, p95: STEP_MS }
    const timedOnTheClock = { all: stepped, oneSource: stepped }
    expect(result).toEqual({
      benchmark: "search",
      date: expect.stringMatching(/^2026-12-04T12:00:\d{2}\.\d{3}Z$/),
      machine: {
        model: expect.any(String),
        cores: expect.any(Number),
        memoryGb: expect.any(Number),
        platform: expect.stringMatching(/^\w+ \w+$/),
        loadAverage: expect.any(Number)
      },
      versions: {
        node: process.version,
        sqlite: expect.stringMatching(/^3\.\d+\.\d+$/),
        sqliteVec: expect.stringMatching(/^v0\.\d+\.\d+/)
      },
      corpus: {
        seed: 1,
        chunks: 2_000,
        wordsPerChunk: 150,
        dimensions: 512,
        clusters: 8,
        vectors: expect.stringMatching(/^made up, by no embedding model: .+ on a real embedding model's vectors is not measured here\.$/),
        sourceShares: SOURCE_SHARES
      },
      build: { chunksMs: expect.any(Number), vectorsMs: expect.any(Number), databaseBytes: expect.any(Number) },
      queries: { each: 200, passes: 3, hits: 10, hitsPerLeg: 50, words: 4, commonestLeftOut: STOP_WORD_COUNT, sourceFilter: "linear" },
      latencyMs: {
        keyword: timedOnTheClock,
        vectorExactScan: timedOnTheClock,
        vector: timedOnTheClock,
        hybrid: {
          all: { p50: expect.any(Number), p95: expect.any(Number) },
          oneSource: { p50: expect.any(Number), p95: expect.any(Number) }
        }
      },
      recallAt10: { all: expect.any(Number), oneSource: expect.any(Number) }
    })
    // A hybrid search reads the clock itself, to hold its legs to their time limits.
    expect(result.latencyMs.hybrid.all.p50).toBeGreaterThan(STEP_MS)
    expect(result.latencyMs.hybrid.all.p95).toBe(result.latencyMs.hybrid.all.p50)
    // The chunks with their keyword index come to about 2 kB each, the vectors to about as much again.
    expect(result.build.databaseBytes).toBeGreaterThan(2_000 * 3_000)
    expect(result.build.databaseBytes).toBeLessThan(2_000 * 8_000)
    // Of the exact scan's ten nearest the two passes find 0.996 at this size, and every one within a single source. A
    // first pass that kept no more chunks than the hits it is asked for would find 0.919.
    expect(result.recallAt10.all).toBeGreaterThanOrEqual(0.995)
    expect(result.recallAt10.all).toBeLessThanOrEqual(1)
    expect(result.recallAt10.oneSource).toBe(1)
    expect(stages).toEqual([
      "writing 2000 chunks",
      "storing their vectors",
      "copying the vectors for the exact scan",
      "timing 200 searches of each kind, 3 times over"
    ])
    expect(whileRunning).toEqual(Array.from({ length: 4 }, () => [expect.stringMatching(/^kuroko-bench-/)]))
    expect(fs.readdirSync(temporary)).toEqual([])
  })

  test("gives the same result for the same seed and size on clocks that step alike: nothing in it is left to chance", async () => {
    const temporaryDir = ownTempFolder()
    const first = await benchSearch({ chunks: 300, seed: 5, clock: new SteppingClock(NOON), temporaryDir })
    const again = await benchSearch({ chunks: 300, seed: 5, clock: new SteppingClock(NOON), temporaryDir })

    // All but how busy the machine was at the end of each run.
    expect({ ...again, machine: first.machine }).toEqual(first)
    expect(first.corpus).toMatchObject({ seed: 5, chunks: 300 })
  })
})

describe("pnpm eval bench-search", () => {
  test("runs the benchmark, writes its result as JSON to the result file, making its folder, and prints what it measured", async () => {
    const resultFile = `${ownTempFolder()}/results/bench-search.json`
    const { host, stdout, stderr } = fakeHost()

    const status = await run(["bench-search", "--chunks", "300"], host, undefined, { clock: new SteppingClock(NOON), resultFile })

    const written = fs.readFileSync(resultFile, "utf8")
    const result = JSON.parse(written) as SearchBenchResult
    expect(status).toBe(0)
    expect(result).toMatchObject({
      benchmark: "search",
      corpus: { seed: 1, chunks: 300 },
      latencyMs: { vector: { all: { p50: STEP_MS } } }
    })
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
    expect(stdout().split("\n")).toEqual([
      "writing 300 chunks",
      "storing their vectors",
      "copying the vectors for the exact scan",
      "timing 200 searches of each kind, 3 times over",
      "300 chunks: median / 95th percentile in ms, over every source and over linear alone",
      "  keyword             0.50 / 0.50       0.50 / 0.50",
      "  vector, exact scan  0.50 / 0.50       0.50 / 0.50",
      "  vector              0.50 / 0.50       0.50 / 0.50",
      expect.stringMatching(/^ {2}hybrid {14}\d+\.\d{2} \/ \d+\.\d{2} +\d+\.\d{2} \/ \d+\.\d{2}$/),
      `wrote ${resultFile}`,
      ""
    ])
    expect(stderr()).toBe("")
  })

  test("writes its result to packages/evals/results/bench-search.json unless told otherwise, at 300,000 chunks", () => {
    expect(BENCH_RESULT_FILE).toMatch(/\/packages\/evals\/results\/bench-search\.json$/)
    expect(DEFAULT_BENCH_CHUNKS).toBe(300_000)
    expect(parseBenchArgs([])).toEqual({ chunks: 300_000 })
  })

  test("reads the number of chunks it is given", () => {
    expect(parseBenchArgs(["--chunks", "2000"])).toEqual({ chunks: 2_000 })
    expect(parseBenchArgs(["--chunks=1"])).toEqual({ chunks: 1 })
  })

  test.each([
    [["--chunks"]],
    [["--chunks", "0"]],
    [["--chunks", "many"]],
    [["--chunks", "2e3"]],
    [["--chunks", "-5"]],
    [["--wombat"]],
    [["2000"]]
  ])("does not understand %j", (args) => {
    expect(parseBenchArgs(args)).toBeUndefined()
  })
})
