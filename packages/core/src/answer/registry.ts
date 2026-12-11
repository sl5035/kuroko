import type { RetrievalLeg } from "../index/types"
import type { ChunkRow } from "../store/chunks"
import {
  excerptBlock,
  excerptOf,
  recordExcerpt,
  wrapExcerpts,
  type EvidencePack,
  type Excerpt,
  type PackedRecord,
  type SupersededOf
} from "./evidence"

/** The most excerpts one answer may show its model, those of its first search among them. */
export const MAX_RUN_EXCERPTS = 40
/** The most characters those excerpts may take together, each counted as its block: label line and text. */
export const MAX_RUN_CHARS = 48_000
/** The most characters a search's excerpt may take as a block: a longer one is cut short at a line break. */
export const MAX_SEARCH_EXCERPT_CHARS = 1_200

/** How a chunk came to be shown, for the rule that holds a line resting on what search by meaning alone found. */
export type FoundBy = readonly RetrievalLeg[] | "read"

/**
 * What became of a chunk a tool asked to show: shown under a new number; shown before, and named by its number; shown before
 * cut short, and now whole under the same number; or not shown, the run having no room left.
 */
export type Shown = { status: "new" | "again" | "whole"; n: number } | { status: "full" }

/** A tracker's record of one item, or the lines of it that held on a day, as a tool shows it. */
export interface RecordView {
  record: PackedRecord
  /** The day it was looked up for, as YYYY-MM-DD in the user's time zone; null for every value it has held. */
  on: string | null
  /** The numbers of the chunk excerpts shown before that name its item by key: it was found as they were. */
  namedBy: readonly number[]
}

/**
 * The excerpts of one answer, each under the number it was first shown under. Code issues every number and checks every one it
 * is handed.
 */
export interface ExcerptRegistry {
  /** Shows a chunk, whole or cut to a search's room. A chunk shown before keeps its number, and is shown again only to show it whole. */
  show(chunk: ChunkRow, how: { whole: boolean; foundBy: FoundBy }): Shown
  /**
   * Shows a tracker's record whole or not at all, under the next number. One held already with the same chunk, label and lines is named
   * by its number and keeps its `namedBy`, whatever room is left; a chunk's own excerpt never is.
   */
  showRecord(view: RecordView): Shown
  /** The excerpt under a number, or undefined for a number never issued. */
  excerpt(n: number): Excerpt | undefined
  /** How many excerpts it holds, which is the highest number it has issued. */
  size(): number
  /** Every excerpt, in the order of their numbers, as the checks, the store and the citations read a pack. */
  pack(): EvidencePack
  /** The numbers of the excerpts only search by meaning found, and of the records only those name. */
  byMeaningAlone(): Set<number>
  /** Whether it can show nothing new: it holds forty excerpts, or 48,000 characters. */
  full(): boolean
}

/**
 * A registry that starts from the first search's pack, under its numbers and with its marks; `byMeaning` names those of its excerpts only
 * search by meaning found, and `supersededOf` marks a chunk it shows under a new number.
 */
export function createExcerptRegistry(
  first: EvidencePack,
  byMeaning: ReadonlySet<number>,
  supersededOf: SupersededOf = () => []
): ExcerptRegistry {
  // Excerpt n at index n - 1, where every reader of a pack looks: one shown longer later is replaced in place, never appended.
  const excerpts = [...first.excerpts]
  // A record is never found by its chunk's id: a search that finds its item's chunk has found that chunk.
  const numbers = new Map(excerpts.filter(({ record }) => record === undefined).map(({ n, chunk }) => [chunk.id, n]))
  // The chunk excerpts only search by meaning has found. One that another leg or a read finds is never counted so again.
  const alone = new Set(excerpts.filter(({ n, record }) => record === undefined && byMeaning.has(n)).map(({ n }) => n))
  const used = (): number => excerpts.reduce((sum, excerpt) => sum + excerptBlock(excerpt).length, 0)

  /** Shows more of an excerpt shown cut short, as much as the room left takes; one that would come out no longer stays as it was. */
  function widen(n: number): Shown {
    const shown = excerpts[n - 1]
    if (shown === undefined || !shown.cut) return { status: "again", n }
    // From the chunk it was first shown from, with its mark: a number names one text, and the checks find a chunk cut again since.
    const wider = excerptOf(shown.chunk, n, MAX_RUN_CHARS - used() + excerptBlock(shown).length, shown.superseded)
    if (wider === undefined || wider.text.length <= shown.text.length) return { status: "again", n }
    excerpts[n - 1] = wider
    return { status: "whole", n }
  }

  return {
    show(chunk, { whole, foundBy }) {
      const byMeaningOnly = foundBy !== "read" && foundBy.every((leg) => leg === "vector")
      const shownAs = numbers.get(chunk.id)
      if (shownAs !== undefined) {
        if (!byMeaningOnly) alone.delete(shownAs)
        return whole ? widen(shownAs) : { status: "again", n: shownAs }
      }
      const n = excerpts.length + 1
      const left = MAX_RUN_CHARS - used()
      const room = whole ? left : Math.min(MAX_SEARCH_EXCERPT_CHARS, left)
      // Asked once a chunk fits without a mark: reading it brings items up to date, which a chunk never shown must not cost.
      const plain = n > MAX_RUN_EXCERPTS ? undefined : excerptOf(chunk, n, room)
      if (plain === undefined) return { status: "full" }
      const marks = supersededOf(chunk)
      const excerpt = marks.length === 0 ? plain : excerptOf(chunk, n, room, marks)
      if (excerpt === undefined) return { status: "full" }
      excerpts.push(excerpt)
      numbers.set(chunk.id, n)
      if (byMeaningOnly) alone.add(n)
      return { status: "new", n }
    },
    showRecord({ record, on, namedBy }) {
      // With no limit of room, so that one held already is found however little room is left: held to the room, none would be built.
      const candidate = recordExcerpt(record, excerpts.length + 1, Number.POSITIVE_INFINITY, on ?? undefined)
      if (candidate === undefined) return { status: "full" }
      const held = excerpts.find(
        ({ chunk, label, text, record: lines }) =>
          lines !== undefined && chunk.id === candidate.chunk.id && label === candidate.label && text === candidate.text
      )
      if (held !== undefined) return { status: "again", n: held.n }
      if (candidate.n > MAX_RUN_EXCERPTS || excerptBlock(candidate).length > MAX_RUN_CHARS - used()) return { status: "full" }
      excerpts.push({ ...candidate, namedBy })
      return { status: "new", n: candidate.n }
    },
    excerpt: (n) => excerpts[n - 1],
    size: () => excerpts.length,
    pack() {
      const all = [...excerpts]
      return { excerpts: all, text: wrapExcerpts(all) }
    },
    byMeaningAlone() {
      // A record carries its item's chunk whatever found that chunk: it was found as the excerpts that name its item were.
      const records = excerpts.filter(({ namedBy }) => namedBy !== undefined && namedBy.every((n) => alone.has(n)))
      return new Set([...alone, ...records.map(({ n }) => n)])
    },
    full: () => excerpts.length >= MAX_RUN_EXCERPTS || used() >= MAX_RUN_CHARS
  }
}
