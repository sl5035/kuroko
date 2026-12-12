import fs from "node:fs"
import path from "node:path"
import { workspaceFiles } from "../workspaces/emit"
import { generateWorld } from "./world"

/** Where generated workspaces are written: packages/evals/generated, which the repository does not keep. */
export const GENERATED_DIR = path.resolve(import.meta.dirname, "../../generated")

/** The seeds of each set: prompts and settings may be tuned on the practice set, and nobody looks at the test set before the run that counts. */
export const GENERATED_SETS = { practice: [1, 2, 3, 4], test: [101, 102, 103, 104, 105, 106, 107, 108] } as const

export type GeneratedSet = keyof typeof GENERATED_SETS

export function isGeneratedSet(name: string | undefined): name is GeneratedSet {
  return name !== undefined && Object.hasOwn(GENERATED_SETS, name)
}

/** Writes each workspace of a set into a folder of its own under `dir`/<set>, named after its seed, and says where. */
export function runGenerate(set: GeneratedSet, host: { stdout: { write(text: string): unknown } }, dir: string): number {
  for (const seed of GENERATED_SETS[set]) {
    const world = generateWorld(seed)
    const folder = path.join(dir, set, world.name)
    const files = workspaceFiles(world)
    fs.mkdirSync(folder, { recursive: true })
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
    host.stdout.write(`wrote ${world.name}, ${world.questions.length} questions, to ${folder}\n`)
  }
  return 0
}
