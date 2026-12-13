import { describe, expect, test } from "vitest"
import { excerptBlock, shortestBlock, wrapExcerpts } from "../../src/answer/evidence"
import { EVIDENCE_BUDGET, fillEvidence, MOST_OPENED } from "../../src/answer/fill"
import { FakeClock } from "../../src/testing/index"
import { append, at, deriveQueued, document, openBench, type Bench } from "../ingest/support"
import { chunkTitled, NOW } from "./support"

// Every document here is written at the start, so its date and the day of each of its lines are that day.
const DAY = at(0).slice(0, 10)
const BETWEEN = "\n\n".length

/** A made-up note's title: as long for every number below 100, so each label line is as long as the next. */
function titleOf(index: number): string {
  return `Note ${String(index).padStart(2, "0")}`
}

/** The one line of the note whose piece of the block, as the `n`th excerpt and with the blank line after it, takes `chars`. */
function lineTaking(n: number, index: number, chars: number): string {
  const around = pieceOf(n, index, "").length + BETWEEN
  return "w".repeat(chars - around)
}

/** What the block shows of a note of one line as the `n`th excerpt: its label line, then the line opened with its day. */
function pieceOf(n: number, index: number, line: string): string {
  return `[E${n}] source: gdrive · title: ${titleOf(index)} · date: ${DAY} · visibility: public\n[first written ${DAY}] ${line}`
}

/** A bench holding a note of one line for each of the lines, numbered from 1, all cut into chunks. */
async function notesBench(lines: readonly string[]): Promise<Bench> {
  const bench = openBench(new FakeClock(NOW))
  append(
    bench,
    lines.map((text, index) => document(`doc-${index + 1}`, { title: titleOf(index + 1), text }))
  )
  await deriveQueued(bench)
  return bench
}

function hitsOf(bench: Bench, count: number): { chunkId: string }[] {
  return Array.from({ length: count }, (_, index) => ({ chunkId: chunkTitled(bench.db, titleOf(index + 1)) }))
}

describe("the excerpts a search's hits fill the budget with", () => {
  test("are 12,000 characters at most, and the hundred hits opened at most", () => {
    expect([EVIDENCE_BUDGET, MOST_OPENED]).toEqual([12_000, 100])
  })

  test("take every hit while their pieces, each with the blank line after it, fill the budget to the character", async () => {
    const lines = Array.from({ length: 8 }, (_, index) => lineTaking(index + 1, index + 1, 1_500))
    const bench = await notesBench(lines)

    const fill = fillEvidence(bench.db, hitsOf(bench, 8))

    expect(fill.pack.excerpts.map(excerptBlock)).toEqual(lines.map((line, index) => pieceOf(index + 1, index + 1, line)))
    expect(fill.pack.text).toBe(wrapExcerpts(fill.pack.excerpts))
    expect({ opened: fill.opened, stale: fill.stale, used: fill.used }).toEqual({ opened: 8, stale: 0, used: 12_000 })
  })

  test("pass over the hit one character too long for what is left, whole, and take a later one that fits", async () => {
    const lines = [
      ...Array.from({ length: 7 }, (_, index) => lineTaking(index + 1, index + 1, 1_500)),
      lineTaking(8, 8, 1_501),
      lineTaking(8, 9, 1_500)
    ]
    const bench = await notesBench(lines)

    const fill = fillEvidence(bench.db, hitsOf(bench, 9))

    expect(fill.pack.excerpts.map(({ chunk }) => chunk.title)).toEqual([1, 2, 3, 4, 5, 6, 7, 9].map(titleOf))
    expect(fill.pack.excerpts.map(({ cut }) => cut)).toEqual(Array.from({ length: 8 }, () => false))
    expect({ opened: fill.opened, stale: fill.stale, used: fill.used }).toEqual({ opened: 9, stale: 0, used: 12_000 })
  })

  test("stop reading hits once what is left is less than the shortest piece the next excerpt can take: 67 characters for E9", async () => {
    // Seven notes of 1,500 characters, an eighth that leaves so many, and four more of 1,500 that are too long for what is left.
    const fillLeaving = async (left: number) => {
      const lines = [
        ...Array.from({ length: 7 }, (_, index) => lineTaking(index + 1, index + 1, 1_500)),
        lineTaking(8, 8, 1_500 - left),
        ...Array.from({ length: 4 }, (_, index) => lineTaking(9, index + 9, 1_500))
      ]
      const bench = await notesBench(lines)
      return fillEvidence(bench.db, hitsOf(bench, 12))
    }

    const room = await fillLeaving(67)
    const none = await fillLeaving(66)

    expect(shortestBlock(9) + BETWEEN).toBe(67)
    expect([room.opened, room.pack.excerpts.length, room.used]).toEqual([12, 8, 12_000 - 67])
    expect([none.opened, none.pack.excerpts.length, none.used]).toEqual([8, 8, 12_000 - 66])
  })

  test("open the hundredth hit, and not the hundred and first", async () => {
    const bench = await notesBench(["The cap on webhook retries is 3.", "Dual-write runs for two weeks before the cutover."])
    const gone = Array.from({ length: 99 }, (_, index) => ({ chunkId: `chunk-gone-${index}` }))
    const [first, second] = hitsOf(bench, 2)
    if (first === undefined || second === undefined) throw new Error("the bench holds two notes")

    const fill = fillEvidence(bench.db, [...gone, first, second])

    expect(fill.pack.excerpts.map(({ n, chunk }) => [n, chunk.title])).toEqual([[1, titleOf(1)]])
    expect({ opened: fill.opened, stale: fill.stale }).toEqual({ opened: 100, stale: 99 })
  })

  test("drop a hit cut from a version that is no longer the document's latest, count it, and number the next one first", async () => {
    const bench = await notesBench(["The cap on webhook retries is 3.", "Dual-write runs for two weeks before the cutover."])
    const hits = hitsOf(bench, 2)
    append(bench, [document("doc-1", { title: titleOf(1), text: "The cap on webhook retries is 5." }, { occurredAt: at(30) })])

    const fill = fillEvidence(bench.db, hits)

    expect(fill.pack.excerpts.map(excerptBlock)).toEqual([pieceOf(1, 2, "Dual-write runs for two weeks before the cutover.")])
    expect({ opened: fill.opened, stale: fill.stale }).toEqual({ opened: 2, stale: 1 })
    expect(fill.used).toBe(pieceOf(1, 2, "Dual-write runs for two weeks before the cutover.").length + BETWEEN)
  })

  test("are none for no hit, and hold no character of the budget", () => {
    const bench = openBench(new FakeClock(NOW))

    expect(fillEvidence(bench.db, [])).toEqual({ pack: { excerpts: [], text: wrapExcerpts([]) }, opened: 0, stale: 0, used: 0 })
  })
})
