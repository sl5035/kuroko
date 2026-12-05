import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { LEG_SET_NAMES, type RetrievalResult } from "./suite"

/** Where the guarded numbers are listed with their floors: packages/evals/gates.json. */
export const GATES_FILE = path.resolve(import.meta.dirname, "../../gates.json")

const GATES_SCHEMA = z.array(
  z.strictObject({
    suite: z.literal("retrieval"),
    workspace: z.string().min(1),
    legs: z.enum(LEG_SET_NAMES),
    metric: z.enum(["recallAt5", "recallAt10", "mrr"]),
    // The least the number may be: a little below what was measured when the floor was set.
    floor: z.number().min(0).max(1)
  })
)

/** One guarded number of a suite's result, with the least it may be. */
export type Gate = z.infer<typeof GATES_SCHEMA>[number]

/** Reads the gate file, which lists every guarded number. */
export function readGates(file: string = GATES_FILE): Gate[] {
  return GATES_SCHEMA.parse(JSON.parse(fs.readFileSync(file, "utf8")))
}

/** The guarded numbers of a result that fell below their floors, a line for each that names it; none when every number holds. */
export function fallenBelow(result: RetrievalResult, gates: readonly Gate[]): string[] {
  return gates
    .filter(({ suite, workspace }) => suite === result.suite && workspace === result.workspace)
    .flatMap(({ suite, workspace, legs, metric, floor }) => {
      const measured = result.scores[legs][metric]
      return measured >= floor ? [] : [`${suite}/${workspace}: ${metric} of ${legs} is ${measured}, below its floor of ${floor}`]
    })
}
