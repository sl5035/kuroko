import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import type { Clock } from "@kuroko/core/clock"
import type { EvalHost } from "../cli"
import { benchSearch, type FilteredLatency, type SearchBenchResult } from "./search"

/** Where the search benchmark's result is kept: packages/evals/results/bench-search.json. */
export const BENCH_RESULT_FILE = path.resolve(import.meta.dirname, "../../results/bench-search.json")

/** The size the search benchmark runs at unless told otherwise: what one user's sources may come to. */
export const DEFAULT_BENCH_CHUNKS = 300_000

const SEED = 1
const EXIT_OK = 0
const ROWS: [label: string, kind: keyof SearchBenchResult["latencyMs"]][] = [
  ["keyword", "keyword"],
  ["vector, exact scan", "vectorExactScan"],
  ["vector", "vector"],
  ["hybrid", "hybrid"],
  ["hybrid of 100", "hybridOf100"],
  ["ranking of 100", "ranking"]
]

/** Reads the arguments of `bench-search`, or returns undefined when they cannot be understood. */
export function parseBenchArgs(args: string[]): { chunks: number } | undefined {
  let given: string | undefined
  try {
    given = parseArgs({ args, options: { chunks: { type: "string" } }, strict: true, allowPositionals: false }).values.chunks
  } catch (err) {
    if (isParseFailure(err)) return undefined
    throw err
  }
  if (given === undefined) return { chunks: DEFAULT_BENCH_CHUNKS }
  return /^[1-9]\d{0,8}$/.test(given) ? { chunks: Number(given) } : undefined
}

/** Whether an error is the argument parser's own, about arguments it could not read: each of those carries one of its codes. */
export function isParseFailure(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")
}

/** Runs the search benchmark, writes its result to `resultFile` and prints what it measured; resolves to the exit status, 0. */
export async function runSearchBench(
  { chunks }: { chunks: number },
  host: EvalHost,
  { clock, resultFile }: { clock: Clock; resultFile: string }
): Promise<number> {
  const result = await benchSearch({ chunks, seed: SEED, clock, onStage: (stage) => host.stdout.write(`${stage}\n`) })
  fs.mkdirSync(path.dirname(resultFile), { recursive: true })
  fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`${summary(result)}wrote ${resultFile}\n`)
  return EXIT_OK
}

/**
 * The timings as lines of text: for each kind of search its median and 95th percentile, over every source and over one; then what the
 * ranking adds at the 95th percentile, and how often the first passes changed its first 30.
 */
function summary({ corpus, queries, latencyMs, rankingOverHybridP95, firstThirty }: SearchBenchResult): string {
  const pair = ({ p50, p95 }: FilteredLatency["all"]): string => `${p50.toFixed(2)} / ${p95.toFixed(2)}`.padEnd(18)
  const lines = ROWS.map(([label, kind]) => `  ${label.padEnd(20)}${pair(latencyMs[kind].all)}${pair(latencyMs[kind].oneSource)}`.trimEnd())
  const heading = `${corpus.chunks} chunks: median / 95th percentile in ms, over every source and over ${queries.sourceFilter} alone`
  const { all, oneSource } = rankingOverHybridP95
  const over = `the ranking's 95th percentile over the hybrid's: ${all.toFixed(2)} / ${oneSource.toFixed(2)} ms`
  const { changed, questions } = firstThirty
  const held = `the ranking's first 30 differ from those of every chunk scored exactly for ${changed} of ${questions} questions`
  return `${heading}\n${lines.join("\n")}\n${over}\n${held}\n`
}
