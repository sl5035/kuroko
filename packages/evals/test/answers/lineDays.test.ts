import { describe, expect, test } from "vitest"
import type { Excerpt } from "../../src/answers/evidence"
import { firstWrittenDays, newestDate, showLineDays, showWide, WIDE_HITS } from "../../src/answers/lineDays"
import { VERSIONS } from "../../src/answers/line"
import { showEvidence } from "../../src/answers/prompt"
import { documentVersion } from "./events"
import { EXCERPTS } from "./support"

// Four saves of one document: the cap is kept, the share changed, the vendor removed and then written again.
const SAVES = [
  documentVersion(
    "2026-08-11T10:57:00.000Z",
    "## Invitations\n\nA trial account may invite up to 20 colleagues.\n\n## Share\n\nDuring the experiment 33% of new signups see the new flow.\n\nThe tour is built with Guidewick."
  ),
  documentVersion(
    "2026-08-20T15:30:30.000Z",
    "## Invitations\n\nA trial account may invite up to 20 colleagues.\n\n## Share\n\nDuring the experiment 50% of new signups see the new flow."
  ),
  documentVersion(
    "2026-10-05T15:30:30.000Z",
    "## Invitations\n\nA trial account  may invite up to 20 colleagues. \n\n## Share\n\nDuring the experiment 50% of new signups see the new flow.\n\nThe tour is built with Guidewick."
  )
]
// The section of the last save that a search found, dated as the core dates it: by the document's last save.
const SECTION: Excerpt = {
  chunkId: "chunk-notes-1",
  source: "gdrive",
  title: "Design notes › Share",
  ts: "2026-10-05T15:30:30.000Z",
  text: "## Share\n\nDuring the experiment 50% of new signups see the new flow.\n\nThe tour is built with Guidewick.\nStatus: Started\n",
  objectIds: ["document:design-notes"]
}
const INVITATIONS: Excerpt = {
  ...SECTION,
  chunkId: "chunk-notes-0",
  title: "Design notes › Invitations",
  text: "## Invitations\n\nA trial account  may invite up to 20 colleagues. \n"
}

function textOf(block: string, label: string): string[] {
  const lines = block.split("\n")
  const from = lines.findIndex((line) => line.startsWith(`[${label}] `)) + 1
  const to = lines.findIndex((line, index) => index >= from && (line.startsWith("[E") || line === "</evidence>"))
  return lines.slice(from, to).filter((line) => line !== "")
}

describe("the day each line of a document was first written", () => {
  const days = firstWrittenDays(SAVES)

  test("a line kept through every save is dated by the first, whatever its blanks, and a line the saves never held is not dated", () => {
    expect(textOf(showLineDays([INVITATIONS], days).block, "E1")).toEqual([
      "[first written 2026-08-11] ## Invitations",
      "[first written 2026-08-11] A trial account  may invite up to 20 colleagues."
    ])
    expect(textOf(showLineDays([SECTION], days).block, "E1")).toEqual([
      "[first written 2026-08-11] ## Share",
      "[first written 2026-08-20] During the experiment 50% of new signups see the new flow.",
      "[first written 2026-08-11] The tour is built with Guidewick.",
      "Status: Started"
    ])
  })

  test("the excerpt keeps its own date, the document's last save, on its line", () => {
    expect(showLineDays([SECTION], days).block).toContain("[E1] source: gdrive | title: Design notes › Share | date: 2026-10-05 15:30\n")
  })

  test("what is not a document's, a message or an item, is shown as rag-history shows it, and cited as it cites", () => {
    const shown = showLineDays(EXCERPTS, days)

    expect(shown).toEqual(showEvidence(EXCERPTS, [], VERSIONS["rag-history"]))
  })

  test("a document the workspace holds no version of is shown as it is", () => {
    const other: Excerpt = { ...SECTION, objectIds: ["document:other"] }

    expect(showLineDays([other], days).block).toBe(showEvidence([other], [], VERSIONS["rag-history"]).block)
  })

  test("a document's line is dated by the first version that holds it, in the order the versions happened", () => {
    expect(textOf(showLineDays([SECTION], firstWrittenDays(SAVES.toReversed())).block, "E1")).toContain(
      "[first written 2026-08-20] During the experiment 50% of new signups see the new flow."
    )
  })
})

describe("the wider search", () => {
  const days = firstWrittenDays(SAVES)

  test("takes twenty-four hits, then the later search's hits that are not among them, in their order", () => {
    const later = [{ ...SECTION }, { ...INVITATIONS, chunkId: "chunk-notes-2" }]

    const { block, cited } = showWide([SECTION, ...EXCERPTS], later, days)

    expect(WIDE_HITS).toBe(24)
    expect(block.split("\n").filter((line) => line.startsWith("[E"))).toHaveLength(4)
    expect(textOf(block, "E4")[1]).toBe("[first written 2026-08-11] A trial account  may invite up to 20 colleagues.")
    expect(cited.get("E4")).toEqual([{ source: "gdrive", objectId: "document:design-notes" }])
  })

  test("the later search asks for what is dated from the newest hit on", () => {
    expect(newestDate([SECTION, ...EXCERPTS])).toBe("2026-10-21T12:30:00.000Z")
    expect(newestDate([])).toBeUndefined()
  })
})
