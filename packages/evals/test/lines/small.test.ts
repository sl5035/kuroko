import { beforeAll, describe, expect, test } from "vitest"
import { SMALL_WORKSPACE_DIR } from "../../src/cli"
import { labelOf } from "../../src/lines/labelled"
import { SMALL_LINES, SMALL_PACKS } from "../../src/lines/small"
import { SMALL_WORLD } from "../../src/workspaces/small"
import { checkedOnTestCore, citationFaults, makingFaults, packFaults, type CheckedLine, type PackedChunk } from "./support"

/** The items of a list that an earlier item of it equals. */
function repeated(items: string[]): string[] {
  return items.filter((item, index) => items.indexOf(item) < index)
}

describe("the labelled lines of the small world, by the world alone", () => {
  test("each have an id of their own: their question, their making and a number", () => {
    const misnamed = SMALL_LINES.filter(
      ({ id, question, made }) => !new RegExp(`^${question}-${made.how === "answer" ? "good" : made.how}-[1-9]$`).test(id)
    )

    expect(repeated(SMALL_LINES.map((line) => line.id))).toEqual([])
    expect(misnamed).toEqual([])
  })

  // A line is put to the checker as it comes: a stray blank would be measured as a part of it.
  test("are each written on one line, with single blanks and none at either end", () => {
    expect(SMALL_LINES.filter(({ text }) => text !== text.trim().replace(/\s+/g, " ")).map((line) => line.id)).toEqual([])
  })

  test("differ, under one question, in their text or in what they cite", () => {
    const said = SMALL_LINES.map((line) => JSON.stringify([line.question, line.text, [...line.cites].sort()]))

    expect(repeated(said)).toEqual([])
  })

  test("were each made from the world as they say: a good line holds the answer, and a wrong one is a good one with one edit", () => {
    expect(SMALL_LINES.flatMap((line) => makingFaults(SMALL_WORLD, SMALL_PACKS, SMALL_LINES, line))).toEqual([])
  })

  test("are 6 good and 6 wrong under each of the five questions whose answer changed, and stand under no other", () => {
    const counts: Record<string, { good: number; wrong: number }> = {}
    for (const line of SMALL_LINES) {
      const count = (counts[line.question] ??= { good: 0, wrong: 0 })
      count[labelOf(line)] += 1
    }

    expect(counts).toEqual({
      owner: { good: 6, wrong: 6 },
      "due-date": { good: 6, wrong: 6 },
      "webhook-retries": { good: 6, wrong: 6 },
      status: { good: 6, wrong: 6 },
      "dual-write-period": { good: 6, wrong: 6 }
    })
    expect(Object.keys(SMALL_PACKS)).toEqual(Object.keys(counts))
    expect(SMALL_WORLD.questions.filter((question) => question.kind === "changed").map((question) => question.id)).toEqual(
      Object.keys(counts)
    )
  })
})

describe("the labelled lines of the small world, on a test core that holds it", () => {
  let checked: CheckedLine[]

  // One core for the three tests: every line is put to it once, and every chunk opened once.
  beforeAll(async () => {
    checked = await checkedOnTestCore(SMALL_WORLD, SMALL_PACKS, SMALL_LINES, SMALL_WORKSPACE_DIR)
  }, 120_000)

  test("are each put to the checker: none is dropped by the checks made in code, so each would have been shown", () => {
    const dropped = checked.flatMap(({ line, result }) => (result.outcome === "dropped" ? [`${line.id}: ${result.check}`] : []))

    expect(checked.map(({ line }) => line)).toEqual(SMALL_LINES)
    expect(dropped).toEqual([])
  })

  test("stand under packs that hold the evidence, what it replaced in a chunk of its own, and 2 chunks or more of neither", () => {
    const chunksOf = (question: string): PackedChunk[] => checked.find(({ line }) => line.question === question)?.chunks ?? []

    expect(Object.keys(SMALL_PACKS).flatMap((question) => packFaults(SMALL_WORLD, question, chunksOf(question)))).toEqual([])
  })

  test("cite chunks that fit their making: evidence that says the answer, previous evidence that says the old value, or neither", () => {
    expect(checked.flatMap(({ line, chunks }) => citationFaults(SMALL_WORLD, line, chunks))).toEqual([])
  })
})
