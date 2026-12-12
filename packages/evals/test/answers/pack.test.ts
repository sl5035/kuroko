import { describe, expect, test } from "vitest"
import type { Excerpt } from "../../src/answers/evidence"
import { VERSIONS } from "../../src/answers/line"
import { showPack, type EvidencePack, type PackedExcerpt } from "../../src/answers/pack"
import { excerptText, showEvidence } from "../../src/answers/prompt"
import { EXCERPTS } from "./support"

const [CHANNEL, ISSUE] = EXCERPTS as [Excerpt, Excerpt]
const OWNER_LINES = ["owner: Sam Whitlock, from 2026-10-19, holds today", "status: Todo, from 2026-10-14, holds today"]
const CAP_LINES = [
  "decision (gdrive), written 2026-10-05, replaced on 2026-10-28: Webhook retries are capped at 5",
  "decision (slack), written 2026-10-28, the latest read: Decision: cap webhook retries at 3",
  "proposal (meeting), decided aloud in a meeting on 2026-11-02, not written down yet: let's make it 4"
]
// The chunk the decision's record is cited as: where the latest written decision stands, which the search did not bring.
const DECISION_CHUNK: Excerpt = {
  chunkId: "chunk-retries-0",
  source: "slack",
  title: "#billing: What should we cap webhook retries at?",
  ts: "2026-10-28T09:00:00.000Z",
  text: "Ada Quill (2026-10-28 09:00): Decision: cap webhook retries at 3",
  objectIds: ["message:C02/5.000000"]
}

function packed(given: Pick<PackedExcerpt, "n" | "kind" | "chunkId" | "label" | "text"> & Partial<PackedExcerpt>): PackedExcerpt {
  return { marks: "", cut: false, ...given }
}

// The pack lists the hits in its own order, and leaves the channel's text cut short: neither changes how a hit is shown.
const PACK: EvidencePack = {
  excerpts: [
    packed({
      n: 1,
      kind: "hit",
      chunkId: ISSUE.chunkId,
      label: "source: linear · title: OPS-7 Launch checklist",
      text: "Launch checklist"
    }),
    packed({
      n: 2,
      kind: "hit",
      chunkId: CHANNEL.chunkId,
      label: "source: slack · title: #launch, 2026-10-02 08:00 · date: 2026-10-02 · visibility: public",
      marks: " · superseded: owner of OPS-7 on 2026-10-19, decision on What is the webhook retry cap?, replaced on 2026-10-28",
      text: "Ada Quill (2026-10-02 08:00): Ravi owns the launch checklist.",
      cut: true
    }),
    packed({
      n: 3,
      kind: "item_record",
      chunkId: ISSUE.chunkId,
      label: "source: linear · record of the issue: OPS-7 Launch checklist · visibility: public",
      text: OWNER_LINES.join("\n")
    }),
    packed({
      n: 4,
      kind: "topic_record",
      chunkId: DECISION_CHUNK.chunkId,
      label: "record of a decision · visibility: public",
      text: CAP_LINES.join("\n")
    })
  ],
  evidence: "the block as the product's fast path sends it",
  dropped: [{ chunkId: "chunk-other-0", why: "no_room" }]
}

describe("the evidence of the timeline versions", () => {
  test("is each hit as rag-history shows it, its marks on its line, then each record labelled with what it is a record of", () => {
    const { block } = showPack(EXCERPTS, PACK, [DECISION_CHUNK])

    expect(block).toBe(
      [
        "<evidence>",
        "[E1] source: slack | title: #launch, 2026-10-02 08:00 | date: 2026-10-02 08:05 | superseded: owner of OPS-7 on 2026-10-19, decision on What is the webhook retry cap?, replaced on 2026-10-28",
        excerptText(CHANNEL, true),
        "",
        "[E2] source: linear | title: OPS-7 Launch checklist | date: 2026-10-21 12:30",
        excerptText(ISSUE, true),
        "",
        "[R1] the tracker's record of an item | source: linear | issue: OPS-7 Launch checklist",
        ...OWNER_LINES,
        "",
        "[R2] the record of a decision",
        ...CAP_LINES,
        "</evidence>"
      ].join("\n")
    )
  })

  test("a hit's label stands for its objects, and a record's for those of the chunk it is cited as", () => {
    const { cited } = showPack(EXCERPTS, PACK, [DECISION_CHUNK])

    expect([...cited.keys()]).toEqual(["E1", "E2", "R1", "R2"])
    expect(cited.get("R1")).toEqual([{ source: "linear", objectId: "issue:OPS-7" }])
    expect(cited.get("R2")).toEqual([{ source: "slack", objectId: "message:C02/5.000000" }])
  })

  test("a pack that adds nothing, as one with no record and no mark, leaves rag-history's evidence as it is", () => {
    const hitsAlone: EvidencePack = {
      ...PACK,
      excerpts: PACK.excerpts.filter(({ kind }) => kind === "hit").map((hit) => ({ ...hit, marks: "" }))
    }

    expect(showPack(EXCERPTS, hitsAlone, [])).toEqual(showEvidence(EXCERPTS, [], VERSIONS["rag-history"]))
  })

  test("a record whose chunk was not opened cannot be cited, and is refused", () => {
    expect(() => showPack(EXCERPTS, PACK, [])).toThrow(
      `the pack's record R2 is cited as the chunk ${DECISION_CHUNK.chunkId}, which was not opened`
    )
  })

  test("every timeline version and its ablations are shown the pack, and answered by one call each", () => {
    const shownThePack = Object.entries(VERSIONS).flatMap(([name, version]) => (version.evidence === "pack" ? [name] : []))

    expect(shownThePack).toEqual([
      "timeline-built",
      "timeline-full",
      "full-no-spoken",
      "full-no-marks",
      "full-no-linking",
      "timeline-built-small",
      "timeline-full-small"
    ])
  })
})
