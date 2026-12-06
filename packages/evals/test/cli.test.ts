import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../src/cli"
import { workspaceFiles } from "../src/workspaces/emit"
import { SMALL_WORLD } from "../src/workspaces/small"
import { fakeHost, ownTempFolder } from "./support"

const USAGE = `usage: pnpm eval <command>

  fixtures           write the small workspace's files to fixtures/workspaces/small
  fixtures --check   change nothing, and fail if those files are not exactly what the code produces
  retrieval          load the small workspace into a test core, ask every question of its questions.json through search,
                     and write how well keyword search, search by meaning and both found the evidence to
                     packages/evals/results/retrieval-small.json; no model is called
  bench-search [--chunks <n>]
                     time keyword, vector and hybrid search over a temporary database of <n> made-up chunks, 300000
                     unless told otherwise, and write the result to packages/evals/results/bench-search.json
`
const FILE_NAMES = [
  "docs.jsonl",
  "github.jsonl",
  "linear.jsonl",
  "meetings.jsonl",
  "people.jsonl",
  "questions.json",
  "slack.jsonl",
  "workspace.json"
]

/** A folder for a workspace that does not exist yet, two levels inside a temporary folder of the test's own. */
function ownWorkspaceDir(): string {
  return path.join(ownTempFolder(), "workspaces", "small")
}

/** A folder into which the command has just written the workspace. */
async function writtenWorkspaceDir(): Promise<string> {
  const dir = ownWorkspaceDir()
  await run(["fixtures"], fakeHost().host, dir)
  return dir
}

/** The text of every file in a folder, by name. */
function readFolder(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]))
}

describe("pnpm eval fixtures", () => {
  test("writes the small workspace's files into the folder, which it makes first", async () => {
    const dir = ownWorkspaceDir()
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["fixtures"], host, dir)).toBe(0)

    expect(Object.keys(readFolder(dir)).sort()).toEqual(FILE_NAMES)
    expect(readFolder(dir)).toEqual(workspaceFiles(SMALL_WORLD))
    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: `wrote 8 files to ${dir}\n`, stderr: "" })
  })

  test("puts back a file that was changed or removed, and leaves alone a file it does not produce", async () => {
    const dir = await writtenWorkspaceDir()
    fs.writeFileSync(path.join(dir, "slack.jsonl"), "{}\n")
    fs.rmSync(path.join(dir, "questions.json"))
    fs.writeFileSync(path.join(dir, "notes.txt"), "kept\n")

    expect(await run(["fixtures"], fakeHost().host, dir)).toBe(0)

    expect(readFolder(dir)).toEqual({ ...workspaceFiles(SMALL_WORLD), "notes.txt": "kept\n" })
  })
})

describe("pnpm eval fixtures --check", () => {
  test("exits with 0 when the folder holds exactly what the code produces", async () => {
    const dir = await writtenWorkspaceDir()
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["fixtures", "--check"], host, dir)).toBe(0)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: `${dir} holds exactly what the code produces\n`, stderr: "" })
  })

  test("exits with 1 and names each file that differs, is missing or is not one the code produces, changing none of them", async () => {
    const dir = await writtenWorkspaceDir()
    fs.appendFileSync(path.join(dir, "slack.jsonl"), "\n")
    fs.writeFileSync(path.join(dir, "workspace.json"), "{}\n")
    fs.rmSync(path.join(dir, "questions.json"))
    fs.writeFileSync(path.join(dir, "notion.jsonl"), "")
    const before = readFolder(dir)
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["fixtures", "--check"], host, dir)).toBe(1)

    expect(stderr()).toBe(
      [
        `${dir} does not hold what the code produces:`,
        "  slack.jsonl differs",
        "  workspace.json differs",
        "  questions.json is missing",
        "  notion.jsonl is not a file the code produces",
        "run `pnpm eval fixtures` to write the files again",
        ""
      ].join("\n")
    )
    expect(stdout()).toBe("")
    expect(readFolder(dir)).toEqual(before)
  })

  test("tells files apart by their bytes, so a line ending that changed is a difference", async () => {
    const dir = await writtenWorkspaceDir()
    const file = path.join(dir, "questions.json")
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("\n", "\r\n"))
    const { host, stderr } = fakeHost()

    expect(await run(["fixtures", "--check"], host, dir)).toBe(1)

    expect(stderr()).toContain("  questions.json differs\n")
  })

  test("tells apart a file in which one character became another, though it is as long as it was", async () => {
    const dir = await writtenWorkspaceDir()
    const file = path.join(dir, "questions.json")
    const written = fs.readFileSync(file, "utf8")
    // A gold answer edited by hand: the cap on retries, 3, turned back into the 5 it replaced.
    const edited = written.replace('"answer": "3"', '"answer": "5"')
    fs.writeFileSync(file, edited)
    const { host, stderr } = fakeHost()

    expect(await run(["fixtures", "--check"], host, dir)).toBe(1)

    expect([edited === written, edited.length]).toEqual([false, written.length])
    expect(stderr()).toContain("  questions.json differs\n")
  })

  test("leaves a hidden file out of the comparison", async () => {
    const dir = await writtenWorkspaceDir()
    fs.writeFileSync(path.join(dir, ".DS_Store"), "")

    expect(await run(["fixtures", "--check"], fakeHost().host, dir)).toBe(0)
  })

  test("exits with 1 and calls every file missing when the folder is not there, without making it", async () => {
    const dir = ownWorkspaceDir()
    const { host, stderr } = fakeHost()

    expect(await run(["fixtures", "--check"], host, dir)).toBe(1)

    expect(stderr().split("\n").slice(1, -2).sort()).toEqual(FILE_NAMES.map((name) => `  ${name} is missing`))
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe("the workspace kept in the repository", () => {
  test("lies in fixtures/workspaces/small at the repository's root", () => {
    expect(SMALL_WORKSPACE_DIR).toBe(path.resolve(import.meta.dirname, "../../../fixtures/workspaces/small"))
  })

  test("is exactly what the code produces, so the two cannot drift apart", async () => {
    const { host, stderr } = fakeHost()

    expect({ status: await run(["fixtures", "--check"], host), stderr: stderr() }).toEqual({ status: 0, stderr: "" })
  })
})

describe("a command line that is not understood", () => {
  test.each([
    [[]],
    [["wombat"]],
    [["--check"]],
    [["--check", "fixtures"]],
    [["fixtures", "--wombat"]],
    [["fixtures", "small"]],
    [["fixtures", "--check", "--check"]],
    [["fixtures", "--check", "wombat"]],
    [["Fixtures"]],
    [["retrieval", "--wombat"]],
    [["retrieval", "small"]],
    [["Retrieval"]],
    [["bench-search", "--wombat"]],
    [["bench-search", "--chunks"]],
    [["bench-search", "--chunks", "0"]],
    [["bench-search", "2000"]],
    [["Bench-search"]]
  ])("%j prints the usage to stderr, exits with 2 and writes nothing", async (argv) => {
    const dir = ownWorkspaceDir()
    const { host, stdout, stderr } = fakeHost()

    expect(await run(argv, host, dir)).toBe(2)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: USAGE })
    expect(fs.existsSync(dir)).toBe(false)
  })
})
