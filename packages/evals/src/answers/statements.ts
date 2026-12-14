import type { Excerpt } from "./evidence"
import type { Citation } from "./line"
import { firstWrittenDay, withLineDays, type LineDays } from "./lineDays"
import { citationsOfExcerpt, excerptPieces, harmless, wrapped, type Shown } from "./prompt"
import type { WorkspaceVersion } from "./workspace"

/** The most statements a block holds: the newest are kept. */
export const MOST_STATEMENTS = 24

/** A line of a hit in its own words, with its own day. */
export interface Statement {
  source: string
  /** `said` for a line of a meeting, `written` for any other. */
  verb: "written" | "said"
  day: string
  words: string
  /** The objects of the hit it stands in, as that hit's label would cite them. */
  cited: Citation[]
}

/** What a hit is cut from, as far as its lines' days and its headings go. */
type HitKind = "chat" | "meeting" | "document" | "other"

interface Line {
  verb: Statement["verb"]
  day: string
  words: string
}

// A conversation of at most this many lines counts as a whole: a meeting's stretch is never longer.
const SHORT_LINES = 8
const DAY_LENGTH = "YYYY-MM-DD".length
// What the core opens a message or a comment with, an author and a minute: "Ada Quill (2026-10-02 08:05): ".
const AUTHOR_AND_TIME = /^.+? \((\d{4}-\d{2}-\d{2}) \d{2}:\d{2}\): /
// What it opens a line of a meeting with, the channel and the time into the meeting: "Them (12:05): ".
const SPEAKER = /^(?:You|Them) \(\d+:\d{2}\): /
// A change an item's text records under "History:", on its day: "2026-10-11: assignee Theo Brandt → Maya Okafor".
const CHANGE = /^(\d{4}-\d{2}-\d{2}): (?=.* → )/
// The day a meeting's stretch is titled with: "Weekly sync, 2026-09-22".
const MEETING_DAY = /, (\d{4}-\d{2}-\d{2})$/
// A heading's or a list's marks, which are no words of the line.
const MARKS = /^(?:#{1,6}|[-*•]|\d+[.)])\s+/
const SECTION_SEPARATOR = " › "
const WORD = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu
const KEY = /^[a-z][a-z0-9]*-\d+$/
// Where one sentence or table cell ends and the next begins.
const SENTENCE_BREAK = /(?<=[.!?]["')\]]*)\s+|\|/u
const CAPITALISED = /^\p{Lu}\p{L}/u
const NOT_A_LETTER = /^[^\p{L}]+|[^\p{L}]+$/gu
const POSSESSIVE = /['’]s$/u
// Words that say nothing of what a question is about, the words for a tracker's items among them.
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  `the and but for nor yet with from into onto upon about above after again against along among around because before behind
   below beside between beyond during except inside near off over past since than that then there these they this those through
   till toward towards under until via was were what when where which while who whom whose why will within without would could
   should shall might must may can cannot does did doing done has have having had been being are its it's his her hers him she
   our ours your yours their theirs them you how any all each every some many much more most other another such own same both
   either neither not now today current currently latest still just also very only even ever let let's lets get gets got make
   makes made one ones thing things task tasks ticket tickets issue issues item items right here`.split(/\s+/)
)

/**
 * The statements among the hits that bear on the question, oldest first and each once, by a fixed rule and no model. A line is a
 * statement when it holds a value: a numeral, a capitalised word that does not open its sentence, or a word of a person's name. It
 * bears on the question when the line, with its section's headings for a document or the item's key and title for an item, shares
 * two content words or a key with the question; or when it stands in a thread, a stretch of a channel or a meeting's stretch of at
 * most eight lines whose lines together share as many, since a change by reference, such as "let's make it 5", shares no word with
 * the question. A content word has three characters or more and is no word in `FUNCTION_WORDS`; a plural counts as its singular.
 */
export function statementsOf(question: string, hits: readonly Excerpt[], days: LineDays, names: ReadonlySet<string>): Statement[] {
  const asked = contentWords(question)
  const found = hits.flatMap((hit) => {
    const kind = kindOf(hit, days)
    const lines = linesOf(hit, kind, days)
    const conversation = kind === "chat" || kind === "meeting"
    const whole = conversation && lines.length <= SHORT_LINES && bears(asked, lines.map(({ words }) => words).join("\n"))
    const heading = headingOf(hit, kind)
    return lines
      .filter(({ words }) => holdsValue(words, names) && (whole || bears(asked, `${heading}\n${words}`)))
      .map((line) => ({ source: hit.source, ...line, cited: citationsOfExcerpt(hit) }))
  })
  const seen = new Set<string>()
  const unique = found.filter(({ source, verb, day, words }) => {
    const key = JSON.stringify([source, verb, day, words])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.toSorted((one, other) => (one.day < other.day ? -1 : one.day > other.day ? 1 : 0)).slice(-MOST_STATEMENTS)
}

/** Each word of a person's name, as the people a workspace's sources know are named: how people write a name in a line. */
export function personNames(versions: readonly WorkspaceVersion[]): ReadonlySet<string> {
  const names = versions.flatMap((version) => (version.kind === "person" ? version.payload.displayName.split(/\s+/) : []))
  return new Set(names.filter((word) => CAPITALISED.test(word)))
}

/**
 * What same-layout is shown: rag-lines' evidence of the hits it is shown, then each statement of the wider search's hits on a line
 * of its own, labelled S1, S2 and so on and laid out as a record's lines are.
 */
export function showSameLayout(given: {
  question: string
  excerpts: readonly Excerpt[]
  hits: readonly Excerpt[]
  days: LineDays
  names: ReadonlySet<string>
}): Shown {
  const { question, excerpts, hits, days, names } = given
  const cited = new Map<string, Citation[]>()
  const pieces = excerptPieces(withLineDays(excerpts, days), true, cited)
  const lines = statementsOf(question, hits, days, names).map(({ source, verb, day, words, cited: objects }, index) => {
    const label = `S${index + 1}`
    cited.set(label, objects)
    return `[${label}] statement (${source}), ${verb} ${day}: ${harmless(words)}`
  })
  return { block: wrapped(lines.length === 0 ? pieces : [...pieces, lines.join("\n")]), cited }
}

function kindOf({ source, objectIds }: Excerpt, days: LineDays): HitKind {
  if (objectIds.every((objectId) => objectId.startsWith("transcript_segment:"))) return "meeting"
  if (objectIds.every((objectId) => objectId.startsWith("message:"))) return "chat"
  const [objectId] = objectIds
  return objectId !== undefined && days.has(JSON.stringify([source, objectId])) ? "document" : "other"
}

/** What a line of a hit is read with: a document section's headings, or an item's key and title; nothing for a conversation. */
function headingOf({ title }: Excerpt, kind: HitKind): string {
  if (kind === "document") return title.split(SECTION_SEPARATOR).slice(1).join("\n")
  return kind === "other" ? title : ""
}

/**
 * The lines of a hit in their own words, each with its own day: a message's from its time, a meeting's line the meeting's, a
 * change an item records the change's, a document's line the day it was first written; any other the hit's date.
 */
function linesOf(hit: Excerpt, kind: HitKind, days: LineDays): Line[] {
  const dated = hit.ts.slice(0, DAY_LENGTH)
  const meetingDay = MEETING_DAY.exec(hit.title)?.[1] ?? dated
  // A message's text can run over several lines: the lines after its first are its author's, on its day.
  let current = dated
  return hit.text.split("\n").flatMap((line): Line[] => {
    if (line.trim() === "") return []
    if (kind === "meeting") return [{ verb: "said", day: meetingDay, words: ownWords(line.replace(SPEAKER, "")) }]
    const authored = AUTHOR_AND_TIME.exec(line)
    if (authored?.[1] !== undefined) current = authored[1]
    const change = kind === "other" ? CHANGE.exec(line) : null
    if (change?.[1] !== undefined) return [{ verb: "written", day: change[1], words: ownWords(line.slice(change[0].length)) }]
    const firstWritten = kind === "document" ? firstWrittenDay(days, hit, line) : undefined
    return [{ verb: "written", day: firstWritten ?? current, words: ownWords(line.slice(authored?.[0].length ?? 0)) }]
  })
}

function ownWords(line: string): string {
  return line.replace(/\s+/g, " ").trim().replace(MARKS, "")
}

/** Whether a line holds a numeral, a capitalised word that does not open its sentence, or a word of a person's name. */
function holdsValue(words: string, names: ReadonlySet<string>): boolean {
  if (/\p{N}/u.test(words)) return true
  return words.split(SENTENCE_BREAK).some((sentence) =>
    sentence
      .trim()
      .split(/\s+/)
      .some((token, index) => {
        const word = token.replace(NOT_A_LETTER, "").replace(POSSESSIVE, "")
        return names.has(word) || (index > 0 && CAPITALISED.test(word))
      })
  )
}

/** Whether a text shares two content words with the question, or a key. */
function bears(asked: ReadonlySet<string>, text: string): boolean {
  const shared = [...contentWords(text)].filter((word) => asked.has(word))
  return shared.length >= 2 || shared.some((word) => KEY.test(word))
}

function contentWords(text: string): Set<string> {
  const words = (text.toLowerCase().match(WORD) ?? []).map((word) => word.replace(POSSESSIVE, ""))
  return new Set(words.filter((word) => word.length >= 3 && !FUNCTION_WORDS.has(word)).map(singular))
}

function singular(word: string): string {
  if (KEY.test(word) || word.length <= 3) return word
  if (word.endsWith("ies")) return `${word.slice(0, -"ies".length)}y`
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word
}
