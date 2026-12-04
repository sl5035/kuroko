import { KurokoError } from "../platform/errors"
import type { ChunkSpan } from "../store/chunks"
import type { Unit, UnitPart } from "./units"

/** Raised whenever the same events would give other units or chunks than before, so chunks cut the old way can be told apart. */
export const CHUNKER_VERSION = 1

/** A piece of a unit small enough to search and to embed as one text. */
export interface Chunk {
  ordinal: number
  title: string
  text: string
  spans: ChunkSpan[]
  ts: string
}

export interface ChunkOptions {
  /** The most characters a chunk's text may have; 1600 when omitted. */
  maxChars?: number
}

interface Section {
  title: string
  parts: readonly UnitPart[]
}

interface Packed {
  text: string
  spans: ChunkSpan[]
}

const DEFAULT_MAX_CHARS = 1600
const JOINER = "\n"
const TITLE_SEPARATOR = " › "
// Only the opening of a heading: a pattern for the rest of the line would try every way to divide a long run of blanks in it.
const HEADING_OPENING = /^ {0,3}(#{1,6})[ \t]+/
// The line breaks other than the one that lines are split at: a title holds none of them.
const LINE_BREAK = /[\r\u2028\u2029]/
const CODE_FENCE = /^ {0,3}(?:`{3,}|~{3,})/
// Where a long text may be divided, best first: after a paragraph, after a sentence or a line, after a word.
const BREAKS: readonly RegExp[] = [/\n\s*\n/g, /[.!?]["')\]]?\s+|\n/g, /\s+/g]

/**
 * Cuts a unit into its chunks, in order. Parts are joined by a line break, and every character of every part lands in
 * exactly one chunk: `text.slice(start, end)` of each span is that part's text there.
 */
export function chunkUnit(unit: Unit, { maxChars = DEFAULT_MAX_CHARS }: ChunkOptions = {}): Chunk[] {
  // Below two, a character that takes two code units could never be placed.
  if (!Number.isInteger(maxChars) || maxChars < 2) throw new KurokoError(`maxChars = ${maxChars} is not an integer of at least 2`)
  const chunks: Chunk[] = []
  for (const section of sectionsOf(unit)) {
    for (const { text, spans } of pack(section.parts, maxChars)) {
      chunks.push({ ordinal: chunks.length, title: section.title, text, spans, ts: unit.ts })
    }
  }
  // A unit that says nothing, such as an empty document, still has a title to be found by: it keeps one chunk with no text.
  if (chunks.length === 0 && unit.parts.length > 0) {
    const spans = unit.parts.map(({ objectId, eventSeq }) => ({ objectId, eventSeq, start: 0, end: 0 }))
    chunks.push({ ordinal: 0, title: unit.title, text: "", spans, ts: unit.ts })
  }
  return chunks
}

/** A document is cut at its headings first, and each section is titled with the headings above it; any other unit is one section. */
function sectionsOf(unit: Unit): Section[] {
  if (unit.kind !== "document") return [{ title: unit.title, parts: unit.parts }]
  return unit.parts.flatMap((part) =>
    headingSections(part.text).map(({ path, text }) => ({ title: [unit.title, ...path].join(TITLE_SEPARATOR), parts: [{ ...part, text }] }))
  )
}

/**
 * Cuts Markdown at its headings, keeping every character. A heading with nothing under it stays with the section that
 * follows, so no section is a heading alone unless the text ends with one.
 */
function headingSections(text: string): { path: string[]; text: string }[] {
  const sections: { start: number; path: string[] }[] = [{ start: 0, path: [] }]
  const open: { level: number; title: string }[] = []
  let fenced = false
  let hasBody = false
  let lineStart = 0
  for (const line of text.split("\n")) {
    const heading = fenced ? undefined : headingOf(line)
    if (CODE_FENCE.test(line)) fenced = !fenced
    if (heading === undefined) {
      hasBody ||= line.trim() !== ""
    } else {
      while ((open.at(-1)?.level ?? 0) >= heading.level) open.pop()
      open.push(heading)
      const path = open.map((heading) => heading.title)
      const current = sections.at(-1)
      if (hasBody || current === undefined) sections.push({ start: lineStart, path })
      else current.path = path
      hasBody = false
    }
    lineStart += line.length + 1
  }
  return sections.map(({ start, path }, index) => ({ path, text: text.slice(start, sections[index + 1]?.start) }))
}

/** The level and the title of a Markdown heading line, without the hashes that may close it; undefined for any other line. */
function headingOf(line: string): { level: number; title: string } | undefined {
  const [opening, hashes] = HEADING_OPENING.exec(line) ?? []
  if (opening === undefined || hashes === undefined) return undefined
  const title = withoutClosingHashes(line.slice(opening.length).trimEnd())
  return title === "" || LINE_BREAK.test(title) ? undefined : { level: hashes.length, title }
}

/** A heading's text without the run of hashes that closes it, which counts only when a space or a tab comes before it. */
function withoutClosingHashes(text: string): string {
  let hashes = text.length
  while (text[hashes - 1] === "#") hashes -= 1
  let blanks = hashes
  while (text[blanks - 1] === " " || text[blanks - 1] === "\t") blanks -= 1
  return hashes < text.length && blanks < hashes ? text.slice(0, blanks) : text
}

/** Fills chunks with parts in order: a chunk ends where the next part would no longer fit. */
function pack(parts: readonly UnitPart[], maxChars: number): Packed[] {
  const chunks: Packed[] = []
  for (const part of parts) {
    // Two fragments of one part never share a chunk: together they exceed the room, so a part gains no line break it did not have.
    for (const fragment of divide(part.text, maxChars)) {
      let chunk = chunks.at(-1)
      if (chunk === undefined || chunk.text.length + JOINER.length + fragment.length > maxChars) {
        chunk = { text: "", spans: [] }
        chunks.push(chunk)
      } else {
        chunk.text += JOINER
      }
      const start = chunk.text.length
      chunk.spans.push({ objectId: part.objectId, eventSeq: part.eventSeq, start, end: start + fragment.length })
      chunk.text += fragment
    }
  }
  return chunks
}

/** Divides a text into fragments of at most `maxChars` that, put back together, are the text; an empty text has none. */
function divide(text: string, maxChars: number): string[] {
  const fragments: string[] = []
  let start = 0
  while (text.length - start > maxChars) {
    const end = start + cutPoint(text.slice(start, start + maxChars))
    fragments.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) fragments.push(text.slice(start))
  return fragments
}

/** How much of a full window to take: up to its last break of the best kind found in its second half, or else all of it. */
function cutPoint(window: string): number {
  for (const pattern of BREAKS) {
    let end = 0
    for (const match of window.matchAll(pattern)) end = match.index + match[0].length
    // A break in the first half would leave a fragment mostly empty, so a lesser break further on is preferred.
    if (end * 2 >= window.length) return end
  }
  // A character that takes two code units must not be cut in half.
  return /[\uD800-\uDBFF]$/.test(window) ? window.length - 1 : window.length
}
