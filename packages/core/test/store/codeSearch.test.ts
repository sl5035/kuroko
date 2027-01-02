import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { openCodeStore, type CodeHead } from "../../src/store/code"
import {
  CODE_OUTPUT_SCHEMA,
  CODE_TASK,
  CODE_TASKS,
  MOST_LINES,
  MOST_MATCHES,
  MOST_PATHS,
  MOST_READ_CHARS,
  type CodeCall,
  type CodeResult,
  type CodeTaskInput
} from "../../src/store/codeSearch"
import { MemoryLogger } from "../../src/testing/index"
import { tempDir } from "./support"

const COMMIT = "1".repeat(40)

/** A copy for each repository, of these files by their path; what searches them, and the map of their folders. */
function searching(...repositories: Record<string, string | null>[]) {
  const file = path.join(tempDir(), "code.db")
  const code = openCodeStore({ file, logger: new MemoryLogger() })
  onTestFinished(() => code.close())
  repositories.forEach((files, index) => {
    const ref = { accountId: "acct", repositoryId: String(7001 + index) }
    const entries = Object.entries(files).map(([name, text], place) => ({ path: name, blob: `${index}${place}`.padStart(40, "0"), text }))
    const head: CodeHead = {
      name: `tallybrook/repo-${index}`,
      url: "https://github.example/x",
      visibility: "private",
      branch: "main",
      commit: COMMIT,
      committedAt: "2026-10-09T08:00:00.000Z"
    }
    code.keep(ref, entries)
    code.install(ref, head, entries, "2026-10-10T10:00:00.000Z")
  })
  const copies = code.copies().map(({ id }, index) => ({ id, prefix: repositories.length > 1 ? `repo-${index}/` : "" }))
  async function run(calls: CodeCall[] | null, over: Partial<CodeTaskInput> = {}): Promise<CodeResult[]> {
    const input: CodeTaskInput = { file, copies, calls, ...over }
    const output = await CODE_TASKS[CODE_TASK]?.(new TextEncoder().encode(JSON.stringify(input)))
    return CODE_OUTPUT_SCHEMA.parse(output).results
  }
  async function one(call: CodeCall): Promise<CodeResult> {
    const [result] = await run([call])
    if (result === undefined) throw new Error("the call has no result")
    return result
  }
  return {
    run,
    find: (part: string) => one({ tool: "find_files", part }),
    search: (pattern: string, under: string | null = null) => one({ tool: "search_code", pattern, under }),
    read: (name: string, from: number, to: number) => one({ tool: "read_file", path: name, from, to })
  }
}

/** `count` lines, each naming its own number. */
function numbered(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")
}

describe("finding files", () => {
  test("goes by a part of the path in any case, the team's own files before their tests", async () => {
    const { find } = searching({ "test/embedder.test.ts": "", "src/Embedder.ts": "", "src/other.ts": "" })

    expect(await find("embedder")).toEqual({ text: "2 files\nsrc/Embedder.ts\ntest/embedder.test.ts", found: 2, shown: [] })
    expect(await find("OTHER")).toMatchObject({ text: "1 file\nsrc/other.ts", found: 1 })
    expect(await find("ledger")).toEqual({ text: "No file has that in its path.", found: 0, shown: [] })
  })

  test("names no file that is no text", async () => {
    const { find } = searching({ "src/a.ts": "a", "src/b.ts": null })

    expect(await find("src")).toMatchObject({ text: "1 file\nsrc/a.ts" })
  })

  test("names 60 paths and tells how many there are", async () => {
    const files = (count: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`src/${String(index).padStart(3, "0")}.ts`, ""]))

    expect(MOST_PATHS).toBe(60)
    expect((await searching(files(60)).find("src")).text.split("\n")).toHaveLength(61)
    const more = await searching(files(61)).find("src")
    expect([more.found, more.text.split("\n").length]).toEqual([61, 61])
  })
})

describe("searching the lines", () => {
  test("goes by a regular expression in any case, and shows each line with where it stands", async () => {
    const { search } = searching({ "src/limits.ts": "// The limits\r\n  export const MOST = 3\r\nmost()", "src/other.ts": "none" })

    const found = await search("\\bmost\\b")

    expect(found.text).toBe("2 lines match\nsrc/limits.ts:2: export const MOST = 3\nsrc/limits.ts:3: most()")
    expect(found.found).toBe(2)
    expect(found.shown).toEqual([
      { copy: 1, commit: COMMIT, path: "src/limits.ts", blob: "0".repeat(40), from: 2, lines: ["  export const MOST = 3"] },
      { copy: 1, commit: COMMIT, path: "src/limits.ts", blob: "0".repeat(40), from: 3, lines: ["most()"] }
    ])
  })

  test("reads a line's own start and end in ^ and $", async () => {
    const { search } = searching({ "a.ts": "first\nsecond\nthird" })

    expect((await search("^second$")).text).toBe("1 line matches\na.ts:2: second")
  })

  test("shows the team's own code before its tests", async () => {
    const files = { "e2e/a.ts": "hit", "src/a.test.ts": "hit", "src/b.ts": "hit", "tests/c.ts": "hit" }

    const { shown } = await searching(files).search("hit")

    expect(shown.map((line) => line.path)).toEqual(["src/b.ts", "e2e/a.ts", "src/a.test.ts", "tests/c.ts"])
  })

  test("looks only where the path holds what it was given", async () => {
    const { search } = searching({ "src/a.ts": "hit", "docs/a.md": "hit" })

    expect((await search("hit", "DOCS/")).shown.map((line) => line.path)).toEqual(["docs/a.md"])
    expect((await search("hit", "nowhere")).text).toBe("No line matches.")
  })

  test("shows 40 lines and tells how many match", async () => {
    const lines = (count: number): string => Array.from({ length: count }, () => "hit").join("\n")

    expect(MOST_MATCHES).toBe(40)
    expect(await searching({ "a.ts": lines(40) }).search("hit")).toMatchObject({
      found: 40,
      text: expect.stringMatching(/^40 lines match\n/)
    })
    const more = await searching({ "a.ts": lines(41) }).search("hit")
    expect([more.found, more.shown.length, more.text.split("\n")[0]]).toEqual([41, 40, "41 lines match, the first 40"])
  })

  test("cuts a line of more than 220 characters in what it says, and keeps up to 1,000 of it", async () => {
    const { text, shown } = await searching({ "a.ts": `hit${"x".repeat(2_000)}` }).search("hit")

    expect(text).toBe(`1 line matches\na.ts:1: hit${"x".repeat(217)}…`)
    expect(shown[0]?.lines).toEqual([`hit${"x".repeat(997)}…`])
  })

  test("says so of a pattern that is no regular expression, and runs the others of the round", async () => {
    const { run } = searching({ "a.ts": "hit" })

    const results = await run([
      { tool: "search_code", pattern: "(", under: null },
      { tool: "search_code", pattern: "hit", under: null }
    ])

    expect(results.map(({ text }) => text)).toEqual(["Not run: the pattern is no regular expression.", "1 line matches\na.ts:1: hit"])
  })
})

describe("reading a file", () => {
  test("gives its lines numbered, and tells which of how many", async () => {
    const { read } = searching({ "src/a.ts": "one\ntwo\nthree" })

    expect(await read("src/a.ts", 2, 3)).toEqual({
      text: "src/a.ts, lines 2 to 3 of 3\n2: two\n3: three",
      found: 2,
      shown: [{ copy: 1, commit: COMMIT, path: "src/a.ts", blob: "0".repeat(40), from: 2, lines: ["two", "three"] }]
    })
  })

  test.each([
    ["before the first", 0, 1, "lines 1 to 1"],
    ["past the last", 9, 12, "lines 3 to 3"],
    ["that end before they begin", 2, 1, "lines 2 to 2"]
  ])("gives the nearest there is for lines %s", async (_label, from, to, told) => {
    expect((await searching({ "a.ts": "one\ntwo\nthree" }).read("a.ts", from, to)).text).toContain(told)
  })

  test("gives 160 lines at most", async () => {
    const { read } = searching({ "a.ts": numbered(400) })

    expect(MOST_LINES).toBe(160)
    expect((await read("a.ts", 11, 170)).found).toBe(160)
    expect((await read("a.ts", 11, 171)).text).toContain("a.ts, lines 11 to 170 of 400\n")
  })

  test("stops before the line that would pass 24,000 characters, and gives one line whatever its length", async () => {
    // Lines past 1,000 characters are cut, so that one more makes 1,001 of each.
    const long = `${"x".repeat(1_500)}\n`.repeat(40)

    expect(MOST_READ_CHARS).toBe(24_000)
    expect((await searching({ "a.ts": long }).read("a.ts", 1, 40)).found).toBe(23)
    expect((await searching({ "a.ts": `${"x".repeat(1_000)}\n`.repeat(40) }).read("a.ts", 1, 40)).found).toBe(24)
  })

  test("says so where there is no such file, and where the file is no text", async () => {
    const { read } = searching({ "a.ts": "a", "b.ts": null })

    expect([(await read("c.ts", 1, 2)).text, (await read("b.ts", 1, 2)).text]).toEqual(["There is no such file.", "There is no such file."])
  })
})

describe("several repositories", () => {
  test("have each path open with its repository's own, and a file is read from the one its path names", async () => {
    const { find, search, read } = searching({ "src/a.ts": "hit one" }, { "src/a.ts": "hit two" })

    expect((await find("a.ts")).text).toBe("2 files\nrepo-0/src/a.ts\nrepo-1/src/a.ts")
    expect((await search("hit")).shown.map(({ copy, path: shown }) => [copy, shown])).toEqual([
      [1, "repo-0/src/a.ts"],
      [2, "repo-1/src/a.ts"]
    ])
    expect((await search("hit", "repo-1/")).found).toBe(1)
    expect((await read("repo-1/src/a.ts", 1, 1)).text).toContain("1: hit two")
    expect((await read("src/a.ts", 1, 1)).text).toBe("There is no such file.")
  })

  test("are searched only as far as the copies asked for, and one that is gone holds nothing", async () => {
    const { run } = searching({ "a.ts": "hit" }, { "a.ts": "hit" })
    const calls: CodeCall[] = [{ tool: "search_code", pattern: "hit", under: null }]

    expect((await run(calls, { copies: [{ id: 2, prefix: "" }] }))[0]).toMatchObject({ found: 1, shown: [{ copy: 2 }] })
    expect((await run(calls, { copies: [{ id: 9, prefix: "" }] }))[0]).toMatchObject({ found: 0 })
  })
})

describe("the map of the code", () => {
  test("tells each folder with how many files stand in it, and how the README of the repository opens", async () => {
    const files = {
      "README.md": "# Ledger\n\nWrites invoices.",
      "src/a.ts": "",
      "src/store/b.ts": "",
      "src/store/c.ts": "",
      "docs/README.md": "no"
    }

    const [map] = await searching(files).run(null)

    expect(map?.text).toBe(
      "Folders, with how many files each holds:\n./ (1)\ndocs/ (1)\nsrc/ (1)\nsrc/store/ (2)\n\nREADME.md:\n# Ledger\n\nWrites invoices."
    )
    expect(map).toMatchObject({ found: 5, shown: [{ path: "README.md", from: 1, lines: ["# Ledger", "", "Writes invoices."] }] })
  })

  test("goes five folders deep, and counts what lies deeper at the fifth", async () => {
    const [map] = await searching({ "a/b/c/d/e/f/g.ts": "", "a/b/c/d/e/h.ts": "" }).run(null)

    expect(map?.text).toContain("\na/b/c/d/e/ (2)")
  })

  test("tells a folder of more than 60 folders as one line", async () => {
    const files = (count: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`cases/case-${index}/a.ts`, ""]))

    expect((await searching(files(60)).run(null))[0]?.text.split("\n")).toHaveLength(61)
    expect((await searching(files(61)).run(null))[0]?.text).toBe("Folders, with how many files each holds:\ncases/ (61)")
  })

  test("goes less deep where it would be longer than 20,000 characters", async () => {
    const wide = Object.fromEntries(
      Array.from({ length: 50 }, (_, outer) =>
        Array.from({ length: 50 }, (_unused, inner) => [`folder-${outer}/inside-${inner}/a.ts`, ""] as const)
      ).flat()
    )

    const [map] = await searching(wide).run(null)

    expect(map?.text.split("\n")).toHaveLength(51)
    expect(map?.text).toContain("\nfolder-0/ (50)")
  })
})
