import fs from "node:fs"
import path from "node:path"
import { isSourceName, SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { ConnectorRegistry } from "../../../src/connectors/registry"
import { FakeClock } from "../../../src/testing/index"
import { runRecorder, secretVariable } from "../../../src/testing/recorder/command"

// Each page is named after its source, and gives the scenario that source's recording is made by.
const FOLDER = path.resolve(import.meta.dirname, "../../../../../docs/recording")
const PAGES = fs
  .readdirSync(FOLDER)
  .filter((name) => name.endsWith(".md"))
  .sort()
const FENCED = /^```.*\n([\s\S]*?)\n```$/gm
const COMMAND = /^\s*pnpm eval (?:record|probe) /
const MOMENT = "2026-10-10T09:04:00.000Z"
// With no source to build, a command line the recorder takes ends at the source's secret, or where its connector is looked for.
const NO_SOURCE = {} as ConnectorRegistry
// What every command of a page types, since its recording fails without it: the path a connector posts its reads to, and a
// header its check reads. The recorder takes a command as readily without them.
const EVERY_COMMAND_CARRIES = {
  "linear.md": ["--reads /graphql"],
  "slack.md": ["--reads /api/auth.test", "--header x-oauth-scopes"]
}

/** What a command line came to: its exit status, and what it wrote to each of its streams. */
interface Ended {
  status: number
  stdout: string
  stderr: string
}

function textOf(page: string): string {
  return fs.readFileSync(path.join(FOLDER, page), "utf8")
}

/** The recorder's commands a page types, each the text of a fenced block of its own, a line that ends in a backslash joined to the next. */
function commandsOf(page: string): string[] {
  return [...textOf(page).matchAll(FENCED)].map(([, block = ""]) => block.replaceAll("\\\n", "")).filter((block) => COMMAND.test(block))
}

/**
 * The words a shell hands the recorder of a command typed after `pnpm eval`, with a moment for `<during>` and `<since>` and a
 * made-up word for every other text of the account. A text in single quotes is one word, or part of one, with its quotes dropped.
 */
function argvOf(command: string): string[] {
  const typed = command.replace(/<[^>]*>/g, (own) => (own === "<during>" || own === "<since>" ? MOMENT : "made-up"))
  return (typed.match(/(?:[^\s']+|'[^']*')+/g) ?? []).map((word) => word.replaceAll("'", "")).slice(2)
}

/** How a command line the recorder takes ends with nothing in the environment: at the secret of the source's first slot, if it has one. */
function endingOf(source: string): Ended {
  const slots: readonly string[] = isSourceName(source) ? SOURCE_SECRET_SLOTS[source] : []
  const [slot] = slots
  return slot === undefined
    ? { status: 1, stdout: "", stderr: `kuroko recorder: no connector exists for the source ${source}\n` }
    : { status: 2, stdout: "", stderr: `kuroko recorder: set ${secretVariable(source, slot)} to the throwaway account's secret\n` }
}

/** Runs a command line with nothing in the environment, on a registry that holds no source, and keeps what it wrote. */
async function typed(argv: string[]): Promise<Ended> {
  const stdout: string[] = []
  const stderr: string[] = []
  const host = { env: {}, stdout: { write: (text: string) => stdout.push(text) }, stderr: { write: (text: string) => stderr.push(text) } }
  const status = await runRecorder(argv, host, { clock: new FakeClock(), registry: NO_SOURCE })
  return { status, stdout: stdout.join(""), stderr: stderr.join("") }
}

describe("the pages that give the scenario a source's recording is made by", () => {
  test.each(PAGES)("every command %s types is one the recorder takes", async (page) => {
    const commands = commandsOf(page)
    // A command typed anywhere but at the head of a fenced block would be checked by nobody.
    const begun = textOf(page)
      .split("\n")
      .filter((line) => COMMAND.test(line))
    expect(commands).toHaveLength(begun.length)
    const ending = endingOf(path.basename(page, ".md"))
    for (const command of commands) {
      // A shell ends a command at a line that does not end in a backslash, and runs the next line by itself.
      const said = { command, lines: command.split("\n").length, ...(await typed(argvOf(command))) }
      expect(said).toEqual({ command, lines: 1, ...ending })
    }
  })

  test.each(Object.entries(EVERY_COMMAND_CARRIES))("every command %s types carries what its recording needs: %j", (page, flags) => {
    for (const command of commandsOf(page)) {
      const words = ` ${argvOf(command).join(" ")} `
      expect({ command, lacks: flags.filter((flag) => !words.includes(` ${flag} `)) }).toEqual({ command, lacks: [] })
    }
  })

  test("finds the commands of each page", () => {
    expect(PAGES).toEqual(expect.arrayContaining(["github.md", "linear.md", "slack.md"]))
    for (const page of ["github.md", "linear.md", "slack.md"]) {
      const commands = commandsOf(page).map(argvOf)
      expect(commands.length).toBeGreaterThanOrEqual(3)
      expect(commands.map(([command]) => command)).toContain("record")
    }
  })
})
