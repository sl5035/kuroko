import fs from "node:fs"
import path from "node:path"
import { workspaceFiles } from "./workspaces/emit"
import { SMALL_WORLD } from "./workspaces/small"

/** What a command needs from the process it runs in; Node's `process` is one. */
export interface EvalHost {
  stdout: { write(text: string): unknown }
  stderr: { write(text: string): unknown }
}

/** Where the small workspace is kept: fixtures/workspaces/small at the repository's root. */
export const SMALL_WORKSPACE_DIR = path.resolve(import.meta.dirname, "../../../fixtures/workspaces/small")

const USAGE = `usage: pnpm eval <command>

  fixtures           write the small workspace's files to fixtures/workspaces/small
  fixtures --check   change nothing, and fail if those files are not exactly what the code produces`
const EXIT_OK = 0
const EXIT_DIFFERENT = 1
const EXIT_USAGE = 2

/**
 * Runs one `pnpm eval` command and returns its exit status: 0 when it worked, 1 when the files in `dir` are not what the
 * code produces, 2 when the command was not understood.
 */
export function run(argv: string[], host: EvalHost, dir: string = SMALL_WORKSPACE_DIR): number {
  const check = argv.length === 2 && argv[1] === "--check"
  if (argv[0] !== "fixtures" || (argv.length > 1 && !check)) {
    host.stderr.write(`${USAGE}\n`)
    return EXIT_USAGE
  }
  const files = workspaceFiles(SMALL_WORLD)
  if (!check) {
    writeFiles(dir, files)
    host.stdout.write(`wrote ${Object.keys(files).length} files to ${dir}\n`)
    return EXIT_OK
  }
  const problems = differences(dir, files)
  if (problems.length === 0) {
    host.stdout.write(`${dir} holds exactly what the code produces\n`)
    return EXIT_OK
  }
  host.stderr.write(`${dir} does not hold what the code produces:\n${problems.map((problem) => `  ${problem}\n`).join("")}`)
  host.stderr.write("run `pnpm eval fixtures` to write the files again\n")
  return EXIT_DIFFERENT
}

function writeFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
}

/** What keeps a folder from holding exactly `files`: each file that is missing, differs or is not one of them, by name. */
function differences(dir: string, files: Record<string, string>): string[] {
  const present = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
  const problems: string[] = []
  for (const [name, text] of Object.entries(files)) {
    if (!present.includes(name)) problems.push(`${name} is missing`)
    else if (!fs.readFileSync(path.join(dir, name)).equals(Buffer.from(text))) problems.push(`${name} differs`)
  }
  // A hidden file, such as the one Finder leaves in a folder it has shown, is no part of a workspace.
  for (const name of present) {
    if (!name.startsWith(".") && !Object.hasOwn(files, name)) problems.push(`${name} is not a file the code produces`)
  }
  return problems
}

// Set rather than forced, so what was written to stdout has left before the process ends.
if (import.meta.main) process.exitCode = run(process.argv.slice(2), process)
