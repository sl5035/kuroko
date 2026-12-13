import fs from "node:fs"
import path from "node:path"
import type { Clock } from "@kuroko/core/clock"
import { FakeClock } from "@kuroko/core/testing"
import { describe, expect, test } from "vitest"
import { run, type RunSeams, SMALL_WORKSPACE_DIR } from "../src/cli"
import { workspaceFiles } from "../src/workspaces/emit"
import { SMALL_WORLD } from "../src/workspaces/small"
import { fakeHost, ownTempFolder } from "./support"

const USAGE = `usage: pnpm eval <command>

  fixtures           write the small workspace's files to fixtures/workspaces/small
  fixtures --check   change nothing, and fail if those files are not exactly what the code produces
  generate <set>     write the made-up workspaces of a set, each from its seed, to packages/evals/generated/<set>/project-<seed>:
                     practice has the seeds 1 to 4, and test the seeds 101 to 108; no model is called
  generate team <set> [--chatter <n>] [--seeds <first>-<last>]
                     write the made-up workspaces of six projects in a team, each from its seed, to
                     packages/evals/generated/team-<set>/chatter-<n>/team-<seed>, refusing one its truth audit fails:
                     practice has the seeds 1001 to 1008, and test the seeds 2001 to 2020, or for test alone those from
                     <first> to <last> that --seeds names, drawn as test draws; <n> lines of chatter, 0, 2000 or 10000,
                     and 2000 unless told otherwise; for practice, print the labels' shares and each workspace's size; no
                     model is called
  retrieval          load the small workspace into a test core, ask every question of its questions.json through search,
                     and write how well keyword search, search by meaning and both found the evidence to
                     packages/evals/results/retrieval-small.json; no model is called
  record-checks      put every labelled line of the small workspace to the model that checks an answer's lines, with
                     the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, and write its replies to
                     packages/evals/recordings/line-check-<provider>.jsonl and their score to
                     packages/evals/results/line-check-<provider>.json
  record-extraction  put every labelled unit of what people write and say to the model that reads them for facts, with
                     the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, print whether that model stays or the role moves up
                     a tier, and write its replies to packages/evals/recordings/extraction-<provider>.jsonl and their
                     score to packages/evals/results/extraction-<provider>.json
  record-verdicts    put every pair of decisions written by hand to the model that judges whether the later replaces
                     the earlier, with the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, print whether the verdict stays
                     on that model or moves to the deep one, and write its replies to
                     packages/evals/recordings/verdict-<provider>.jsonl and their score to
                     packages/evals/results/verdict-<provider>.json
  record-notes --limit-usd <n>
                     load the small workspace into a core of its own that reads every chunk it reads for search with
                     OpenAI's model and the key in OPENAI_API_KEY, and write every call with its raw reply to
                     fixtures/recordings/notes/small.jsonl, which a test double replays; nothing is kept when a call
                     failed or the calls cost more than <n> dollars
  record-meeting     replay the labelled meeting fixtures/sessions/migration-standup.jsonl through a core of its own with
                     suggestions on and the key in OPENAI_API_KEY or ANTHROPIC_API_KEY, opening each chip as it appears,
                     and write the model's replies to packages/evals/recordings/meeting-chips-<provider>.jsonl and which
                     turns got a chip, beside never and every candidate, to packages/evals/results/meeting-chips-<provider>.json
  bench-search [--chunks <n>]
                     time keyword, vector and hybrid search over a temporary database of <n> made-up chunks, 300000
                     unless told otherwise, and write the result to packages/evals/results/bench-search.json
  time-embeddings <model> [--cold <n>] [--warm <n>]
                     time how long OpenAI's <model> takes to embed ten made-up questions in turn at 512 dimensions, on a
                     core of its own and the key in OPENAI_API_KEY: --cold calls 25 s apart, from 0 to 100 and 20 unless
                     told otherwise, then --warm calls back to back, from 1 to 500 and 50 unless told otherwise; print
                     the median, the 95th percentile and the slowest of each, and keep no reply
  answers --workspace <dir> [--workspace <dir> …] --versions <a,b,…> --out <file> [--limit-usd <n>] [--concurrency <n>] [--homes <dir>]
          [--picks <file>] [--primary]
                     load each workspace folder into a core of its own, or with --homes start a core on each home of it
                     that prepare made, with the key in OPENAI_API_KEY, put every question of its questions.json to each
                     named version of the answerer (rag, rag-recheck, rag-history, timeline, timeline-nocheck,
                     timeline-nodates, timeline-small, rag-lines, rag-wide, same-layout, read-all, timeline-built,
                     timeline-full, full-no-spoken, full-no-marks, full-no-linking, and the small model's rag-small,
                     rag-history-small, rag-lines-small, rag-wide-small, same-layout-small, read-all-small,
                     timeline-built-small and timeline-full-small, and rag-new, rag-history-new and timeline-tracker, shown
                     what rag, rag-history and timeline are under the later versions' prompt, and wide-full, shown what
                     rag-wide is with the records and marks of timeline-full's pack; those shown the product's
                     pack only with --homes; rag-deep, shown as many of the 50 top hits as fit 12000 characters, and
                     decision-index, shown as many of the chunks <file> names for the question as fit them, a JSON line
                     for each question with its workspace, its questionId and its chunkIds in a home, best first, only
                     with --homes and --picks; and agent and product, answered by the core of the home that links by meaning
                     with its own models, only with --homes: agent by its deeper search offered search and read alone, and
                     product by its own answer to the question typed),
                     <n> questions at a time, 4 unless told otherwise, and append a line for each answer to <file>; what
                     the file holds an answer of is not asked again, and the run stops once the answers it wrote cost more
                     than <n> dollars, 5 unless told otherwise; with --primary, only the questions whose labels mark
                     them primary are put
  answers --workspace <dir> --versions <a,b,…> --question "<text or id>"
                     put that one question to the versions and print their answers under each other; nothing is kept
  prepare --workspace <dir> [--workspace <dir> …] --homes <dir> [--linking on|off|both] [--concurrency <n>] --limit-usd <n> [--again]
                     load each workspace into a core of its own on <dir>/<workspace>/on and, or, off, where a decision whose
                     question names no topic is looked up by meaning or not, on unless told otherwise, with the key in
                     OPENAI_API_KEY; the core reads every chunk it reads for search; wait until every chunk has its vector,
                     every chunk read its reading and every note its vector, and keep every model call in
                     <dir>/<workspace>/<on|off>.cassette.jsonl and what came of it in <dir>/<workspace>/<on|off>.prepared.json;
                     <n> homes at a time, 4 unless told otherwise; a home prepared already is left as it is unless --again
                     says to prepare it again from scratch, a half-prepared one is prepared again from scratch, and a home's
                     core is stopped once this run's calls have cost more than the limit
  reading --workspace <dir> [--workspace <dir> …] --homes <dir> --out <path>
                     measure how the core read each team workspace into its on and off homes that prepare made, against the
                     truth its generator holds for the workspace's seed: the statements of a decision's value a claim was read
                     from, by place and wording, the look-alike lines read as a decision and with what speech act, and how the
                     claims of each decision were filed on topics; write <path>.json and its tables to <path>.md, print the
                     tables, and refuse a workspace the generator does not write or a home not prepared from it; no model is called
  score <answers file> --workspace <dir> [--workspace <dir> ...] [--out <dir>]
                     give each answer of an answers file its verdict by rule against the gold of its workspace, and write
                     the accuracy, the outdated answers, the citations, the times and the costs of each version, the versions
                     in pairs, and how the graders agree, to compare-<name>.json and compare-<name>.csv in <dir>,
                     packages/evals/results unless told otherwise, and each answer's verdict as a line to
                     compare-<name>.verdicts.jsonl there; no model is called
  grade <answers file> --workspace <dir> [--workspace <dir> ...] [--limit-usd <n>]
                     put each answer of an answers file that has no grade yet to an AI grader, Anthropic's model for the fast
                     answer with the key in ANTHROPIC_API_KEY, with the question and the gold answer and nothing of the version,
                     and append its verdicts to <answers file>.grades.jsonl; a failed call is tried again twice, and no call
                     is made once the calls have cost more than <n> dollars, 2 unless told otherwise
  hand-grade <answers file> --workspace <dir> [--workspace <dir> ...] [--n <count> | --drawn <file>]
                     show <count> answers of an answers file, 100 unless told otherwise, spread evenly over the versions and
                     the groups of questions, or the answers <file> lists in its order, such as the draw analyze writes,
                     one at a time with the question and the gold answer and nothing of the version, and append the grade
                     each key gives to <answers file>.hand.jsonl: y correct, n incorrect, s skip, q save and leave; what
                     the file holds already is not shown again
  analyze <answers file> --workspace <dir> [--workspace <dir> ...] [--out <dir>] [--compare <comparison> ...]
          [--deciding <comparison> ...] [--primary-versus <version>] [--draw <count>]
                     read an answers file with the AI grader's verdicts, the grades by hand and the evidence beside it, and
                     write analysis-<name>.json, a summary in analysis-<name>.md, CSVs, a pgfplots chart and the answers
                     the grader and the rule disagree on, to <dir>, packages/evals/results unless told otherwise: the
                     accuracy of each version by the grader, which decides, and by the rule; its outcomes, times, costs and
                     citations; its accuracy by every value of the questions' labels and by whether the newest statement
                     of the gold answer was shown; the grader's agreement with the grades by hand; and each comparison,
                     <a>,<b> with any conditions after an @ (primary, <slice>=<value> or <slice>!=<value>), with its
                     exact McNemar p and a bootstrap interval over workspaces, Holm's correction across the deciding ones;
                     --primary-versus sets every other version against <version> on the primary questions; it also draws
                     <count> answers, 200 unless told otherwise, over-sampling those graded incorrect and the questions the
                     versions disagree on, to analysis-<name>.hand-draw.jsonl for hand-grade --drawn; no model is called
  record <source> --container <id> --during <instant> --planted <text> [options]
                     ask a throwaway account of a source as the shared connector suite asks it, and write what it said to
                     fixtures/recordings/<source>/recorded.json with its shape beside it; run it once when the scenario's
                     two groups of changes are made, and again with --after-removals when its removals are
  probe <source> [--container <id>] [--during <instant>] [options]
                     ask the account and print counts, statuses and the headers that tell of a limit; nothing is written
      --container, --planted, --header, --reads and --replace <text>=<made-up> may each be given more than once;
      --since <instant>, --options <json>, --out <folder> and --home <folder> once. The account's secret is read from
      KUROKO_RECORD_ and the source's and the slot's names in capitals, as KUROKO_RECORD_GITHUB_TOKEN. With --home, the
      source is asked at the address on this Mac that the setting sources.endpoints of the core serving that folder gives
      it, and never at its own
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

/** What a recorder was handed of the command line and of the process it runs in. */
interface Handed {
  argv: string[]
  env: Record<string, string | undefined>
  clock: Clock
}

/** A recorder of a test's own, which asks no source: it keeps what it is handed, says a line on each stream and answers `status`. */
function recorderOf(status: number): { recorder: NonNullable<RunSeams["recorder"]>; handed: Handed[] } {
  const handed: Handed[] = []
  const recorder: NonNullable<RunSeams["recorder"]> = (argv, host, seams) => {
    handed.push({ argv, env: host.env, clock: seams.clock })
    host.stdout.write("said\n")
    host.stderr.write("failed\n")
    return Promise.resolve(status)
  }
  return { recorder, handed }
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
    [["generate", "team"]],
    [["generate", "team", "wombat"]],
    [["generate", "team", "practice", "test"]],
    [["generate", "team", "practice", "--chatter"]],
    [["generate", "team", "practice", "--chatter", "500"]],
    [["generate", "team", "practice", "--chatter", "2000", "--chatter", "0"]],
    [["generate", "team", "practice", "--chatty", "0"]],
    [["generate", "Team", "practice"]],
    [["record-checks", "--wombat"]],
    [["record-checks", "openai"]],
    [["Record-checks"]],
    [["record-extraction", "--wombat"]],
    [["record-extraction", "openai"]],
    [["Record-extraction"]],
    [["record-verdicts", "--wombat"]],
    [["record-verdicts", "openai"]],
    [["Record-verdicts"]],
    [["record-meeting", "--wombat"]],
    [["record-meeting", "openai"]],
    [["Record-meeting"]],
    [["record-notes"]],
    [["record-notes", "--wombat"]],
    [["record-notes", "--limit-usd", "1", "openai"]],
    [["Record-notes", "--limit-usd", "1"]],
    [["generate"]],
    [["generate", "wombat"]],
    [["generate", "practice", "test"]],
    [["Generate", "practice"]],
    [["bench-search", "--wombat"]],
    [["bench-search", "--chunks"]],
    [["bench-search", "--chunks", "0"]],
    [["bench-search", "2000"]],
    [["Bench-search"]],
    [["time-embeddings"]],
    [["time-embeddings", "--cold", "2"]],
    [["Time-embeddings", "text-embedding-3-small"]],
    [["reading"]],
    [["reading", "--workspace", "a", "--homes", "h"]],
    [["Reading", "--workspace", "a", "--homes", "h", "--out", "o"]],
    [["Record", "fixture"]],
    [["probes", "fixture"]],
    [["--container", "chat", "record", "fixture"]]
  ])("%j prints the usage to stderr, exits with 2 and writes nothing", async (argv) => {
    const dir = ownWorkspaceDir()
    const { host, stdout, stderr } = fakeHost()

    expect(await run(argv, host, dir)).toBe(2)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: USAGE })
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe("pnpm eval record and pnpm eval probe", () => {
  test.each(["record", "probe"])("hand %s to the recorder with the process's environment, its streams and a clock", async (command) => {
    const dir = ownWorkspaceDir()
    const { host, stdout, stderr } = fakeHost()
    const env = { KUROKO_RECORD_FIXTURE_TOKEN: "made-up-token" }
    const clock = new FakeClock()
    const { recorder, handed } = recorderOf(1)
    const argv = [command, "fixture", "--container", "chat"]

    expect(await run(argv, { ...host, env }, dir, { clock, recorder })).toBe(1)

    expect(handed).toHaveLength(1)
    expect(handed[0]?.argv).toEqual(argv)
    expect(handed[0]?.env).toBe(env)
    expect(handed[0]?.clock).toBe(clock)
    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "said\n", stderr: "failed\n" })
    expect(fs.existsSync(dir)).toBe(false)
  })

  test.each([0, 1, 2])("answer with the recorder's own status, %i", async (status) => {
    const { recorder } = recorderOf(status)

    expect(await run(["probe", "fixture"], fakeHost().host, ownWorkspaceDir(), { clock: new FakeClock(), recorder })).toBe(status)
  })

  test("a run that brings no clock hands the recorder one all the same, as the process's own run does", async () => {
    const { recorder, handed } = recorderOf(0)

    await run(["probe", "fixture"], fakeHost().host, ownWorkspaceDir(), { recorder })

    expect(handed.map(({ clock }) => typeof clock.sleep)).toEqual(["function"])
  })
})
