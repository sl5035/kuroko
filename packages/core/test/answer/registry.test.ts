import { describe, expect, test } from "vitest"
import { failedCheck } from "../../src/answer/checks"
import {
  buildEvidencePack,
  excerptBlock,
  wrapExcerpts,
  type DatedLine,
  type EvidencePack,
  type Excerpt,
  type PackedRecord,
  type SupersededOf,
  type SupersededValue,
  type TopicRecord
} from "../../src/answer/evidence"
import {
  createExcerptRegistry,
  MAX_RUN_CHARS,
  MAX_RUN_EXCERPTS,
  MAX_SEARCH_EXCERPT_CHARS,
  type ExcerptRegistry,
  type RecordView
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
      failedCheck({ kind: "headline", text, excerpts: [12], screen: false, general: false, meeting: false }, registry.pack(), false)

    const pack = registry.pack()

    expect(pack.excerpts.map(({ n }, index) => [n, index])).toEqual(Array.from({ length: 12 }, (_, index) => [index + 1, index]))
    expect(pack.excerpts.slice(0, 4)).toStrictEqual(first.excerpts)
    expect(pack.text).toBe(wrapExcerpts(pack.excerpts))
    expect(pack.text.match(/^\[E\d+\] /gm)).toHaveLength(12)
    expect(named("Ingrid Solberg runs the cutover.")).toBeUndefined()
    expect(named("Maya Okafor runs the cutover.")).toBe("name")
  })

  test("keeps a topic's record of the first search as it was, the objects its lines rest on and its visibility among it, after a tool shows more", () => {
    const decision: TopicRecord = {
      chunk: NAMING,
      lines: [
        { text: "decision (slack), written 2026-12-01, the latest read: Theo Brandt takes ENG-142", at: "2026-12-01", ownTime: true }
      ],
      topicId: "topic-made-up",
      objects: [
        { accountId: NAMING.accountId, source: "gdrive", objectId: "doc-rotation" },
        { accountId: NAMING.accountId, source: "slack", objectId: "naming" }
      ],
      visibility: "private"
    }
    const first = buildEvidencePack([NAMING, OTHER], undefined, (chunk) => (chunk.id === NAMING.id ? [decision] : []))
    const registry = createExcerptRegistry(first, new Set())

    registry.show(madeUp("fresh"), BY_WORDS)

    expect(registry.pack().excerpts.slice(0, 3)).toStrictEqual(first.excerpts)
    expect(registry.excerpt(3)).toMatchObject({ chunk: NAMING, objects: decision.objects, visibility: "private", namedBy: [1] })
  })
})

describe("a tracker's record a tool shows", () => {
  // The ticket's lines as its record says them: Maya Okafor's ownership until the hand-over, and its state until its review.
  const MAYA_LINE: DatedLine = { text: "owner: Maya Okafor, from when it was made until 2026-12-01", at: "2026-11-20", ownTime: true }
  const DOING_LINE: DatedLine = { text: "status: In Progress, from when it was made until 2026-12-03", at: "2026-11-20", ownTime: true }

  /** The ticket's record holding these lines, looked up for a day or for every value held, found as the excerpts `namedBy` were. */
  function viewOf(on: string | null, lines: readonly DatedLine[], namedBy: readonly number[] = []): RecordView {
    return { record: { chunk: TICKET, lines }, on, namedBy }
  }

  /** The block such a view takes under the number `n`: its label line, which names the day it was looked up for, then its lines. */
  function viewBlock(n: number, { record, on }: RecordView): string {
    const day = on === null ? "" : ` · looked up for: ${on} in the user's time zone`
    const label = `source: linear · record of the issue: ${TRACKED_TITLE}${day} · visibility: public`
    return `[E${n}] ${label}\n${record.lines.map(({ text }) => text).join("\n")}`
  }

  test("is shown whole under the next number, with the day it was looked up for in its label, at index n - 1 of the pack", () => {
    const first = firstPack()
    const registry = createExcerptRegistry(first, new Set())
    const view = viewOf("2026-12-01", [MAYA_LINE, ...RECORD.lines], [1, 2])

    const shown = registry.showRecord(view)

    expect(shown).toEqual({ status: "new", n: 5 })
    expect(issued(registry, 5)).toStrictEqual({
      n: 5,
      chunk: TICKET,
      label: `source: linear · record of the issue: ${TRACKED_TITLE} · looked up for: 2026-12-01 in the user's time zone · visibility: public`,
      text: `${MAYA_LINE.text}\nowner: Theo Brandt, from 2026-12-01, holds today`,
      cut: false,
      record: [MAYA_LINE, ...RECORD.lines],
      namedBy: [1, 2]
    })
    expect(registry.size()).toBe(5)
    expect(registry.pack().excerpts.slice(0, 4)).toStrictEqual(first.excerpts)
    expect(registry.pack().excerpts[4]).toBe(issued(registry, 5))
    expect(registry.pack().text).toContain(viewBlock(5, view))
  })

  test("held already is named by its number and keeps how it was found; on another day, of other lines or as another chunk, it is new", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const view = viewOf("2026-11-25", [DOING_LINE])
    const laterChunk: ChunkRow = { ...TICKET, id: "ticket-later", ordinal: 1 }

    const shown = [
      registry.showRecord(view),
      registry.showRecord({ ...view, namedBy: [3] }),
      registry.showRecord(viewOf("2026-11-26", [DOING_LINE])),
      registry.showRecord(viewOf("2026-11-25", [MAYA_LINE, DOING_LINE])),
      registry.showRecord({ ...view, record: { chunk: laterChunk, lines: [DOING_LINE] } })
    ]

    expect(shown).toEqual([
      { status: "new", n: 5 },
      { status: "again", n: 5 },
      { status: "new", n: 6 },
      { status: "new", n: 7 },
      { status: "new", n: 8 }
    ])
    expect(issued(registry, 5).namedBy).toEqual([])
    expect(registry.size()).toBe(8)
  })

  test("is the first search's record when it says the same with no day, and never a chunk's own excerpt", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const chunkFirst = createExcerptRegistry(buildEvidencePack([TICKET]), new Set())
    const before = registry.pack()

    const shown = [registry.showRecord(viewOf(null, RECORD.lines)), chunkFirst.showRecord(viewOf(null, RECORD.lines, [1]))]

    expect(shown).toEqual([
      { status: "again", n: 4 },
      { status: "new", n: 2 }
    ])
    expect(issued(registry, 4).namedBy).toEqual([1, 2])
    expect(registry.pack()).toStrictEqual(before)
    expect(issued(chunkFirst, 1)).toMatchObject({ chunk: TICKET, cut: false })
    expect(issued(chunkFirst, 1).record).toBeUndefined()
  })

  test("counts among the forty: with 39 held one is shown as the fortieth, and with 40 held one not held yet is not shown", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    for (const chunk of Array.from({ length: 35 }, (_, index) => madeUp(`c${index + 5}`))) registry.show(chunk, BY_WORDS)
    const held = registry.size()
    const view = viewOf("2026-11-25", [MAYA_LINE])

    const fortieth = registry.showRecord(view)

    expect(held).toBe(39)
    expect(fortieth).toEqual({ status: "new", n: 40 })
    expect(registry.full()).toBe(true)
    expect(registry.showRecord(viewOf("2026-11-26", [MAYA_LINE]))).toEqual({ status: "full" })
    expect(registry.show(madeUp("c41"), READ)).toEqual({ status: "full" })
    expect(registry.showRecord(view)).toEqual({ status: "again", n: 40 })
    expect(registry.size()).toBe(40)
  })

  test("takes its room whole, never cut: a view of b characters is shown with 48,000 - b taken, and not with one character more", () => {
    const first = firstPack()
    const view = viewOf("2026-12-01", [MAYA_LINE, ...RECORD.lines])
    const block = viewBlock(6, view).length
    const fits = createExcerptRegistry(first, new Set())
    fits.show(sized("read", 5, MAX_RUN_CHARS - block - blocksOf(first.excerpts)), READ)
    const over = createExcerptRegistry(first, new Set())
    over.show(sized("read", 5, MAX_RUN_CHARS - block + 1 - blocksOf(first.excerpts)), READ)

    const shown = [fits.showRecord(view), over.showRecord(view)]

    expect(shown).toEqual([{ status: "new", n: 6 }, { status: "full" }])
    expect(excerptBlock(issued(fits, 6))).toBe(viewBlock(6, view))
    expect(blocksOf(fits.pack().excerpts)).toBe(48_000)
    expect(fits.full()).toBe(true)
    expect(over.size()).toBe(5)
    expect(blocksOf(over.pack().excerpts)).toBe(48_000 - block + 1)
  })

  test("held already is named by its number with less room left than its block, and takes none", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    const view = viewOf("2026-12-01", [MAYA_LINE, ...RECORD.lines])
    registry.showRecord(view)
    const block = viewBlock(5, view).length
    registry.show(sized("read", 6, MAX_RUN_CHARS - block + 1 - blocksOf(registry.pack().excerpts)), READ)
    const before = registry.pack()

    const shown = registry.showRecord(view)

    expect(blocksOf(before.excerpts)).toBe(48_000 - block + 1)
    expect(shown).toEqual({ status: "again", n: 5 })
    expect(registry.pack()).toStrictEqual(before)
    // A view of a block as long that is not held finds no room.
    expect(registry.showRecord(viewOf("2026-12-02", [MAYA_LINE, ...RECORD.lines]))).toEqual({ status: "full" })
  })

  test("is found as the excerpts that name its item were: by meaning alone while each of them is, and so when none names it", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    registry.show(madeUp("meant"), BY_MEANING)
    registry.show(madeUp("words"), BY_WORDS)

    for (const [on, namedBy] of [
      ["2026-11-25", [5]],
      ["2026-11-26", [6]],
      ["2026-11-27", [5, 6]],
      ["2026-11-28", []]
    ] as const) {
      registry.showRecord(viewOf(on, [MAYA_LINE], namedBy))
    }

    expect(registry.byMeaningAlone()).toEqual(new Set([5, 7, 10]))
  })

  test("lets the checks in code read its label's day as a line's: also a line that dates a change on it, a known limit", () => {
    const registry = createExcerptRegistry(firstPack(), new Set())
    registry.showRecord(viewOf("2026-11-25", [MAYA_LINE]))
    const checked = (text: string, n: number): ReturnType<typeof failedCheck> =>
      failedCheck({ kind: "headline", text, excerpts: [n], screen: false, general: false, meeting: false }, registry.pack(), false)

    expect(checked("Maya Okafor owned ENG-142 on 2026-11-25", 5)).toBeUndefined()
    expect(checked("Theo Brandt owned ENG-142 on 2026-11-25", 5)).toBe("name")
    // Only the check of each line can tell what held on the day from a change dated on it: a change of this is deliberate.
    expect(checked("ENG-142 was handed to Maya Okafor on 2026-11-25", 5)).toBeUndefined()
    // The whole record, whose label names no day, says no such date.
    expect(checked("Maya Okafor owned ENG-142 on 2026-11-25", 4)).toBe("number")
  })
})

describe("an excerpt that states a value a later change replaced", () => {
  // The made-up ticket's owner that a later change replaced, and the field it adds to the label line of a block that states it.
  const OWNER_REPLACED: SupersededValue = {
    field: "owner",
    item: "ENG-142",
    object: { accountId: "acct-work", source: "linear", objectId: "issue-142" },
    changedOn: "2026-12-01"
  }
  const FIELD = " · superseded: owner of ENG-142 on 2026-12-01"

  /** A stand-in for the reading of what chunks state: it marks the chunks whose ids it is given, and notes each chunk it is asked of. */
  function marking(...ids: string[]): { supersededOf: SupersededOf; asked: string[] } {
    const asked: string[] = []
    const supersededOf: SupersededOf = (chunk) => {
      asked.push(chunk.id)
      return ids.includes(chunk.id) ? [OWNER_REPLACED] : []
    }
    return { supersededOf, asked }
  }

  /** A made-up chunk whose block, shown whole and marked under the number `n`, takes `length` characters, its field included. */
  function markedSized(id: string, n: number, length: number): ChunkRow {
    return madeUp(id, dots(length - `[E${n}] ${labelOf(id)}${FIELD}\n`.length))
  }

  test("is marked as the pack marks one when it is shown under a new number, the reader asked once, of that chunk alone", () => {
    const { supersededOf, asked } = marking("marked")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)
    const marked = madeUp("marked")

    const shown = [registry.show(madeUp("plain"), BY_WORDS), registry.show(marked, BY_MEANING)]

    expect(shown).toEqual([
      { status: "new", n: 5 },
      { status: "new", n: 6 }
    ])
    expect(issued(registry, 5)).not.toHaveProperty("superseded")
    expect(issued(registry, 6)).toStrictEqual({
      n: 6,
      chunk: marked,
      label: labelOf("marked"),
      text: marked.text,
      cut: false,
      superseded: [OWNER_REPLACED]
    })
    expect(issued(registry, 6)).toStrictEqual({
      ...buildEvidencePack([marked], undefined, undefined, () => [OWNER_REPLACED]).excerpts[0],
      n: 6
    })
    expect(registry.pack().text).toContain(`\n[E6] ${labelOf("marked")}${FIELD}\n${marked.text}\n`)
    expect(asked).toEqual(["plain", "marked"])
  })

  test("keeps the first search's marks under their numbers, and asks nothing of a chunk shown before, which keeps its mark", () => {
    const first = buildEvidencePack([NAMING, ALSO_NAMING, OTHER], undefined, undefined, () => [OWNER_REPLACED])
    const { supersededOf, asked } = marking("naming", "also-naming", "other", "fresh")
    const registry = createExcerptRegistry(first, new Set(), supersededOf)
    registry.show(madeUp("fresh"), BY_WORDS)
    const fresh = issued(registry, 4)

    const shown = [
      registry.show(NAMING, BY_WORDS),
      registry.show(OTHER, READ),
      registry.show(madeUp("fresh"), BY_MEANING),
      registry.show(madeUp("fresh"), READ)
    ]

    expect(first.excerpts.map(({ superseded }) => superseded)).toEqual([[OWNER_REPLACED], [OWNER_REPLACED], [OWNER_REPLACED]])
    expect(shown).toEqual([
      { status: "again", n: 1 },
      { status: "again", n: 3 },
      { status: "again", n: 4 },
      { status: "again", n: 4 }
    ])
    expect(registry.pack().excerpts.slice(0, 3)).toStrictEqual(first.excerpts)
    expect(issued(registry, 4)).toBe(fresh)
    expect(fresh.superseded).toEqual([OWNER_REPLACED])
    expect(asked).toEqual(["fresh"])
  })

  test("that a search showed cut short keeps its mark under its number once a read shows it whole, its reader not asked again", () => {
    const { supersededOf, asked } = marking("over")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)
    const over = markedSized("over", 5, 1_500)
    registry.show(over, BY_WORDS)
    const cut = issued(registry, 5)

    const shown = registry.show(over, READ)

    expect(cut).toMatchObject({ label: `${labelOf("over")} · cut short`, cut: true, superseded: [OWNER_REPLACED] })
    expect(shown).toEqual({ status: "whole", n: 5 })
    expect(issued(registry, 5)).toStrictEqual({
      n: 5,
      chunk: over,
      label: labelOf("over"),
      text: over.text,
      cut: false,
      superseded: [OWNER_REPLACED]
    })
    expect(excerptBlock(issued(registry, 5))).toHaveLength(1_500)
    expect(asked).toEqual(["over"])
  })

  test("is whole for a search up to a block of 1,200 characters, field included, and from 1,201 cut at a line break, field kept", () => {
    const { supersededOf, asked } = marking("whole", "over")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)
    const whole = markedSized("whole", 5, 1_200)
    const over = markedSized("over", 6, 1_201)

    const shown = [registry.show(whole, BY_WORDS), registry.show(over, BY_WORDS)]

    const cut = issued(registry, 6)
    const nextLine = over.text.slice(cut.text.length + 1).split("\n")[0] ?? ""
    expect(shown).toEqual([
      { status: "new", n: 5 },
      { status: "new", n: 6 }
    ])
    expect(issued(registry, 5)).toStrictEqual({
      n: 5,
      chunk: whole,
      label: labelOf("whole"),
      text: whole.text,
      cut: false,
      superseded: [OWNER_REPLACED]
    })
    expect(excerptBlock(issued(registry, 5))).toHaveLength(1_200)
    expect(cut).toMatchObject({ n: 6, chunk: over, label: `${labelOf("over")} · cut short`, cut: true, superseded: [OWNER_REPLACED] })
    expect(excerptBlock(cut).split("\n")[0]).toBe(`[E6] ${labelOf("over")} · cut short${FIELD}`)
    expect(over.text.startsWith(`${cut.text}\n`)).toBe(true)
    expect(excerptBlock(cut).length).toBeLessThanOrEqual(1_200)
    expect(excerptBlock(cut).length + 1 + nextLine.length).toBeGreaterThan(1_200)
    expect(asked).toEqual(["whole", "over"])
  })

  test("counts its field in the 48,000 characters: after 46,800, a marked block of 1,200 fills them, none after asked of", () => {
    const first = firstPack()
    const { supersededOf, asked } = marking("last")
    const registry = createExcerptRegistry(first, new Set(), supersededOf)
    registry.show(sized("read", 5, 46_800 - blocksOf(first.excerpts)), READ)

    const shown = registry.show(markedSized("last", 6, 1_200), BY_WORDS)

    expect(shown).toEqual({ status: "new", n: 6 })
    expect(issued(registry, 6)).toMatchObject({ label: labelOf("last"), cut: false, superseded: [OWNER_REPLACED] })
    expect(blocksOf(registry.pack().excerpts)).toBe(48_000)
    expect(registry.full()).toBe(true)
    expect([registry.show(madeUp("more"), BY_WORDS), registry.show(madeUp("more"), READ)]).toEqual([{ status: "full" }, { status: "full" }])
    expect(registry.size()).toBe(6)
    expect(asked).toEqual(["read", "last"])
  })

  test("is asked of as the fortieth excerpt and shown marked, and a forty-first chunk is not asked of", () => {
    const { supersededOf, asked } = marking("c40", "c41")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)
    const ids = Array.from({ length: 35 }, (_, index) => `c${index + 5}`)
    for (const id of ids) registry.show(madeUp(id), BY_WORDS)
    const held = registry.size()

    const shown = [registry.show(madeUp("c40"), BY_WORDS), registry.show(madeUp("c41"), BY_WORDS), registry.show(madeUp("c41"), READ)]

    expect(held).toBe(39)
    expect(shown).toEqual([{ status: "new", n: 40 }, { status: "full" }, { status: "full" }])
    expect(issued(registry, 40).superseded).toEqual([OWNER_REPLACED])
    expect(asked).toEqual([...ids, "c40"])
  })

  test("is not shown, and its reader asked once, when its first line fits a search's room without its field and not beside it", () => {
    const header = `[E5] ${labelOf("tight")} · cut short\n`.length
    const tight = madeUp("tight", `${".".repeat(MAX_SEARCH_EXCERPT_CHARS - header)}\n${".".repeat(99)}`)
    const { supersededOf, asked } = marking("tight")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)
    const unmarked = createExcerptRegistry(firstPack(), new Set())

    const shown = [registry.show(tight, BY_WORDS), unmarked.show(tight, BY_WORDS)]

    expect(shown).toEqual([{ status: "full" }, { status: "new", n: 5 }])
    expect(excerptBlock(issued(unmarked, 5))).toHaveLength(MAX_SEARCH_EXCERPT_CHARS)
    expect(issued(unmarked, 5)).toMatchObject({ text: ".".repeat(MAX_SEARCH_EXCERPT_CHARS - header), cut: true })
    expect(registry.size()).toBe(4)
    expect(asked).toEqual(["tight"])
  })

  test("is never a record a tool shows: the record carries no field, and the reader is not asked of its chunk", () => {
    const { supersededOf, asked } = marking("ticket")
    const registry = createExcerptRegistry(firstPack(), new Set(), supersededOf)

    const shown = registry.showRecord({ record: RECORD, on: "2026-12-01", namedBy: [1, 2] })

    expect(shown).toEqual({ status: "new", n: 5 })
    expect(issued(registry, 5)).toMatchObject({ chunk: TICKET, record: RECORD.lines })
    expect(issued(registry, 5)).not.toHaveProperty("superseded")
    expect(registry.pack().text).not.toContain("superseded")
    expect(asked).toEqual([])
  })
})
