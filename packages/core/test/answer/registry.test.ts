import { describe, expect, test } from "vitest"
import { failedCheck } from "../../src/answer/checks"
import {
  buildEvidencePack,
  excerptBlock,
  wrapExcerpts,
  type EvidencePack,
  type Excerpt,
  type PackedRecord
} from "../../src/answer/evidence"
import {
  createExcerptRegistry,
  MAX_RUN_CHARS,
  MAX_RUN_EXCERPTS,
  MAX_SEARCH_EXCERPT_CHARS,
  type ExcerptRegistry
} from "../../src/answer/registry"
import type { ChunkRow } from "../../src/store/chunks"
import { chunkOf, chunkRow, TRACKED_TITLE } from "./support"

// How the tools show a chunk: a search cuts it to its room, by the legs that found it, and a read shows it whole.
const BY_WORDS = { whole: false, foundBy: ["keyword"] } as const
const BY_MEANING = { whole: false, foundBy: ["vector"] } as const
const BY_BOTH = { whole: false, foundBy: ["vector", "keyword"] } as const
const READ = { whole: true, foundBy: "read" } as const

/** A made-up chunk, the only one of its unit, titled after its id. */
function madeUp(id: string, text = `Chunk ${id} says that the rollout starts on Monday.`): ChunkRow {
  return chunkRow({ id, unitKey: `thread:${id}`, title: `Notes ${id}`, text })
}

/** The label line such a chunk is shown under, whole. */
function labelOf(id: string): string {
  return `source: slack · title: Notes ${id} · date: 2026-10-10 · visibility: public`
}

/** Text of so many characters in lines of 99 dots, the last line what is left over: a text that can be cut at a line break. */
function dots(length: number): string {
  const lines = Math.ceil(length / 100) - 1
  return [...Array.from({ length: lines }, () => ".".repeat(99)), ".".repeat(length - 100 * lines)].join("\n")
}

/** Such a chunk whose block, shown whole under the number `n`, takes `length` characters: its label line and its text. */
function sized(id: string, n: number, length: number): ChunkRow {
  return madeUp(id, dots(length - `[E${n}] ${labelOf(id)}\n`.length))
}

/** The characters excerpts take together, each counted as its block. */
function blocksOf(excerpts: readonly Excerpt[]): number {
  return excerpts.reduce((sum, excerpt) => sum + excerptBlock(excerpt).length, 0)
}

/** The excerpt under a number the test has had the registry issue. */
function issued(registry: ExcerptRegistry, n: number): Excerpt {
  const excerpt = registry.excerpt(n)
  if (excerpt === undefined) throw new Error(`E${n} was never issued`)
  return excerpt
}

// The made-up ticket's own chunk, which its record is cited as.
const TICKET = chunkOf(["Rotate the signing keys before the audit.\nStatus: In Review · Assignee: Theo Brandt"], {
  id: "ticket",
  source: "linear",
  unitKey: "object:issue-142",
  unitKind: "issue",
  title: TRACKED_TITLE,
  ts: "2026-12-03T12:00:00.000Z"
})
const RECORD: PackedRecord = {
  chunk: TICKET,
  lines: [{ text: "owner: Theo Brandt, from 2026-12-01, holds today", at: "2026-12-01", ownTime: true }]
}
// Two messages that name the ticket by its key, and one that does not.
const NAMING = madeUp("naming", "Maya Okafor is rotating the signing keys, tracked in ENG-142.")
const ALSO_NAMING = madeUp("also-naming", "Theo Brandt took ENG-142 over on 2026-12-01.")
const OTHER = madeUp("other")

/** The first search's pack: E1 and E2 name the ticket, E3 does not, and E4 is the ticket's record. */
function firstPack(): EvidencePack {
  return buildEvidencePack([NAMING, ALSO_NAMING, OTHER], (key) => (key === "ENG-142" ? RECORD : undefined))
}

describe("the numbers of an answer's excerpts", () => {
  test("are the first search's for its excerpts, its record among them, and the next one for a chunk not yet shown", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())
    const seeded = registry.pack()
    const unissued = [0, 5].map((n) => registry.excerpt(n))

    const shown = registry.show(madeUp("fresh"), BY_WORDS)

    expect(first.excerpts.map(({ n, chunk, namedBy }) => [n, chunk.id, namedBy])).toEqual([
      [1, "naming", undefined],
      [2, "also-naming", undefined],
      [3, "other", undefined],
      [4, "ticket", [1, 2]]
    ])
    expect(seeded).toStrictEqual(first)
    expect(unissued).toEqual([undefined, undefined])
    expect(shown).toEqual({ status: "new", n: 5 })
    expect(issued(registry, 5)).toStrictEqual({
      n: 5,
      chunk: madeUp("fresh"),
      label: labelOf("fresh"),
      text: "Chunk fresh says that the rollout starts on Monday.",
      cut: false
    })
    expect([1, 2, 3, 4].map((n) => registry.excerpt(n))).toEqual(first.excerpts)
  })

  test("name a chunk shown before by the number it was first shown under, and leave its excerpt as it was", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    registry.show(madeUp("fresh"), BY_WORDS)
    const before = registry.pack().text

    const shown = [
      registry.show(ALSO_NAMING, BY_WORDS),
      registry.show(madeUp("fresh"), BY_MEANING),
      registry.show(madeUp("fresh"), READ),
      registry.show(NAMING, READ)
    ]

    expect(shown).toEqual([
      { status: "again", n: 2 },
      { status: "again", n: 5 },
      { status: "again", n: 5 },
      { status: "again", n: 1 }
    ])
    expect(registry.pack().text).toBe(before)
    expect(registry.size()).toBe(5)
  })

  test("never take a record for its item's chunk: a search that finds that chunk shows it under a number of its own", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())

    const shown = [registry.show(TICKET, BY_WORDS), registry.show(TICKET, READ)]

    expect(shown).toEqual([
      { status: "new", n: 5 },
      { status: "again", n: 5 }
    ])
    expect(registry.excerpt(4)).toStrictEqual(first.excerpts[3])
    expect(issued(registry, 5)).toStrictEqual({
      n: 5,
      chunk: TICKET,
      label: "source: linear · title: ENG-142 Rotate the signing keys · date: 2026-12-03 · visibility: public",
      text: TICKET.text,
      cut: false
    })
  })

  test("are counted by the size: one more for a chunk shown under a new number, none for one shown again, shown whole or not shown", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const cut = sized("cut", 5, 1_201)
    // One line of 1,499 characters: not even its first line fits a search's room.
    const oneLine = madeUp("one-line", "word ".repeat(300).trim())
    const sizes = [registry.size()]

    const shown = [cut, cut, cut, oneLine].map((chunk, index) => {
      const status = registry.show(chunk, index === 2 ? READ : BY_WORDS)
      sizes.push(registry.size())
      return status
    })

    expect(shown).toEqual([{ status: "new", n: 5 }, { status: "again", n: 5 }, { status: "whole", n: 5 }, { status: "full" }])
    expect(sizes).toEqual([4, 5, 5, 5, 5])
    expect(registry.full()).toBe(false)
  })
})

describe("the forty excerpts an answer may show its model", () => {
  test("are forty, the first search's among them: the fortieth is shown, and nothing is shown or issued after it", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const shown = Array.from({ length: 35 }, (_, index) => registry.show(madeUp(`c${index + 5}`), BY_WORDS))
    const fullAtThirtyNine = registry.full()

    const fortieth = registry.show(madeUp("c40"), BY_WORDS)

    expect(MAX_RUN_EXCERPTS).toBe(40)
    expect(shown.at(-1)).toEqual({ status: "new", n: 39 })
    expect(fullAtThirtyNine).toBe(false)
    expect(fortieth).toEqual({ status: "new", n: 40 })
    expect(registry.full()).toBe(true)
    expect(registry.show(madeUp("c41"), BY_WORDS)).toEqual({ status: "full" })
    expect(registry.show(madeUp("c41"), READ)).toEqual({ status: "full" })
    expect(registry.size()).toBe(40)
    expect(registry.excerpt(41)).toBeUndefined()
    // A chunk shown before needs no number, and is still named by its own.
    expect(registry.show(madeUp("c40"), BY_WORDS)).toEqual({ status: "again", n: 40 })
    // Far from the 48,000 characters: the count alone stops it.
    expect(blocksOf(registry.pack().excerpts)).toBeLessThan(MAX_RUN_CHARS / 4)
  })
})

describe("the 48,000 characters an answer's excerpts may take", () => {
  test("count the first search's excerpts, its record among them: with 46,800 taken, a block of 1,200 is whole and fills them", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())
    const read = sized("read", 5, 46_800 - blocksOf(first.excerpts))
    registry.show(read, READ)
    const fullBefore = registry.full()
    // A chunk shown again takes no room.
    const again = registry.show(read, BY_WORDS)

    const shown = registry.show(sized("last", 6, 1_200), BY_WORDS)

    expect(MAX_RUN_CHARS).toBe(48_000)
    expect(fullBefore).toBe(false)
    expect(again).toEqual({ status: "again", n: 5 })
    expect(shown).toEqual({ status: "new", n: 6 })
    expect(issued(registry, 6)).toMatchObject({ label: labelOf("last"), cut: false })
    expect(blocksOf(registry.pack().excerpts)).toBe(48_000)
    expect(registry.full()).toBe(true)
    expect(registry.show(madeUp("more"), READ)).toEqual({ status: "full" })
    expect(registry.size()).toBe(6)
  })

  test("cut at a line break the excerpt that would take one character more than is left: with 46,801 taken, that block is cut", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())
    registry.show(sized("read", 5, 46_801 - blocksOf(first.excerpts)), READ)
    const last = sized("last", 6, 1_200)

    const shown = registry.show(last, BY_WORDS)

    const excerpt = issued(registry, 6)
    expect(shown).toEqual({ status: "new", n: 6 })
    expect(excerpt).toMatchObject({ label: `${labelOf("last")} · cut short`, cut: true })
    expect(last.text.startsWith(`${excerpt.text}\n`)).toBe(true)
    expect(blocksOf(registry.pack().excerpts)).toBeLessThanOrEqual(48_000)
    expect(registry.full()).toBe(false)
  })
})

describe("an excerpt a search shows, and one a read shows", () => {
  test("is whole for a search up to a block of 1,200 characters, and cut short at a line break from 1,201, its label saying so", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const whole = sized("whole", 5, 1_200)
    const over = sized("over", 6, 1_201)

    const shown = [registry.show(whole, BY_WORDS), registry.show(over, BY_MEANING)]

    const cut = issued(registry, 6)
    const nextLine = over.text.slice(cut.text.length + 1).split("\n")[0] ?? ""
    expect(MAX_SEARCH_EXCERPT_CHARS).toBe(1_200)
    expect(shown).toEqual([
      { status: "new", n: 5 },
      { status: "new", n: 6 }
    ])
    expect(issued(registry, 5)).toStrictEqual({ n: 5, chunk: whole, label: labelOf("whole"), text: whole.text, cut: false })
    expect(excerptBlock(issued(registry, 5))).toHaveLength(1_200)
    expect(cut).toMatchObject({ n: 6, chunk: over, label: `${labelOf("over")} · cut short`, cut: true })
    // Whole lines from the chunk's start, and one line more would not have fit.
    expect(over.text.startsWith(`${cut.text}\n`)).toBe(true)
    expect(excerptBlock(cut).length).toBeLessThanOrEqual(1_200)
    expect(excerptBlock(cut).length + 1 + nextLine.length).toBeGreaterThan(1_200)
  })

  test("is whole for a read, however much more than 1,200 characters it takes", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const long = madeUp("long", dots(1_600))

    const shown = registry.show(long, READ)

    expect(long.text).toHaveLength(1_600)
    expect(shown).toEqual({ status: "new", n: 5 })
    expect(issued(registry, 5)).toStrictEqual({ n: 5, chunk: long, label: labelOf("long"), text: long.text, cut: false })
  })

  test("that a search cut short is shown whole once a read asks for it, under its number, and the room is charged the difference", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const over = sized("over", 5, 1_201)
    registry.show(over, BY_WORDS)

    const shown = registry.show(over, READ)

    expect(shown).toEqual({ status: "whole", n: 5 })
    expect(issued(registry, 5)).toStrictEqual({ n: 5, chunk: over, label: labelOf("over"), text: over.text, cut: false })
    expect(registry.pack().excerpts.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5])
    // What is left is exactly 48,000 less the blocks as they are now: a read of a block of that size is whole and fills the run.
    expect(registry.show(sized("rest", 6, MAX_RUN_CHARS - blocksOf(registry.pack().excerpts)), READ)).toEqual({ status: "new", n: 6 })
    expect(issued(registry, 6).cut).toBe(false)
    expect(registry.full()).toBe(true)
  })

  test("that a search cut short is shown a line longer by a read when the room left takes that line and no more", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const over = sized("over", 5, 1_500)
    registry.show(over, BY_WORDS)
    const before = issued(registry, 5)
    // A line of 99 dots and the line break before it.
    registry.show(sized("rest", 6, MAX_RUN_CHARS - blocksOf(registry.pack().excerpts) - 100), READ)

    const shown = registry.show(over, READ)

    expect(shown).toEqual({ status: "whole", n: 5 })
    expect(issued(registry, 5)).toMatchObject({
      label: `${labelOf("over")} · cut short`,
      text: `${before.text}\n${".".repeat(99)}`,
      cut: true
    })
    expect(blocksOf(registry.pack().excerpts)).toBe(48_000)
  })

  test("that a search cut short stays as it was when a read asks for it and no line more fits, and is named by its number", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const over = sized("over", 5, 1_500)
    registry.show(over, BY_WORDS)
    registry.show(sized("rest", 6, MAX_RUN_CHARS - blocksOf(registry.pack().excerpts) - 99), READ)
    const before = issued(registry, 5)
    const text = registry.pack().text

    const shown = registry.show(over, READ)

    expect(shown).toEqual({ status: "again", n: 5 })
    expect(issued(registry, 5)).toBe(before)
    expect(registry.pack().text).toBe(text)
  })

  test("that a search cut short keeps its own text when its chunk is cut again under the same id: a read shows more of that text", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const over = sized("over", 5, 1_201)
    registry.show(over, BY_WORDS)
    // The same place of the same unit, cut again from a later version: a chunk's id names its place, so it is the same id.
    const recut: ChunkRow = { ...over, text: `Edited since.\n${over.text}`, textHash: "another-text-hash" }

    const shown = [registry.show(recut, BY_WORDS), registry.show(recut, READ)]

    expect(shown).toEqual([
      { status: "again", n: 5 },
      { status: "whole", n: 5 }
    ])
    expect(issued(registry, 5)).toStrictEqual({ n: 5, chunk: over, label: labelOf("over"), text: over.text, cut: false })
  })
})

describe("the excerpts only search by meaning found", () => {
  test("hold a chunk the search found by meaning alone, until a search by another leg or a read finds it again", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    for (const [id, how] of [
      ["meant", BY_MEANING],
      ["both", BY_BOTH],
      ["read", READ],
      ["words", BY_WORDS],
      ["meant-then-words", BY_MEANING],
      ["meant-then-read", BY_MEANING]
    ] as const) {
      registry.show(madeUp(id), how)
    }
    const before = registry.byMeaningAlone()

    registry.show(madeUp("meant"), BY_MEANING)
    registry.show(madeUp("meant-then-words"), BY_WORDS)
    registry.show(madeUp("meant-then-read"), READ)
    // Once another leg found it, what search by meaning alone finds of it changes nothing.
    registry.show(madeUp("words"), BY_MEANING)

    expect(before).toEqual(new Set([5, 9, 10]))
    expect(registry.byMeaningAlone()).toEqual(new Set([5]))
  })

  test("start as the first search's, and hold a record only while every excerpt that names its item is among them", () => {
    const first = firstPack()
    const both = createExcerptRegistry(first, new Set([1, 2, 4]))
    const one = createExcerptRegistry(first, new Set([1]))
    const atFirst = [both.byMeaningAlone(), one.byMeaningAlone(), createExcerptRegistry(first, new Set()).byMeaningAlone()]

    both.show(NAMING, BY_WORDS)

    expect(atFirst).toEqual([new Set([1, 2, 4]), new Set([1]), new Set()])
    expect(both.byMeaningAlone()).toEqual(new Set([2]))
  })

  test("hold a chunk of a record's item that search by meaning alone found under its own number, and leave the record as it was", () => {
    const registry = createExcerptRegistry(firstPack(), new Set([3]))

    registry.show(TICKET, BY_MEANING)

    expect(registry.byMeaningAlone()).toEqual(new Set([3, 5]))
  })
})

describe("the pack of an answer's excerpts", () => {
  test("holds excerpt n at its index n - 1, as the checks read a pack, and is sent as every excerpt in one wrapper", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())
    for (const id of ["c5", "c6", "c7", "c8", "c9", "c10", "c11"]) registry.show(madeUp(id), BY_WORDS)
    registry.show(madeUp("c12", "Ingrid Solberg runs the cutover on 2026-12-18."), BY_MEANING)
    const named = (text: string): ReturnType<typeof failedCheck> =>
      failedCheck({ kind: "headline", text, excerpts: [12], screen: false }, registry.pack(), false)

    const pack = registry.pack()

    expect(pack.excerpts.map(({ n }, index) => [n, index])).toEqual(Array.from({ length: 12 }, (_, index) => [index + 1, index]))
    expect(pack.excerpts.slice(0, 4)).toStrictEqual(first.excerpts)
    expect(pack.text).toBe(wrapExcerpts(pack.excerpts))
    expect(pack.text.match(/^\[E\d+\] /gm)).toHaveLength(12)
    expect(named("Ingrid Solberg runs the cutover.")).toBeUndefined()
    expect(named("Maya Okafor runs the cutover.")).toBe("name")
  })
})
