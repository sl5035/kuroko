import { describe, expect, test } from "vitest"
import { EVIDENCE_BUDGET } from "../../src/answers/budget"
import type { Evidence, Excerpt, Searched } from "../../src/answers/evidence"
import { VERSIONS } from "../../src/answers/line"
import { showLineDays, showWide } from "../../src/answers/lineDays"
import { showEvidence } from "../../src/answers/prompt"
import { budgetedFor, shownFor, type Gathered, type WorkspaceView } from "../../src/answers/shown"
import { showSameLayout } from "../../src/answers/statements"
import { EXCERPTS, ITEMS } from "./support"

const [CHANNEL, ISSUE] = EXCERPTS as [Excerpt, Excerpt]
const QUESTION = "Who owns the launch checklist?"
// A chunk the wider searches bring beside the top hits.
const DECISION_CHUNK: Excerpt = {
  chunkId: "chunk-retries-0",
  source: "slack",
  title: "#billing: What should we cap webhook retries at?",
  ts: "2026-10-28T09:00:00.000Z",
  text: "Ada Quill (2026-10-28 09:00): Decision: cap webhook retries at 3",
  objectIds: ["message:C02/5.000000"]
}
const EVERYTHING = { block: "<evidence>\n[W1] everything\n</evidence>", cited: new Map() }
// No line of a document has a day: what a version is shown of the hits is then their own text.
const VIEW: WorkspaceView = { days: () => new Map(), names: () => new Set(), everything: () => EVERYTHING }

function searched(excerpts: Excerpt[], retrievalMs: number): Searched {
  return { excerpts, retrievalMs, searches: 1 }
}

function evidence(excerpts: Excerpt[], retrievalMs: number, factsMs: number): Evidence {
  return { ...searched(excerpts, retrievalMs), items: ITEMS, factsMs }
}

const ON = evidence(EXCERPTS, 40, 7)
const FIRST = searched([...EXCERPTS, DECISION_CHUNK], 90)
const LATER = searched([DECISION_CHUNK], 30)
// The widest search and the picked chunks: each brings an excerpt too long for the budget between two that fit it.
const TOO_LONG: Excerpt = { ...DECISION_CHUNK, chunkId: "chunk-long-0", text: "long ".repeat(EVIDENCE_BUDGET / 5) }
const DEEP = searched([CHANNEL, TOO_LONG, ISSUE], 70)
const PICKED = { excerpts: [DECISION_CHUNK, TOO_LONG, CHANNEL], retrievalMs: 4 }
const GATHERED: Gathered = {
  evidence: ON,
  wide: { first: FIRST, later: LATER },
  deep: DEEP,
  picked: PICKED
}

describe("what a version is shown", () => {
  test("a version shown the hits is shown the top hits, and waits for the histories only when it is shown them", () => {
    const timeline = shownFor("timeline", QUESTION, GATHERED, VIEW)
    const rag = shownFor("rag-small", QUESTION, GATHERED, VIEW)

    expect(timeline).toEqual({ ...showEvidence(ON.excerpts, ITEMS, VERSIONS.timeline), retrievalMs: 40, factsMs: 7 })
    expect(rag).toEqual({ ...showEvidence(ON.excerpts, ITEMS, VERSIONS["rag-small"]), retrievalMs: 40, factsMs: 0 })
  })

  test("rag-lines is shown the hits with their lines' days, in the time of their search", () => {
    expect(shownFor("rag-lines", QUESTION, GATHERED, VIEW)).toEqual({
      ...showLineDays(ON.excerpts, new Map()),
      retrievalMs: 40,
      factsMs: 0
    })
  })

  test("rag-wide is shown the wider search and what is dated from its newest hit on, in the time of both searches", () => {
    expect(shownFor("rag-wide", QUESTION, GATHERED, VIEW)).toEqual({
      ...showWide(FIRST.excerpts, LATER.excerpts, new Map()),
      retrievalMs: 120,
      factsMs: 0
    })
  })

  test("same-layout is shown the hits and the statements of the wider search, in the time of both searches", () => {
    const given = { question: QUESTION, excerpts: ON.excerpts, hits: FIRST.excerpts, days: new Map(), names: new Set<string>() }

    expect(shownFor("same-layout", QUESTION, GATHERED, VIEW)).toEqual({ ...showSameLayout(given), retrievalMs: 130, factsMs: 0 })
  })

  test("read-all is shown everything the workspace holds, and searched for nothing", () => {
    expect(shownFor("read-all", QUESTION, GATHERED, VIEW)).toEqual({ ...EVERYTHING, retrievalMs: 0, factsMs: 0 })
  })

  test("rag-deep is shown the hits of the widest search that fit the budget, in the time of that search", () => {
    const shown = shownFor("rag-deep", QUESTION, GATHERED, VIEW)

    expect(shown).toEqual({ ...showLineDays([CHANNEL, ISSUE], VIEW.days()), retrievalMs: 70, factsMs: 0 })
    expect(budgetedFor("deep", GATHERED, VIEW.days())).toEqual([CHANNEL, ISSUE])
  })

  test("decision-index is shown the picked chunks that fit the budget, in their order and in the time of their opening", () => {
    const shown = shownFor("decision-index", QUESTION, GATHERED, VIEW)

    expect(shown).toEqual({ ...showLineDays([DECISION_CHUNK, CHANNEL], VIEW.days()), retrievalMs: 4, factsMs: 0 })
    expect(budgetedFor("picked", GATHERED, VIEW.days())).toEqual([DECISION_CHUNK, CHANNEL])
  })

  test.each([
    ["rag-deep", "deep"],
    ["decision-index", "picked"]
  ] as const)("%s is not answered where nothing was gathered for it", (version, evidence) => {
    const without = { ...GATHERED, deep: undefined, picked: undefined }

    expect(() => shownFor(version, QUESTION, without, VIEW)).toThrow(`nothing was gathered for a version shown ${evidence} evidence`)
  })
})
