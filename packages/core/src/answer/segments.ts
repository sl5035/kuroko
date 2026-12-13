import type { ChunkRow } from "../store/chunks"
import { lineWords } from "../store/documentLines"
import { escapeWrapper, writtenMarker, type EvidencePack, type Excerpt } from "./evidence"

/** When each event happened, by its place in the event log: the store's `occurred_at`. */
export type EventTimes = ReadonlyMap<number, string>

/** One numbered piece of an excerpt, as a checker is sent it. */
export interface Segment {
  /** What a reply names it by: "E2.3" is the third segment of the second excerpt. */
  id: string
  /** One line of text in which every marker is harmless. */
  text: string
  /** The store's time for it: an instant, or a calendar day (YYYY-MM-DD) for a line of an issue's history or of a tracker's record. */
  at: string
  /**
   * Whether `at` is when this very text was written or said: a message, a comment, a spoken line, a change record and a line of a document
   * whose first writing is known have such a time.
   */
  ownTime: boolean
}

/** An excerpt cut into segments, under the number and the label line it has in the pack. */
export interface SegmentedExcerpt {
  n: number
  label: string
  segments: Segment[]
}

/** The most characters a line may have and stay one segment: a longer one is cut behind its sentences, and nowhere else. */
export const MAX_SEGMENT_CHARS = 240
/** The most segments an excerpt is cut into: what is left over is joined into the last. */
export const MAX_SEGMENTS = 40

type Piece = Omit<Segment, "id">

// The three characters the pack ends a line at: a cut excerpt says how many lines it kept, so lines are counted as the pack counts them.
const PACK_LINE_END = /[\n\f\v]/
// Of those, the two that end no line of a document's versions: a line's first writing is looked up by the line they lie in.
const PAGE_BREAK = /[\f\v]/
// What else ends a line for whoever reads it: a segment is one line, and holds none of these.
const OTHER_LINE_END = /[\r\u2028\u2029]/
// The blanks behind a sentence's end, which at most one closing quote or bracket follows: the chunker ends a sentence by the same rule.
const SENTENCE_GAP = /(?<=[.!?]["')\]]?)\s+/
// A line of an issue's history as it is written from what the source recorded: the day, the field, and two values round an arrow.
const CHANGE_RECORD = /^(\d{4}-\d{2}-\d{2}): \S.* → /u
// The bracket of a text that opens as an excerpt or a segment is named.
const ID_OPENING = /^\[(?=\s*E\s*\d+(?:\s*\.\s*\d+)?\s*\])/i
// The bracket of a line's own text that opens as the day a line was written does: the pack escapes it so, behind the real day.
const WRITTEN_OPENING = /^\[(?=\s*first\s+written\b)/i
const KINDS_WITH_HISTORY: ReadonlySet<string> = new Set(["issue", "pull_request"])
// The kinds whose every part was written or said at the time of its own event. A document's line is dated by its first writing, where
// that is known, and by its last edit where it is not.
const KINDS_OF_DATED_PARTS: ReadonlySet<string> = new Set(["thread", "window", "comment", "meeting"])
const DAY_CHARS = 10

/** "E2.3" for the third segment of the second excerpt. */
export function segmentId(excerpt: number, segment: number): string {
  return `E${excerpt}.${segment}`
}

/**
 * Cuts an excerpt into segments: the lines the pack kept of each span of its chunk, read from the chunk's own text, since the excerpt's is
 * escaped and may be cut short. A tracker's record is cut at its own lines, each dated by the day its value began or a version showed it.
 */
export function segmentExcerpt(excerpt: Excerpt, times: EventTimes): SegmentedExcerpt {
  const { chunk, n, label, record, written } = excerpt
  // The pack cuts at a line end and trims off blank lines alone: what it kept of a chunk is that many of its first lines, each whole.
  const keptLines = excerpt.cut ? excerpt.text.split("\n").length : Infinity
  const pieces: Piece[] =
    record?.map(({ text, at, ownTime }) => ({ text: harmless(text), at, ownTime })) ??
    chunk.spans.flatMap((span) => {
      const linesBefore = chunk.text.slice(0, span.start).split(PACK_LINE_END).length - 1
      return chunk.text
        .slice(span.start, span.end)
        .split("\n")
        .flatMap((line) => line.split(PAGE_BREAK).map((part) => ({ part, firstAt: written?.get(lineWords(line)) })))
        .filter((_line, index) => linesBefore + index < keptLines)
        .flatMap(({ part, firstAt }) => part.split(OTHER_LINE_END).map((line) => ({ line, firstAt })))
        .flatMap(({ line, firstAt }) => piecesOf(line, chunk, firstAt ?? times.get(span.eventSeq), firstAt !== undefined))
    })
  const fitted = pieces.length > MAX_SEGMENTS ? [...pieces.slice(0, MAX_SEGMENTS - 1), joined(pieces.slice(MAX_SEGMENTS - 1))] : pieces
  return { n, label, segments: fitted.map((piece, index) => ({ id: segmentId(n, index + 1), ...piece })) }
}

/** Every excerpt of a pack cut into segments, in the pack's order. */
export function segmentPack(pack: EvidencePack, times: EventTimes): SegmentedExcerpt[] {
  return pack.excerpts.map((excerpt) => segmentExcerpt(excerpt, times))
}

/** The excerpts as a checker reads them: each label line as `[E2] label`, each segment as `[E2.3] text`, a blank line between excerpts. */
export function renderSegments(excerpts: readonly SegmentedExcerpt[]): string {
  return excerpts
    .map(({ n, label, segments }) => [`[E${n}] ${label}`, ...segments.map(({ id, text }) => `[${id}] ${text}`)].join("\n"))
    .join("\n\n")
}

/** Whether one time of a segment is later than another: by the calendar day when either is one, by the instant otherwise. */
export function isLater(at: string, than: string): boolean {
  const byDay = at.length === DAY_CHARS || than.length === DAY_CHARS
  // The store writes every instant in one form of one length, so the later of two is the greater as text.
  return byDay ? at.slice(0, DAY_CHARS) > than.slice(0, DAY_CHARS) : at > than
}

/**
 * The pieces of one line under the line's time: the event's, the chunk's when nothing says when the event happened, the day
 * a change record opens with, or when a document's line was first written. `known` is the event's time or, with `first`, the latter.
 * Each piece of a document's line opens with its day, as the line does in the excerpt: a line is held to what the model was shown.
 */
function piecesOf(line: string, chunk: ChunkRow, known: string | undefined, first: boolean): Piece[] {
  const written = line.trim()
  const day = KINDS_WITH_HISTORY.has(chunk.unitKind) ? CHANGE_RECORD.exec(written)?.[1] : undefined
  const at = day ?? known ?? chunk.ts
  const ownTime = day !== undefined || first || (known !== undefined && KINDS_OF_DATED_PARTS.has(chunk.unitKind))
  const opening = first && known !== undefined ? writtenMarker(known) : ""
  // Cut behind a sentence or not at all: half a number is another number, and half a key is no key.
  const sentences = written.length > MAX_SEGMENT_CHARS ? written.split(SENTENCE_GAP) : [written]
  return sentences
    .map((sentence) => harmless(sentence).replace(WRITTEN_OPENING, "&lbrack;"))
    .filter((text) => text !== "")
    .map((text) => ({ text: `${opening}${text}`, at, ownTime }))
}

/** A piece as it is sent. It is escaped only now: the spans and the line ends are those of the text as the store holds it. */
function harmless(piece: string): string {
  return escapeWrapper(piece).trim().replace(ID_OPENING, "&lbrack;")
}

/** What is left when the room for segments is used up, as one piece: it has the latest of the pieces' times, and none as its own. */
function joined(pieces: readonly Piece[]): Piece {
  const at = pieces.map((piece) => piece.at).reduce((latest, next) => (isLater(next, latest) ? next : latest))
  // Joined, the end of one piece and the start of the next can read as a marker or an id that neither of them held.
  return { text: harmless(pieces.map((piece) => piece.text).join(" ")), at, ownTime: false }
}
