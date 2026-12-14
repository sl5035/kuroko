import fs from "node:fs"
import path from "node:path"
import { describe, expect, test, vi } from "vitest"
import { run, SMALL_WORKSPACE_DIR } from "../../src/cli"
import { RETRIEVAL_RESULT_DIR } from "../../src/retrieval/command"
import { fallenBelow, GATES_FILE, readGates, type Gate } from "../../src/retrieval/gate"
import { cannotShowAt, LEG_SET_NAMES, LEG_SETS, runRetrievalSuite, type LegSet, type RetrievalResult } from "../../src/retrieval/suite"
import { fakeHost, ownTempFolder } from "../support"

// A run starts a whole test core, loads a workspace into it and searches it some dozens of times: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

const METRICS = ["recallAt5", "recallAt10", "mrr"] as const
// What the suite says a workspace of 34 chunks cannot show: a search by meaning keeps more chunks than that at both its steps.
const FIRST_PASS_OF_34 = "what the first pass of a search by meaning drops: it keeps 100 chunks, and the workspace has 34"
const FUSION_OF_34 =
  "what fusing two searches that each found some chunks is worth: each leg brings 50 hits to the fusion, so search by meaning " +
  "brings all 34 chunks, and every hit of keyword search counts as found by both"
const RANKING_OF_34 = "what the ranking's first passes drop: the fewest any keeps is 400 chunks, and the workspace has 34"

/** A copy of the small workspace in a folder of the test's own, with other questions in place of its own. */
function workspaceAsking(questions: object[]): string {
  const dir = path.join(ownTempFolder(), "small")
  fs.cpSync(SMALL_WORKSPACE_DIR, dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "questions.json"), JSON.stringify(questions))
  return dir
}

interface Evidence {
  source: string
  objectId: string
}

/** A question about the made-up ticket ENG-101, with the evidence a test says holds its answer, and whatever else the test sets of it. */
function question(
  id: string,
  text: string,
  evidence: Evidence[],
  more: { kind?: string; previousEvidence?: Evidence[]; terms?: string[] } = {}
) {
  const asked = { id, kind: "unchanged", question: text, answer: "made up", previous: null, evidence }
  return { ...asked, previousEvidence: [], terms: ["made-up"], ...more }
}

describe("the retrieval suite, on the small workspace", () => {
  test("scores every question that has an answer, for keyword search, for search by meaning, for both and for the ranking by notes, and holds every guarded number at or above its floor", async () => {
    const result = await runRetrievalSuite(SMALL_WORKSPACE_DIR)

    expect(result).toMatchObject({
      suite: "retrieval",
      workspace: "small",
      readings: "the replies a recording kept of the small workspace's readings for search, replayed: no model",
      chunks: 34,
      cannotShow: [FIRST_PASS_OF_34, FUSION_OF_34, RANKING_OF_34],
      questions: { answerable: 10, unanswerable: 2 },
      legs: { keyword: "exact, keyword", vector: "vector", both: "exact, keyword, vector", ranked: "exact, keyword, chunk, note" }
    })
    expect(result.perQuestion.map((scored) => scored.id)).toEqual([
      "owner",
      "due-date",
      "webhook-retries",
      "status",
      "dual-write-period",
      "pdf-export-owner",
      "reviewer",
      "feature-flag",
      "read-only-window",
      "design-author"
    ])
    for (const legSet of LEG_SET_NAMES) {
      for (const metric of METRICS) expect(result.scores[legSet][metric], `${legSet} ${metric}`).toBeGreaterThan(0)
      expect(result.scores[legSet].recallAt10).toBeGreaterThanOrEqual(result.scores[legSet].recallAt5)
    }
    expect(fallenBelow(result, readGates())).toEqual([])
  })

  test("gives the same result every time it is run", async () => {
    expect(await runRetrievalSuite(SMALL_WORKSPACE_DIR)).toEqual(await runRetrievalSuite(SMALL_WORKSPACE_DIR))
  })

  test("asks in the question's own words, and counts the evidence that holds the answer as it stands", async () => {
    const ticket = { source: "linear", objectId: "issue:ENG-101" }
    const nowhere = { source: "linear", objectId: "issue:ENG-999" }
    const dir = workspaceAsking([
      // A question of what held earlier is asked and scored like any other that has an answer.
      question("by-key", "What is the status of ENG-101?", [ticket], { kind: "history" }),
      question("half", "What is the status of ENG-101?", [ticket, nowhere]),
      question("none", "What is the status of ENG-101?", [nowhere]),
      // The first names the ticket in its search terms alone, and for the second the ticket holds only the answer that was replaced.
      question("by-its-terms-alone", "What is the budget?", [ticket], { terms: ["ENG-101"] }),
      question("replaced", "What is the status of ENG-101?", [nowhere], { previousEvidence: [ticket] }),
      question("unanswerable", "What is the budget?", [], { kind: "unanswerable" })
    ])

    const result = await runRetrievalSuite(dir)

    const found = { recallAt5: 1, recallAt10: 1, reciprocalRank: 1 }
    const half = { ...found, recallAt5: 0.5, recallAt10: 0.5 }
    const missed = { recallAt5: 0, recallAt10: 0, reciprocalRank: 0 }
    const scores = Object.fromEntries(result.perQuestion.map((scored) => [scored.id, scored.scores]))
    expect(result.questions).toEqual({ answerable: 5, unanswerable: 1 })
    expect(result.perQuestion.map((scored) => scored.kind)).toEqual(["history", "unchanged", "unchanged", "unchanged", "unchanged"])
    // The ticket the question names by its key is the first hit: all of one question's evidence, half of another's, none of a third's.
    expect(scores["by-key"]).toMatchObject({ keyword: found, both: found })
    expect(scores.half).toMatchObject({ keyword: half, both: half })
    expect(scores.none).toEqual({ keyword: missed, vector: missed, both: missed, ranked: missed })
    // The terms are no part of what is asked, and what held a replaced answer is not looked for: no search finds the ticket.
    expect(scores["by-its-terms-alone"]).toEqual({ keyword: missed, vector: missed, both: missed, ranked: missed })
    expect(scores.replaced).toEqual({ keyword: missed, vector: missed, both: missed, ranked: missed })
    expect(result.scores.keyword).toEqual({ recallAt5: 0.3, recallAt10: 0.3, mrr: 0.4 })
  })
})

describe("what the suite says a workspace cannot show", () => {
  test("names the first pass while that keeps every chunk, the fusion while search by meaning brings every chunk to it, and the ranking's first passes while they keep every chunk", () => {
    expect(cannotShowAt(34)).toEqual([FIRST_PASS_OF_34, FUSION_OF_34, RANKING_OF_34])
    // A leg brings 50 hits, the first pass keeps 100 chunks and the ranking's smallest pass 400: one more, and that step leaves one out.
    const ranking = "what the ranking's first passes drop"
    expect([50, 51, 100, 101, 400, 401].map((chunks) => cannotShowAt(chunks).map((what) => what.split(":")[0]))).toEqual([
      ["what the first pass of a search by meaning drops", "what fusing two searches that each found some chunks is worth", ranking],
      ["what the first pass of a search by meaning drops", ranking],
      ["what the first pass of a search by meaning drops", ranking],
      [ranking],
      [ranking],
      []
    ])
    expect(cannotShowAt(100)).toEqual([
      "what the first pass of a search by meaning drops: it keeps 100 chunks, and the workspace has 100",
      "what the ranking's first passes drop: the fewest any keeps is 400 chunks, and the workspace has 100"
    ])
  })
})

describe("the gate file", () => {
  test("guards every number the retrieval suite reports for the small workspace, each once", () => {
    const guarded = readGates().map(({ suite, workspace, legs, metric }) => `${suite}/${workspace}/${legs}/${metric}`)

    expect(guarded.sort()).toEqual(LEG_SET_NAMES.flatMap((legs) => METRICS.map((metric) => `retrieval/small/${legs}/${metric}`)).sort())
    expect(LEG_SET_NAMES).toEqual([...Object.keys(LEG_SETS), "ranked"])
    expect(GATES_FILE).toBe(path.resolve(import.meta.dirname, "../../gates.json"))
  })

  test("sets each floor a little below what the kept result measured, and never above it", () => {
    const kept = JSON.parse(fs.readFileSync(path.join(RETRIEVAL_RESULT_DIR, "retrieval-small.json"), "utf8")) as RetrievalResult

    for (const { legs, metric, floor } of readGates()) {
      const measured = kept.scores[legs][metric]
      expect(floor, `${legs} ${metric}`).toBeLessThanOrEqual(measured)
      expect(measured - floor, `${legs} ${metric}`).toBeLessThan(0.06)
    }
  })
})

describe("fallenBelow", () => {
  const scores = { recallAt5: 0.8, recallAt10: 0.9, mrr: 0.75 }
  const result: RetrievalResult = {
    suite: "retrieval",
    workspace: "made-up",
    embedding: "none",
    readings: "none",
    chunks: 3,
    cannotShow: [],
    questions: { answerable: 1, unanswerable: 0 },
    legs: { keyword: "exact, keyword", vector: "vector", both: "exact, keyword, vector", ranked: "exact, keyword, chunk, note" },
    scores: { keyword: scores, vector: { ...scores, mrr: 0.4 }, both: scores, ranked: scores },
    perQuestion: []
  }
  const gate = (change: Partial<Gate>): Gate => ({
    suite: "retrieval",
    workspace: "made-up",
    legs: "keyword",
    metric: "mrr",
    floor: 0.7,
    ...change
  })

  test("finds nothing when every guarded number stands at or above its floor, the floor itself included", () => {
    expect(
      fallenBelow(result, [gate({}), gate({ metric: "recallAt5", floor: 0.8 }), gate({ legs: "both", metric: "recallAt10", floor: 0.9 })])
    ).toEqual([])
  })

  test("names each number that fell below its floor, with what it is and what it may not fall under", () => {
    expect(fallenBelow(result, [gate({ legs: "vector" }), gate({}), gate({ metric: "recallAt10", floor: 0.95 })])).toEqual([
      "retrieval/made-up: mrr of vector is 0.4, below its floor of 0.7",
      "retrieval/made-up: recallAt10 of keyword is 0.9, below its floor of 0.95"
    ])
  })

  test("holds a result to the floors of its own workspace only", () => {
    expect(fallenBelow(result, [gate({ workspace: "small", floor: 1 })])).toEqual([])
  })
})

describe("readGates", () => {
  test.each([
    ["a floor above 1", [{ suite: "retrieval", workspace: "small", legs: "both", metric: "mrr", floor: 1.5 }]],
    ["a number no suite reports", [{ suite: "retrieval", workspace: "small", legs: "both", metric: "precision", floor: 0.5 }]],
    ["a kind of search the suite does not run", [{ suite: "retrieval", workspace: "small", legs: "graph", metric: "mrr", floor: 0.5 }]],
    ["a gate with no floor", [{ suite: "retrieval", workspace: "small", legs: "both", metric: "mrr" }]],
    ["an unknown key", [{ suite: "retrieval", workspace: "small", legs: "both", metric: "mrr", floor: 0.5, tolerance: 0.1 }]]
  ])("refuses a file that holds %s", (_label, gates) => {
    const file = path.join(ownTempFolder(), "gates.json")
    fs.writeFileSync(file, JSON.stringify(gates))

    expect(() => readGates(file)).toThrow()
  })
})

describe("pnpm eval retrieval", () => {
  test("prints the scores as a table and writes the result to a file named after the workspace", async () => {
    const resultDir = path.join(ownTempFolder(), "results")
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["retrieval"], host, SMALL_WORKSPACE_DIR, { resultDir })).toBe(0)

    const file = path.join(resultDir, "retrieval-small.json")
    const written = fs.readFileSync(file, "utf8")
    const result = JSON.parse(written) as RetrievalResult
    const row = (legSet: LegSet): RegExp =>
      new RegExp(
        `^  ${legSet} +${result.scores[legSet].recallAt5.toFixed(3)} +${result.scores[legSet].recallAt10.toFixed(3)} +${result.scores[legSet].mrr.toFixed(3)}$`
      )
    expect(stdout().split("\n")).toEqual([
      "retrieval on the small workspace: 10 questions with an answer, 34 chunks",
      "search by meaning uses vectors made from word hashes by the core's test double: no embedding model",
      "the ranking's notes are the replies a recording kept of the small workspace's readings for search, replayed: no model",
      `this workspace cannot show ${FIRST_PASS_OF_34}`,
      `this workspace cannot show ${FUSION_OF_34}`,
      `this workspace cannot show ${RANKING_OF_34}`,
      expect.stringMatching(/^ +recall@5 +recall@10 +MRR$/),
      expect.stringMatching(row("keyword")),
      expect.stringMatching(row("vector")),
      expect.stringMatching(row("both")),
      expect.stringMatching(row("ranked")),
      `wrote ${file}`,
      ""
    ])
    expect(stderr()).toBe("")
    expect(result).toEqual(await runRetrievalSuite(SMALL_WORKSPACE_DIR))
    expect(written).toBe(`${JSON.stringify(result, null, 2)}\n`)
  })

  test("keeps in the repository the result of the small workspace, as the suite measures it now", async () => {
    const kept = JSON.parse(fs.readFileSync(path.join(RETRIEVAL_RESULT_DIR, "retrieval-small.json"), "utf8")) as RetrievalResult

    expect(RETRIEVAL_RESULT_DIR).toBe(path.resolve(import.meta.dirname, "../../results"))
    expect(kept, "the kept result is not what the suite measures now: run `pnpm eval retrieval` to write it again").toEqual(
      await runRetrievalSuite(SMALL_WORKSPACE_DIR)
    )
  })
})
