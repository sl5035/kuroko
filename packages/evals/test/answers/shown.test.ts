import { describe, expect, test } from "vitest"
import { EVIDENCE_BUDGET } from "../../src/answers/budget"
import type { Evidence, Excerpt, Searched } from "../../src/answers/evidence"
import { PROMPTED_VERSION_NAMES, VERSION_NAMES, VERSIONS } from "../../src/answers/line"
import { showLineDays, showWide, wideHits } from "../../src/answers/lineDays"
import { showPack, type EvidencePack } from "../../src/answers/pack"
import { showEvidence } from "../../src/answers/prompt"
import { budgetedFor, homeOf, homesOf, PACKS, shownFor, type Gathered, type PackSetting, type WorkspaceView } from "../../src/answers/shown"
import { showSameLayout } from "../../src/answers/statements"
import { EXCERPTS, ITEMS } from "./support"

const [CHANNEL, ISSUE] = EXCERPTS as [Excerpt, Excerpt]
const QUESTION = "Who owns the launch checklist?"
const ALL_OK = { exact: "ok", keyword: "ok", vector: "ok" } as const
// The chunk a decision's record is cited as, which no search brought.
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
  return {
    excerpts,
    found: { hits: excerpts.map(({ chunkId }) => ({ chunkId, legs: ["keyword"] })), legs: ALL_OK },
    retrievalMs,
    searches: 1
  }
}

function evidence(excerpts: Excerpt[], retrievalMs: number, factsMs: number): Evidence {
  return { ...searched(excerpts, retrievalMs), items: ITEMS, factsMs }
}

/** A pack of the hits that brings the record of a decision, cited as a chunk that is opened beside them. */
function pack(hits: readonly Excerpt[], record: string): EvidencePack {
  const packedHits = hits.map(({ chunkId, title }, index) => ({
    n: index + 1,
    kind: "hit" as const,
    chunkId,
    label: `title: ${title}`,
    marks: "",
    text: "",
    cut: false
  }))
  const label = "record of a decision · visibility: public"
  const topic = {
    n: hits.length + 1,
    kind: "topic_record" as const,
    chunkId: DECISION_CHUNK.chunkId,
    label,
    marks: "",
    text: record,
    cut: false
  }
  return { excerpts: [...packedHits, topic], evidence: "", dropped: [] }
}

const BUILT: PackSetting = { home: "off", spokenInRecords: false, replacedDecisionMarks: false }
const FULL: PackSetting = { home: "on", spokenInRecords: true, replacedDecisionMarks: true }
const ON = evidence(EXCERPTS, 40, 7)
const OFF = evidence([ISSUE, CHANNEL], 55, 0)
const FIRST = searched([...EXCERPTS, DECISION_CHUNK], 90)
const LATER = searched([DECISION_CHUNK], 30)
const BUILT_PACK = pack(OFF.excerpts, "decision (slack), written 2026-10-28, the latest read: Decision: cap webhook retries at 3")
const FULL_PACK = pack(ON.excerpts, "proposal (meeting), decided aloud in a meeting on 2026-11-02, not written down yet: let's make it 4")
// The widest search and the picked chunks: each brings an excerpt too long for the budget between two that fit it.
const TOO_LONG: Excerpt = { ...DECISION_CHUNK, chunkId: "chunk-long-0", text: "long ".repeat(EVIDENCE_BUDGET / 5) }
const DEEP = searched([CHANNEL, TOO_LONG, ISSUE], 70)
const PICKED = { excerpts: [DECISION_CHUNK, TOO_LONG, CHANNEL], retrievalMs: 4 }
const GATHERED: Gathered = {
  evidence: { on: ON, off: OFF },
  wide: { first: FIRST, later: LATER },
  deep: DEEP,
  picked: PICKED,
  packs: [
    { setting: BUILT, pack: BUILT_PACK, opened: [DECISION_CHUNK], ms: 12 },
    { setting: FULL, pack: FULL_PACK, opened: [DECISION_CHUNK], ms: 18 }
  ]
}

describe("the versions shown the product's pack", () => {
  test("are each given a pack, and no other version is", () => {
    for (const version of PROMPTED_VERSION_NAMES) {
      expect(PACKS[version] !== undefined, version).toBe(["pack", "wide-pack"].includes(VERSIONS[version].evidence))
    }
    expect(PACKS.agent ?? PACKS.product).toBeUndefined()
  })

  test("answer on the home and with the switches each is compared by, a small model's twin as its own", () => {
    expect(PACKS).toEqual({
      "timeline-built": { home: "off", spokenInRecords: false, replacedDecisionMarks: false },
      "timeline-full": { home: "on", spokenInRecords: true, replacedDecisionMarks: true },
      "full-no-spoken": { home: "on", spokenInRecords: false, replacedDecisionMarks: true },
      "full-no-marks": { home: "on", spokenInRecords: true, replacedDecisionMarks: false },
      "full-no-linking": { home: "off", spokenInRecords: true, replacedDecisionMarks: true },
      "timeline-built-small": { home: "off", spokenInRecords: false, replacedDecisionMarks: false },
      "timeline-full-small": { home: "on", spokenInRecords: true, replacedDecisionMarks: true },
      "wide-full": { home: "on", spokenInRecords: true, replacedDecisionMarks: true }
    })
  })

  test("every other version answers on the home that links by meaning, and the homes are named once each, that one first", () => {
    for (const version of VERSION_NAMES.filter((name) => PACKS[name] === undefined)) expect(homeOf(version)).toBe("on")
    expect(homesOf(["rag-history", "timeline"])).toEqual(["on"])
    expect(homesOf(["timeline-built", "full-no-linking"])).toEqual(["off"])
    expect(homesOf(["timeline-built", "rag-history", "timeline-full"])).toEqual(["on", "off"])
  })
})

describe("what a version is shown", () => {
  test("a version shown the hits is shown those on the home that links, and waits for the histories only when it is shown them", () => {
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

  test("a version shown a pack is shown its own home's hits and its own pack, and waits for the pack beside its search", () => {
    const built = shownFor("timeline-built", QUESTION, GATHERED, VIEW)
    const full = shownFor("timeline-full-small", QUESTION, GATHERED, VIEW)

    expect(built).toEqual({ ...showPack(OFF.excerpts, BUILT_PACK, [DECISION_CHUNK]), retrievalMs: 55, factsMs: 12 })
    expect(full).toEqual({ ...showPack(ON.excerpts, FULL_PACK, [DECISION_CHUNK]), retrievalMs: 40, factsMs: 18 })
    expect(built.block).toContain("Decision: cap webhook retries at 3")
    expect(full.block).toContain("let's make it 4")
  })

  test("wide-full is shown rag-wide's hits with the marks and records of the top hits' pack, and waits for all three", () => {
    const shown = shownFor("wide-full", QUESTION, GATHERED, VIEW)

    expect(shown).toEqual({
      ...showPack(wideHits(FIRST.excerpts, LATER.excerpts), FULL_PACK, [DECISION_CHUNK]),
      retrievalMs: 160,
      factsMs: 18
    })
    expect(shown.block).toContain("let's make it 4")
    expect(shown.block.match(/^\[E\d+\]/gm)).toHaveLength(FIRST.excerpts.length)
  })

  test("a version shown a pack that was not made for it is not answered on another", () => {
    expect(() => shownFor("full-no-marks", QUESTION, GATHERED, VIEW)).toThrow("no pack was made for full-no-marks")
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
