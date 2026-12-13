import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { Analysis } from "../../src/analysis/analyze"
import { run } from "../../src/cli"
import { GENERATED_SETS } from "../../src/generate/command"
import { generateWorld } from "../../src/generate/world"
import { gradesFileOf, handFileOf, readDrawn, readHandGrades, type Answer } from "../../src/scoring/files"
import { workspaceFiles } from "../../src/workspaces/emit"
import { answer } from "../scoring/support"
import { fakeHost, ownTempFolder } from "../support"

// The answers of the run shown in the course's presentation, kept with their grades, grades by hand and evidence.
const PRESENTATION_RUN = path.resolve(import.meta.dirname, "../../../../course/results/answers-presentation/test-1.jsonl")

/** The test set's workspaces, generated from their seeds into a folder of the test's own, as the presentation's run was asked. */
function testWorkspaces(): string[] {
  const folder = ownTempFolder()
  return GENERATED_SETS.test.map((seed) => {
    const world = generateWorld(seed)
    const dir = path.join(folder, world.name)
    fs.mkdirSync(dir)
    for (const [name, text] of Object.entries(workspaceFiles(world))) fs.writeFileSync(path.join(dir, name), text)
    return dir
  })
}

function workspaceArgs(dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) => ["--workspace", dir])
}

function readAnalysis(outDir: string, name: string): Analysis {
  return JSON.parse(fs.readFileSync(path.join(outDir, `analysis-${name}.json`), "utf8")) as Analysis
}

describe("pnpm eval analyze on the presentation's run", () => {
  test("finds the accuracy of each version by the rule and by the AI grader, and the timeline 5 against 1 of rag-history", async () => {
    const outDir = ownTempFolder()
    const { host, stdout } = fakeHost()

    const argv = ["analyze", PRESENTATION_RUN, ...workspaceArgs(testWorkspaces()), "--out", outDir, "--compare", "timeline,rag-history"]
    expect(await run(argv, host)).toBe(0)

    const analysis = readAnalysis(outDir, "test-1")
    const totals = (by: "grader" | "rule"): string[] =>
      analysis.accuracy.map(({ version, ...row }) => `${version} ${row[by].overall.correct}/${row[by].overall.n}`)
    const expected = [
      "rag 202",
      "rag-recheck 193",
      "rag-history 227",
      "timeline 231",
      "timeline-nocheck 232",
      "timeline-nodates 196",
      "timeline-small 231"
    ]
    expect(totals("rule")).toEqual(expected.map((total) => `${total}/235`))
    expect(totals("grader")).toEqual(expected.map((total) => `${total}/235`))
    expect(analysis.comparisons).toEqual([
      expect.objectContaining({
        name: "timeline,rag-history",
        n: 235,
        firstOnly: 5,
        secondOnly: 1,
        pValue: 0.21875,
        holmP: null,
        deciding: false
      })
    ])
    expect(analysis.draw.strata.map(({ stratum, answers, drawn }) => [stratum, answers, drawn])).toEqual([
      ["incorrect", 133, 80],
      ["disputed", 322, 60],
      ["settled", 1190, 60]
    ])
    expect(analysis.agreement.overall.raw).toMatchObject({
      n: 100,
      cells: { bothCorrect: 94, firstOnly: 0, secondOnly: 0, bothIncorrect: 6 }
    })
    expect(stdout()).toContain("  timeline          0.983 (231 of 235)    0.983 (231 of 235)\n")
    expect(stdout()).toContain(
      "  timeline vs rag-history on all questions: 5 against 1 of 235, difference 0.017, McNemar p 0.2188, exploratory\n"
    )
  })
})

describe("pnpm eval analyze", () => {
  /** A workspace of the test's own with two questions, answered by two versions, with the AI grader's verdicts beside them. */
  function files(): { answersFile: string; workspaceDir: string } {
    const folder = ownTempFolder()
    const questions = ["owner", "reviewer"].map((id) => ({
      id,
      kind: "unchanged",
      question: `Who is the ${id}?`,
      answer: "Theo Brandt",
      previous: null,
      evidence: [{ source: "linear", objectId: "issue:ENG-1" }],
      previousEvidence: []
    }))
    fs.writeFileSync(path.join(folder, "workspace.json"), JSON.stringify({ name: "tiny" }))
    fs.writeFileSync(path.join(folder, "questions.json"), JSON.stringify(questions))
    const answers: Answer[] = [
      answer("rag", "owner", { workspace: "tiny", answer: "Maya Okafor" }),
      answer("rag", "reviewer", { workspace: "tiny", answer: "Theo Brandt" }),
      answer("timeline", "owner", { workspace: "tiny", answer: "Theo Brandt" }),
      answer("timeline", "reviewer", { workspace: "tiny", answer: "Theo Brandt" })
    ]
    const answersFile = path.join(folder, "answers.jsonl")
    fs.writeFileSync(answersFile, answers.map((one) => `${JSON.stringify(one)}\n`).join(""))
    const grades = answers.map(({ workspace, questionId, version, answer: said }) => {
      return { workspace, questionId, version, grader: "made-up-grader", verdict: said === "Theo Brandt" ? "correct" : "incorrect" }
    })
    fs.writeFileSync(gradesFileOf(answersFile), grades.map((grade) => `${JSON.stringify(grade)}\n`).join(""))
    return { answersFile, workspaceDir: folder }
  }

  test("writes the analysis, its summary, its CSVs, its chart, the disagreements and the draw into the folder", async () => {
    const { answersFile, workspaceDir } = files()
    const outDir = ownTempFolder()
    const { host, stdout } = fakeHost()

    expect(await run(["analyze", answersFile, "--workspace", workspaceDir, "--out", outDir, "--deciding", "timeline,rag"], host)).toBe(0)

    const written = ["json", "md", "chart.tex", "chart.csv", "accuracy.csv", "versions.csv", "comparisons.csv", "slices.csv"]
    const names = [...written, "disagreements.jsonl", "hand-draw.jsonl"].map((ending) => `analysis-answers.${ending}`)
    expect(fs.readdirSync(outDir).sort()).toEqual(names.sort())
    expect(stdout()).toContain(`wrote ${path.join(outDir, "analysis-answers.hand-draw.jsonl")}\n`)
    // 1 of 2 runs from 0.0945 to 0.9055 by Wilson's interval, and 2 of 2 from 0.3424 to 1.
    expect(fs.readFileSync(path.join(outDir, "analysis-answers.chart.csv"), "utf8")).toMatch(
      /^version,median_ms,accuracy,accuracy_low,accuracy_high,n\nrag,0,0\.5,0\.0945\d+,0\.9054\d+,2\ntimeline,0,1,0\.3423\d+,1,2\n$/
    )
    const chart = fs.readFileSync(path.join(outDir, "analysis-answers.chart.tex"), "utf8")
    expect(chart).toContain("\\addplot+[only marks, mark=*] coordinates {\n      (0, 0.5) [rag]\n      (0, 1) [timeline]\n    };")
    expect(readAnalysis(outDir, "answers").comparisons[0]).toMatchObject({ name: "timeline,rag", deciding: true, holmP: 1 })
    expect(fs.readFileSync(path.join(outDir, "analysis-answers.md"), "utf8")).toContain("| timeline vs rag | all questions | 2 | 1 | 0 |")
  })

  test("sets every other version against the one --primary-versus names, on the primary questions", async () => {
    const { answersFile, workspaceDir } = files()
    const outDir = ownTempFolder()

    await run(["analyze", answersFile, "--workspace", workspaceDir, "--out", outDir, "--primary-versus", "timeline"], fakeHost().host)

    expect(readAnalysis(outDir, "answers").comparisons.map(({ name, scope }) => [name, scope])).toEqual([
      ["rag,timeline@primary", "primary"]
    ])
  })

  test("writes a draw that hand-grade shows in its order, and refuses --n beside it", async () => {
    const { answersFile, workspaceDir } = files()
    const outDir = ownTempFolder()
    await run(["analyze", answersFile, "--workspace", workspaceDir, "--out", outDir, "--draw", "3"], fakeHost().host)
    const drawFile = path.join(outDir, "analysis-answers.hand-draw.jsonl")
    async function* keys(): AsyncGenerator<Buffer> {
      for (const key of ["y", "n", "y"]) yield Buffer.from(key)
    }
    const { host, stdout } = fakeHost()

    expect(await run(["hand-grade", answersFile, "--workspace", workspaceDir, "--drawn", drawFile], { ...host, stdin: keys() })).toBe(0)

    const drawn = readDrawn(drawFile)
    expect(drawn).toHaveLength(3)
    expect(readHandGrades(handFileOf(answersFile))).toEqual(
      drawn.map(({ workspace, questionId, version }, index) => ({
        workspace,
        questionId,
        version,
        verdict: index === 1 ? "incorrect" : "correct"
      }))
    )
    expect(stdout()).toContain("3 of 3\n")
    // The cards name neither a version nor a stratum; "incorrect" is a key's own name on every card.
    expect(stdout()).not.toMatch(/timeline|rag|stratum|disputed|settled/)
    const usage = fakeHost()
    expect(
      await run(["hand-grade", answersFile, "--workspace", workspaceDir, "--drawn", drawFile, "--n", "2"], { ...usage.host, stdin: keys() })
    ).toBe(2)
    expect(usage.stderr()).toContain("usage: pnpm eval <command>")
  })

  test("fails while an answer has no grade of the AI grader", async () => {
    const { answersFile, workspaceDir } = files()
    fs.rmSync(gradesFileOf(answersFile))

    await expect(run(["analyze", answersFile, "--workspace", workspaceDir, "--out", ownTempFolder()], fakeHost().host)).rejects.toThrow(
      "4 answers of answers.jsonl that did not fail have no grade of the AI grader: run pnpm eval grade first"
    )
  })

  test.each([
    [["--compare", "timeline"]],
    [["--compare", "timeline,rag@nothing"]],
    [["--deciding", "timeline,unknown"]],
    [["--primary-versus", "unknown"]],
    [["--draw", "0"]],
    [["--draw", "many"]],
    [["--unknown", "x"]]
  ])("does not understand %j", async (given) => {
    const { answersFile, workspaceDir } = files()
    const { host, stderr } = fakeHost()

    expect(await run(["analyze", answersFile, "--workspace", workspaceDir, ...given], host)).toBe(2)

    expect(stderr()).toContain("usage: pnpm eval <command>")
  })

  test("does not understand a run with no workspace or no answers file", async () => {
    const { answersFile, workspaceDir } = files()

    expect(await run(["analyze", answersFile], fakeHost().host)).toBe(2)
    expect(await run(["analyze", "--workspace", workspaceDir], fakeHost().host)).toBe(2)
  })
})
