import { describe, expect, test } from "vitest"
import { DEEP_HITS, EVIDENCE_BUDGET, MOST_PICKED, withinBudget } from "../../src/answers/budget"
import type { Excerpt } from "../../src/answers/evidence"
import type { LineDays } from "../../src/answers/lineDays"
import { excerptHead } from "../../src/answers/prompt"

const NO_DAYS: LineDays = new Map()
const BLANK_LINE = 2

function excerpt(chunkId: string, text: string, objectIds: string[] = [`message:${chunkId}`]): Excerpt {
  return { chunkId, source: "slack", title: "#billing", ts: "2026-10-28T09:00:00.000Z", text, objectIds }
}

/** What an excerpt takes of a budget when it is the first one taken: its head, a line break, its text and the blank line after it. */
function costOf(one: Excerpt, text = one.text): number {
  return excerptHead(one, "E1").length + 1 + text.length + BLANK_LINE
}

describe("the excerpts that fit a budget of characters", () => {
  test("the budget is 12,000 characters, the widest search brings 50 hits, and 100 picked chunks are opened at most", () => {
    expect([EVIDENCE_BUDGET, DEEP_HITS, MOST_PICKED]).toEqual([12_000, 50, 100])
  })

  test("an excerpt is taken at a budget of its head, its text and the blank line after it, and not at one character less", () => {
    const one = excerpt("a", "Ada Quill (2026-10-28 09:00): Decision: cap webhook retries at 3")

    expect(withinBudget([one], NO_DAYS, costOf(one))).toEqual([one])
    expect(withinBudget([one], NO_DAYS, costOf(one) - 1)).toEqual([])
  })

  test("are taken in their order, and one too long for what is left is passed over for the next that fits", () => {
    const first = excerpt("a", "short")
    const long = excerpt("b", "long ".repeat(200))
    const last = excerpt("c", "short too")

    expect(withinBudget([first, long, last], NO_DAYS, costOf(first) + costOf(last))).toEqual([first, last])
    expect(withinBudget([first, long, last], NO_DAYS, costOf(first) + costOf(long) + costOf(last))).toEqual([first, long, last])
  })

  test("a document's lines count with the days they are shown with", () => {
    const line = "The cap on retries is 3."
    const document = excerpt("d", line, ["document:design-notes"])
    const days: LineDays = new Map([[JSON.stringify(["slack", "document:design-notes"]), new Map([[line, "2026-10-20"]])]])
    const dated = costOf(document, `[first written 2026-10-20] ${line}`)

    expect(withinBudget([document], days, dated)).toEqual([document])
    expect(withinBudget([document], days, dated - 1)).toEqual([])
    expect(withinBudget([document], NO_DAYS, costOf(document))).toEqual([document])
  })

  test("the tenth excerpt taken counts the longer label it is shown under", () => {
    const nine = Array.from({ length: 9 }, (_, index) => excerpt(`n${index}`, "text"))
    const tenth = excerpt("t", "text")
    const first = nine.reduce((sum, one) => sum + costOf(one), 0)

    expect(withinBudget([...nine, tenth], NO_DAYS, first + costOf(tenth) + 1)).toHaveLength(10)
    expect(withinBudget([...nine, tenth], NO_DAYS, first + costOf(tenth))).toHaveLength(9)
  })
})
