import fs from "node:fs"
import path from "node:path"
import type { EvalHost } from "../cli"
import { LEG_SET_NAMES, runRetrievalSuite, type RetrievalResult } from "./suite"

/** Where the retrieval suite's results are kept: packages/evals/results. */
export const RETRIEVAL_RESULT_DIR = path.resolve(import.meta.dirname, "../../results")

const EXIT_OK = 0

/**
 * Runs the retrieval suite on a workspace folder, writes its result to `retrieval-<workspace>.json` in `resultDir` and
 * prints what it measured; resolves to the exit status, 0.
 */
export async function runRetrieval(
  host: EvalHost,
  { workspaceDir, resultDir }: { workspaceDir: string; resultDir: string }
): Promise<number> {
  const result = await runRetrievalSuite(workspaceDir)
  const file = path.join(resultDir, `retrieval-${result.workspace}.json`)
  fs.mkdirSync(resultDir, { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
  host.stdout.write(`${table(result)}wrote ${file}\n`)
  return EXIT_OK
}

/** The scores as lines of text: for each search its recall at five and at ten and its mean reciprocal rank. */
function table({ workspace, chunks, cannotShow, questions, embedding, readings, scores }: RetrievalResult): string {
  const cell = (value: number): string => value.toFixed(3).padEnd(11)
  const rows = LEG_SET_NAMES.map((legSet) => {
    const { recallAt5, recallAt10, mrr } = scores[legSet]
    return `  ${legSet.padEnd(9)}${cell(recallAt5)}${cell(recallAt10)}${mrr.toFixed(3)}`
  })
  return [
    `retrieval on the ${workspace} workspace: ${questions.answerable} questions with an answer, ${chunks} chunks`,
    `search by meaning uses ${embedding}`,
    `the ranking's notes are ${readings}`,
    ...cannotShow.map((what) => `this workspace cannot show ${what}`),
    `  ${"".padEnd(9)}${"recall@5".padEnd(11)}${"recall@10".padEnd(11)}MRR`,
    ...rows,
    ""
  ].join("\n")
}
