import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { parseScoringArgs } from "../../src/scoring/command"
import { gradesFileOf, handFileOf, readAnswers, readQuestions, type Answer } from "../../src/scoring/files"
import type { CompareResult } from "../../src/scoring/score"
import { fakeHost, ownTempFolder } from "../support"
import { answer, object } from "./support"

/** Writes a workspace folder of the test's own that holds the questions and nothing else of a workspace, and returns it. */
function workspaceDir(name: string, questions: readonly unknown[]): string {
  const dir = path.join(ownTempFolder(), name)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, "workspace.json"), JSON.stringify({ name }))
  fs.writeFileSync(path.join(dir, "questions.json"), JSON.stringify(questions))
  return dir
}

/** Writes lines of JSON to a file of the test's own, and returns the file. */
function linesFile(name: string, lines: readonly unknown[]): string {
  const file = path.join(ownTempFolder(), name)
  fs.writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
  return file
}

/** An answer as the answers file holds it, with the members the scoring does not read. */
function line(given: Answer): unknown {
  return { ...given, draft: null, inputTokens: 900, outputTokens: 40 }
}

const QUESTIONS = [
  {
    id: "owner",
    kind: "changed",
    basis: "tracker",
    question: "Who owns the migration now?",
    answer: "Theo Brandt",
    previous: "Maya Okafor",
    evidence: [object("linear/issue:ENG-1")],
    previousEvidence: [object("slack/m0")],
    terms: ["migration"]
  },
  {
    id: "earlier-owner",
    kind: "history",
    basis: "tracker",
    question: "Who owned the migration before Theo?",
    answer: "Maya Okafor",
    previous: null,
    evidence: [object("linear/issue:ENG-1")],
    previousEvidence: [],
    terms: ["migration"]
  },
  {
    id: "budget",
    kind: "unanswerable",
    basis: null,
    question: "What is the budget?",
    answer: null,
    previous: null,
    evidence: [],
    previousEvidence: [],
    terms: []
  }
]
const ANSWERS = [
  answer("rag", "owner", {
    workspace: "tiny",
    answer: "Maya Okafor",
    citations: [object("slack/m0")],
    retrievalMs: 200,
    ms: 1_800,
    costUsd: 0.004
  }),
  answer("rag", "earlier-owner", { workspace: "tiny", notRecorded: true, retrievalMs: 200, ms: 1_000, costUsd: 0.002 }),
  answer("rag", "budget", { workspace: "tiny", notRecorded: true, retrievalMs: 200, ms: 800, costUsd: 0.003 }),
  answer("timeline", "owner", { workspace: "tiny", answer: "Theo Brandt", retrievalMs: 200, ms: 4_800, costUsd: 0.008 }),
  answer("timeline", "earlier-owner", { workspace: "tiny", answer: "Maya Okafor", retrievalMs: 200, ms: 2_800, costUsd: 0.006 }),
  answer("timeline", "budget", { workspace: "tiny", notRecorded: true, retrievalMs: 200, ms: 1_800, costUsd: 0.004 })
]
const TABLE = [
  "answers.jsonl: 6 answers from 1 workspace",
  "accuracy by the rule, with the number of answers",
  "                    overall       changed-tracker  changed-conversation  history       unchanged     unanswerable",
  "  rag               0.333 (3)     0.000 (1)        - (0)                 0.000 (1)     - (0)         1.000 (1)",
  "  timeline          1.000 (3)     1.000 (1)        - (0)                 1.000 (1)     - (0)         1.000 (1)",
  ""
].join("\n")

describe("pnpm eval score", () => {
  test("writes the comparison and a row for each version, and prints the accuracy of the versions by group", async () => {
    const out = path.join(ownTempFolder(), "results")
    const answersFile = linesFile("answers.jsonl", ANSWERS.map(line))
    const { host, stdout, stderr } = fakeHost()

    const status = await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], host)

    expect({ status, stderr: stderr() }).toEqual({ status: 0, stderr: "" })
    const jsonFile = path.join(out, "compare-answers.json")
    const csvFile = path.join(out, "compare-answers.csv")
    expect(stdout()).toBe(`${TABLE}wrote ${jsonFile}\nwrote ${csvFile}\nwrote ${path.join(out, "compare-answers.verdicts.jsonl")}\n`)
    const result = JSON.parse(fs.readFileSync(jsonFile, "utf8")) as CompareResult
    expect(result).toMatchObject({ suite: "compare", answersFile: "answers.jsonl", answers: 6, workspaces: ["tiny"], agreement: null })
    expect(result.versions.map(({ version, overall }) => [version, overall.n, overall.correct])).toEqual([
      ["rag", 3, 1],
      ["timeline", 3, 3]
    ])
    expect(
      result.pairs.map(({ first, second, overall }) => [first, second, overall.firstOnly, overall.secondOnly, overall.pValue])
    ).toEqual([["timeline", "rag", 2, 0, 0.5]])
    // The Wilson interval of 1 of 3 has its centre at (1/3 + z²/6) / (1 + z²/3) = 0.426916 and a half-width of 0.365424; that of
    // 3 of 3 starts at 3 / (3 + z²). The times are 1000, 1200 and 2000 ms, and 2000, 3000 and 5000 ms: the rank 1.9 is 0.9 of the way up.
    expect(fs.readFileSync(csvFile, "utf8")).toBe(
      [
        "version,n,accuracy,accuracy_low,accuracy_high,median_ms,p95_ms,mean_cost_usd",
        "rag,3,0.333333,0.061492,0.79234,1200,1920,0.003",
        "timeline,3,1,0.438503,1,3000,4800,0.006",
        ""
      ].join("\n")
    )
  })

  test("takes the version rag-history, lists it after rag-recheck and sets it against rag, and timeline against it", async () => {
    const out = ownTempFolder()
    const withHistory = ANSWERS.filter(({ version }) => version === "rag").map((one) => ({ ...one, version: "rag-history" as const }))
    const answersFile = linesFile("answers.jsonl", [...withHistory, ...ANSWERS].map(line))
    const { host, stdout } = fakeHost()

    expect(await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], host)).toBe(0)

    expect(stdout().split("\n").slice(3, 6)).toEqual([
      "  rag               0.333 (3)     0.000 (1)        - (0)                 0.000 (1)     - (0)         1.000 (1)",
      "  rag-history       0.333 (3)     0.000 (1)        - (0)                 0.000 (1)     - (0)         1.000 (1)",
      "  timeline          1.000 (3)     1.000 (1)        - (0)                 1.000 (1)     - (0)         1.000 (1)"
    ])
    const result = JSON.parse(fs.readFileSync(path.join(out, "compare-answers.json"), "utf8")) as CompareResult
    expect(result.pairs.map(({ first, second, overall }) => [first, second, overall.firstOnly, overall.secondOnly])).toEqual([
      ["rag-history", "rag", 0, 0],
      ["timeline", "rag", 2, 0],
      ["timeline", "rag-history", 2, 0]
    ])
    const rows = fs.readFileSync(path.join(out, "compare-answers.csv"), "utf8").split("\n")
    expect(rows.slice(1, 4).map((row) => row.split(",")[0])).toEqual(["rag", "rag-history", "timeline"])
  })

  test("takes every version an answers file can hold, and gives the longest name room before its cells", async () => {
    const out = ownTempFolder()
    const later = ANSWERS.filter(({ version }) => version === "timeline").map((one) => ({
      ...one,
      version: "timeline-built-small" as const
    }))
    const answersFile = linesFile("answers.jsonl", [...ANSWERS, ...later].map(line))
    const { host, stdout } = fakeHost()

    expect(await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], host)).toBe(0)

    expect(stdout().split("\n").slice(2, 6)).toEqual([
      "                        overall       changed-tracker  changed-conversation  history       unchanged     unanswerable",
      "  rag                   0.333 (3)     0.000 (1)        - (0)                 0.000 (1)     - (0)         1.000 (1)",
      "  timeline              1.000 (3)     1.000 (1)        - (0)                 1.000 (1)     - (0)         1.000 (1)",
      "  timeline-built-small  1.000 (3)     1.000 (1)        - (0)                 1.000 (1)     - (0)         1.000 (1)"
    ])
  })

  test("calls an answer that gives a value from before the last one outdated", async () => {
    const out = ownTempFolder()
    const [owner, ...others] = QUESTIONS
    const dir = workspaceDir("tiny", [{ ...owner, earlier: ["Sam Whitlock"] }, ...others])
    const oldest = answer("rag", "owner", { workspace: "tiny", answer: "Sam Whitlock owns it." })

    await run(["score", linesFile("answers.jsonl", [line(oldest)]), "--workspace", dir, "--out", out], fakeHost().host)

    const result = JSON.parse(fs.readFileSync(path.join(out, "compare-answers.json"), "utf8")) as CompareResult
    expect(result.versions.map(({ version, overall }) => [version, overall.verdicts.outdated, overall.changed.outdated])).toEqual([
      ["rag", 1, { count: 1, n: 1, share: 1 }]
    ])
  })

  // Rag's answer on the owner gives the old value and cites its message alone. Timeline's gives the new value and cites nothing.
  test("writes each answer's verdict as a line, in the order of the answers file, with whether it cites outdated sources", async () => {
    const out = ownTempFolder()
    const answersFile = linesFile("answers.jsonl", ANSWERS.map(line))

    await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], fakeHost().host)

    const written = (questionId: string, version: string, group: string, verdict: string, citesOutdated: boolean | null): string =>
      `${JSON.stringify({ workspace: "tiny", questionId, version, group, verdict, citesOutdated })}\n`
    expect(fs.readFileSync(path.join(out, "compare-answers.verdicts.jsonl"), "utf8")).toBe(
      [
        written("owner", "rag", "changed-tracker", "outdated", true),
        written("earlier-owner", "rag", "history", "not_recorded", null),
        written("budget", "rag", "unanswerable", "correct", null),
        written("owner", "timeline", "changed-tracker", "correct", false),
        written("earlier-owner", "timeline", "history", "correct", null),
        written("budget", "timeline", "unanswerable", "correct", null)
      ].join("")
    )
    expect(fs.readFileSync(path.join(out, "compare-answers.verdicts.jsonl"), "utf8").split("\n")[0]).toBe(
      '{"workspace":"tiny","questionId":"owner","version":"rag","group":"changed-tracker","verdict":"outdated","citesOutdated":true}'
    )
  })

  test("writes as its lines the verdicts the result counts, by version, and as many that cite outdated sources", async () => {
    const out = ownTempFolder()
    const failed = answer("rag-history", "owner", { workspace: "tiny", error: "bad_reply" })
    const madeUp = answer("rag-history", "budget", { workspace: "tiny", answer: "About 40,000 dollars." })
    const wrong = answer("rag-history", "earlier-owner", { workspace: "tiny", answer: "Sam Whitlock" })
    const answersFile = linesFile("answers.jsonl", [...ANSWERS, failed, madeUp, wrong].map(line))

    await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], fakeHost().host)

    const result = JSON.parse(fs.readFileSync(path.join(out, "compare-answers.json"), "utf8")) as CompareResult
    const lines = fs
      .readFileSync(path.join(out, "compare-answers.verdicts.jsonl"), "utf8")
      .split("\n")
      .filter((written) => written !== "")
      .map((written) => JSON.parse(written) as { version: string; verdict: string; citesOutdated: boolean | null })
    expect(lines).toHaveLength(9)
    expect(result.versions.map(({ version }) => version)).toEqual(["rag", "rag-history", "timeline"])
    for (const { version, overall } of result.versions) {
      const own = lines.filter((written) => written.version === version)
      const counted = Object.fromEntries(
        Object.keys(overall.verdicts).map((verdict) => [verdict, own.filter((one) => one.verdict === verdict).length])
      )
      expect(counted, version).toEqual(overall.verdicts)
      expect(own.filter((one) => one.citesOutdated === true).length, version).toBe(overall.changed.citesOutdated.count)
      expect(own.filter((one) => one.citesOutdated !== null).length, version).toBe(overall.changed.citesOutdated.n)
    }
    expect(result.versions.map(({ overall }) => overall.verdicts.failed + overall.verdicts.made_up + overall.verdicts.wrong)).toEqual([
      0, 3, 0
    ])
  })

  test("writes into the folder a test names when no --out does", async () => {
    const resultDir = ownTempFolder()
    const answersFile = linesFile("pilot.jsonl", ANSWERS.map(line))

    await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS)], fakeHost().host, SMALL_WORKSPACE_DIR, { resultDir })

    expect(fs.readdirSync(resultDir).sort()).toEqual(["compare-pilot.csv", "compare-pilot.json", "compare-pilot.verdicts.jsonl"])
  })

  test("reads the grades that stand beside the answers file, and says how the graders agree", async () => {
    const out = ownTempFolder()
    const answersFile = linesFile("answers.jsonl", ANSWERS.map(line))
    const graded = { workspace: "tiny", questionId: "owner", version: "rag", verdict: "incorrect" }
    fs.writeFileSync(gradesFileOf(answersFile), `${JSON.stringify({ ...graded, grader: "made-up-grader" })}\n`)
    fs.writeFileSync(handFileOf(answersFile), `${JSON.stringify(graded)}\n`)

    await run(["score", answersFile, "--workspace", workspaceDir("tiny", QUESTIONS), "--out", out], fakeHost().host)

    const { agreement } = JSON.parse(fs.readFileSync(path.join(out, "compare-answers.json"), "utf8")) as CompareResult
    expect(agreement?.graders).toEqual(["made-up-grader"])
    expect(agreement?.graderVsHand).toMatchObject({ n: 1, agree: 1, cells: { bothIncorrect: 1 } })
    expect(agreement?.graderVsRule.n).toBe(1)
    expect(agreement?.ruleVsHand.n).toBe(1)
  })

  test("takes the answers of several workspaces, each from its own folder", async () => {
    const out = ownTempFolder()
    const elsewhere = ANSWERS.map((one) => ({ ...one, workspace: "other" }))
    const answersFile = linesFile("answers.jsonl", [...ANSWERS, ...elsewhere].map(line))
    const dirs = ["--workspace", workspaceDir("tiny", QUESTIONS), "--workspace", workspaceDir("other", QUESTIONS)]

    expect(await run(["score", answersFile, ...dirs, "--out", out], fakeHost().host)).toBe(0)

    const result = JSON.parse(fs.readFileSync(path.join(out, "compare-answers.json"), "utf8")) as CompareResult
    expect(result).toMatchObject({ answers: 12, workspaces: ["other", "tiny"] })
  })

  test("fails for an answer of a workspace that no folder was named for", async () => {
    const answersFile = linesFile("answers.jsonl", ANSWERS.map(line))
    const scoring = run(
      ["score", answersFile, "--workspace", workspaceDir("another", QUESTIONS), "--out", ownTempFolder()],
      fakeHost().host
    )

    await expect(scoring).rejects.toThrow("no workspace that was named holds the question owner of the workspace tiny")
  })

  test.each([
    [["score"]],
    [["score", "answers.jsonl"]],
    [["score", "--workspace", "dir"]],
    [["score", "a.jsonl", "b.jsonl", "--workspace", "dir"]]
  ])("%j is not understood: the usage is printed and nothing is scored", async (argv) => {
    const { host, stdout, stderr } = fakeHost()

    expect(await run(argv, host)).toBe(2)

    expect(stdout()).toBe("")
    expect(stderr()).toContain("usage: pnpm eval <command>")
  })
})

describe("the arguments of a scoring command", () => {
  test("are an answers file, a workspace folder or more, and the options the command takes besides", () => {
    expect(parseScoringArgs(["a.jsonl", "--workspace", "one", "--workspace", "two", "--out", "dir"], ["out"])).toEqual({
      answersFile: "a.jsonl",
      workspaceDirs: ["one", "two"],
      values: { out: "dir" }
    })
    expect(parseScoringArgs(["--workspace", "one", "a.jsonl"])).toEqual({ answersFile: "a.jsonl", workspaceDirs: ["one"], values: {} })
  })

  test("are not understood with an option the command does not take", () => {
    expect(parseScoringArgs(["a.jsonl", "--workspace", "one", "--out", "dir"])).toBeUndefined()
    expect(parseScoringArgs(["a.jsonl", "--workspace", "one", "--n"], ["n"])).toBeUndefined()
  })
})

describe("the questions of a workspace", () => {
  test("are read with the workspace's name and their group, a history question among them", () => {
    const questions = readQuestions(workspaceDir("tiny", QUESTIONS))

    expect(questions.map(({ workspace, id, kind, group }) => [workspace, id, kind, group])).toEqual([
      ["tiny", "owner", "changed", "changed-tracker"],
      ["tiny", "earlier-owner", "history", "history"],
      ["tiny", "budget", "unanswerable", "unanswerable"]
    ])
  })

  test("are read with every value a changed answer replaced before the last, and with none where the file names none", () => {
    const [owner] = QUESTIONS
    const dir = workspaceDir("tiny", [
      { ...owner, earlier: ["Sam Whitlock", "Ines Calder"] },
      { ...owner, id: "owner-once" }
    ])

    expect(readQuestions(dir).map(({ id, previous, earlier }) => [id, previous, earlier])).toEqual([
      ["owner", "Maya Okafor", ["Sam Whitlock", "Ines Calder"]],
      ["owner-once", "Maya Okafor", []]
    ])
  })

  test("that say nothing of where their truth is kept rest on the tracker when their evidence names an issue or a pull request", () => {
    const changed = { kind: "changed", question: "?", answer: "new", previous: "old", previousEvidence: [], terms: [] }
    const dir = workspaceDir("tiny", [
      { ...changed, id: "issue", evidence: [object("slack/m1"), object("linear/issue:ENG-1")] },
      { ...changed, id: "pull-request", evidence: [object("github/pull_request:tallybrook/ledger#2")] },
      { ...changed, id: "chat", evidence: [object("slack/m1"), object("gdrive/document:design")] },
      { ...changed, id: "said", basis: "conversation", evidence: [object("linear/issue:ENG-1")] },
      { ...changed, id: "unsaid", basis: null, evidence: [object("github/comment:review")] }
    ])

    expect(readQuestions(dir).map(({ id, group }) => [id, group])).toEqual([
      ["issue", "changed-tracker"],
      ["pull-request", "changed-tracker"],
      ["chat", "changed-conversation"],
      ["said", "changed-conversation"],
      ["unsaid", "changed-conversation"]
    ])
  })

  test("of the small workspace, which names no basis yet, fall into four of the groups", () => {
    const questions = readQuestions(SMALL_WORKSPACE_DIR)
    const idsIn = (wanted: string): string[] => questions.filter(({ group }) => group === wanted).map(({ id }) => id)

    expect(idsIn("changed-tracker")).toEqual(["owner", "due-date", "status"])
    expect(idsIn("changed-conversation")).toEqual(["webhook-retries", "dual-write-period"])
    expect(idsIn("unchanged")).toHaveLength(5)
    expect(idsIn("unanswerable")).toHaveLength(2)
    expect(idsIn("history")).toEqual([])
  })

  test("are refused with a kind the scoring does not know", () => {
    const dir = workspaceDir("tiny", [{ ...QUESTIONS[0], kind: "rumoured" }])

    expect(() => readQuestions(dir)).toThrow()
  })
})

describe("an answers file", () => {
  test("is read a line an answer, a later line taking the place of an earlier one for the same question and version", () => {
    const [first] = ANSWERS
    const again = { ...first, answer: "Theo Brandt" }
    const file = linesFile(
      "answers.jsonl",
      [...ANSWERS, again].map((one) => line(one as Answer))
    )

    const answers = readAnswers(file)

    expect(answers).toHaveLength(6)
    expect(answers.find(({ version, questionId }) => version === "rag" && questionId === "owner")?.answer).toBe("Theo Brandt")
  })

  test("is refused at the line that is no answer, which the error names", () => {
    const file = linesFile("answers.jsonl", [line(ANSWERS[0] as Answer), { ...ANSWERS[1], version: "rag-with-luck" }])

    expect(() => readAnswers(file)).toThrow(`line 2 of ${file} is not what the file is to hold`)
  })
})
