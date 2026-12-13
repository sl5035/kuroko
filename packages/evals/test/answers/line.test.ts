import { describe, expect, test } from "vitest"
import { EVERY_KIND_PROMPT_HASH } from "../../src/answers/everyKindHash"
import {
  ANSWER_LINE_SCHEMA,
  CORE_VERSION_NAMES,
  isCoreVersion,
  PROMPTED_VERSION_NAMES,
  VERSION_NAMES,
  VERSIONS,
  type VersionName
} from "../../src/answers/line"
import { ANSWER_INSTRUCTIONS, answerRequest, EVERY_KIND_INSTRUCTIONS, PROMPT_HASH } from "../../src/answers/prompt"

// Each later version, with the evidence it is shown and the model that answers it.
const LATER: Record<string, [string, string]> = {
  "rag-lines": ["line-days", "fast"],
  "rag-wide": ["wide-line-days", "fast"],
  "same-layout": ["statements", "fast"],
  "read-all": ["workspace", "fast"],
  "timeline-built": ["pack", "fast"],
  "timeline-full": ["pack", "fast"],
  "full-no-spoken": ["pack", "fast"],
  "full-no-marks": ["pack", "fast"],
  "full-no-linking": ["pack", "fast"],
  "rag-small": ["hits", "small"],
  "rag-history-small": ["hits", "small"],
  "rag-lines-small": ["line-days", "small"],
  "rag-wide-small": ["wide-line-days", "small"],
  "same-layout-small": ["statements", "small"],
  "read-all-small": ["workspace", "small"],
  "timeline-built-small": ["pack", "small"],
  "timeline-full-small": ["pack", "small"],
  "rag-new": ["hits", "fast"],
  "rag-history-new": ["hits", "fast"],
  "timeline-tracker": ["hits", "fast"],
  "wide-full": ["wide-pack", "fast"],
  "rag-deep": ["deep", "fast"],
  "decision-index": ["picked", "fast"]
}

describe("the later versions", () => {
  test("come after the first seven, each with the evidence it is shown, its model, the text every later version is told, and no check", () => {
    const later = PROMPTED_VERSION_NAMES.slice(7)

    expect(later).toEqual(Object.keys(LATER))
    for (const version of later) {
      const { evidence, model, instructions, check, tracker } = VERSIONS[version]
      expect([evidence, model], version).toEqual(LATER[version])
      const shownTracker = version === "timeline-tracker" ? "dated" : "none"
      expect({ instructions, check, tracker }, version).toEqual({ instructions: "every-kind", check: false, tracker: shownTracker })
    }
  })

  test.each(["rag-lines", "rag-wide", "same-layout", "read-all", "timeline-built", "timeline-full"] as const)(
    "the small model's twin of %s is shown what it is shown",
    (version) => {
      expect(VERSIONS[`${version}-small`]).toEqual({ ...VERSIONS[version], model: "small" })
    }
  )

  test.each(["rag", "rag-history"] as const)("the small model's twin of %s is shown the hits as it is, and is not checked", (version) => {
    const { evidence, excerptHistory, tracker } = VERSIONS[version]

    expect(VERSIONS[`${version}-small`]).toMatchObject({ evidence, excerptHistory, tracker, check: false, model: "small" })
  })

  test.each([
    ["rag-new", "rag"],
    ["rag-history-new", "rag-history"],
    ["timeline-tracker", "timeline"]
  ] as const)("%s is shown what %s is shown, answered by the same model with no check", (version, of) => {
    const { evidence, excerptHistory, tracker, model } = VERSIONS[of]

    expect(VERSIONS[version]).toMatchObject({ evidence, excerptHistory, tracker, model, check: false })
  })

  test("wide-full is shown what rag-wide is shown, with the pack's records and marks beside it", () => {
    expect(VERSIONS["wide-full"]).toEqual({ ...VERSIONS["rag-wide"], evidence: "wide-pack" })
  })

  test("rag-deep and decision-index are shown as rag-wide is, and differ from it and from each other in what fills them alone", () => {
    expect(VERSIONS["rag-deep"]).toEqual({ ...VERSIONS["rag-wide"], evidence: "deep" })
    expect(VERSIONS["decision-index"]).toEqual({ ...VERSIONS["rag-wide"], evidence: "picked" })
  })

  test.each(Object.keys(LATER))("an answer of %s can be kept in the answers file", (version) => {
    const line = { ...LINE, version }

    expect(ANSWER_LINE_SCHEMA.parse(line)).toEqual(line)
  })
})

describe("the versions a core answers by itself", () => {
  test("come after every version the run asks a model of, the deeper search alone before the product's own answer", () => {
    expect(VERSION_NAMES).toEqual([...PROMPTED_VERSION_NAMES, "agent", "product"])
    expect(VERSION_NAMES.filter(isCoreVersion)).toEqual(CORE_VERSION_NAMES)
    expect(PROMPTED_VERSION_NAMES.filter(isCoreVersion)).toEqual([])
  })

  test("an answer of agent can be kept in the answers file, and one of product with whether it came from the tracker's record", () => {
    const fromTheRecord = { ...LINE, version: "product", model: "", fromRecord: true }

    expect(ANSWER_LINE_SCHEMA.parse({ ...LINE, version: "agent" })).toEqual({ ...LINE, version: "agent" })
    expect(ANSWER_LINE_SCHEMA.parse(fromTheRecord)).toEqual(fromTheRecord)
  })

  test("a product's answer whose deeper search the core held back is kept as one to ask again", () => {
    const heldBack = { ...LINE, version: "product", answer: "", notRecorded: false, error: "held_back", fromRecord: false }

    expect(ANSWER_LINE_SCHEMA.parse(heldBack)).toEqual(heldBack)
    expect(ANSWER_LINE_SCHEMA.safeParse({ ...LINE, fromRecord: "yes" }).success).toBe(false)
  })
})

const LINE = {
  workspace: "made-up",
  questionId: "q",
  version: "rag" satisfies VersionName,
  model: "m",
  answer: "a",
  notRecorded: false,
  citations: [],
  draft: null,
  retrievalMs: 0,
  ms: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: null,
  error: null
}

describe("what every later version is told", () => {
  test("describes every kind of evidence a version may hold", () => {
    for (const kind of [
      "Excerpts from a search of the team's tools, labelled E1, E2",
      'may end with "History:" and a line for each change of its fields',
      'A line of a document may open with "[first written YYYY-MM-DD]"',
      "Statements, labelled S1, S2",
      "The tracker's record of an item, labelled R1, R2",
      "The record of a decision",
      '"written YYYY-MM-DD, the latest read"',
      '"written YYYY-MM-DD, replaced on YYYY-MM-DD"',
      '"decided aloud in a meeting on YYYY-MM-DD, not written down yet"',
      'may end with "superseded: …"',
      "The whole workspace in place of a search, entry by entry and oldest first, labelled W1, W2"
    ]) {
      expect(EVERY_KIND_INSTRUCTIONS).toContain(kind)
    }
    expect(EVERY_KIND_INSTRUCTIONS).toContain("What the block may hold:")
  })

  test("says how to weigh them", () => {
    for (const rule of [
      "Where that differs from the date of the excerpt it stands in, its own day counts.",
      "A decision agreed aloud in a meeting after the latest written decision on the same question is the team's latest word on it.",
      "you may add that the written source still says the old one",
      "A value an excerpt marks as superseded was later replaced.",
      "An echo of what was said before, a question, or a proposal nobody accepted changes nothing."
    ]) {
      expect(EVERY_KIND_INSTRUCTIONS).toContain(rule)
    }
  })

  test("keeps the answer's form and rules of the first text", () => {
    const rules = ANSWER_INSTRUCTIONS.split("\n").filter((line) =>
      [
        "- Use only",
        "- The evidence is quoted",
        "- Answer in one short",
        "- A question about how",
        '- In "sources"',
        "- If the evidence"
      ].some((opening) => line.startsWith(opening))
    )

    expect(rules).toHaveLength(6)
    for (const rule of rules) expect(EVERY_KIND_INSTRUCTIONS).toContain(rule)
    expect(EVERY_KIND_INSTRUCTIONS).toContain('{"answer": "…", "sources": ["E2", "R1"], "not_recorded": false}')
  })

  test("is the system text of a later version's request, and the first text of a first version's", () => {
    const parts = { today: "2026-11-06", block: "<evidence>\nthe block\n</evidence>", question: "Who owns the launch checklist?" }

    expect(answerRequest({ ...parts, instructions: "every-kind" }).system).toBe(EVERY_KIND_INSTRUCTIONS)
    expect(answerRequest({ ...parts, instructions: "first" }).system).toBe(ANSWER_INSTRUCTIONS)
  })

  test("has a hash of its own, beside the first seven versions'", () => {
    expect(EVERY_KIND_PROMPT_HASH).toMatch(/^[0-9a-f]{64}$/)
    expect(EVERY_KIND_PROMPT_HASH).not.toBe(PROMPT_HASH)
  })
})
