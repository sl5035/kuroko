import { UNSEEN } from "../index/words"

// live/ takes the marks from here: it may import the answer engine, and never the search layer.
export { UNSEEN }

/** The words a reply opens with when it holds no answer, or holds the sides of a conflict in place of one. */
export const REPLY_WORDS = ["NOT_RECORDED", "CONFLICT", "NEEDS_DEEP", "NEEDS_CODE"] as const
export type ReplyWord = (typeof REPLY_WORDS)[number]

/** A headline, which can be of several lines in an answer from code, and the lines under it, or a side of a conflict. */
export type LineKind = "headline" | "bullet" | "side"

/** One line of a reply, read apart: what it says, and what it says it rests on. */
export interface ReplyLine {
  kind: LineKind
  /** What the line says, on one line, without the dash that opens it and without its citation marks. */
  text: string
  /** The numbers of the excerpts it cites, each once, in the order it first cites them. */
  excerpts: number[]
  /** Whether it cites the screen. */
  screen: boolean
  /** Whether it cites the model's general knowledge, which no source of the team's holds. */
  general: boolean
  /** Whether it cites what was said in the meeting the question was asked in. */
  meeting: boolean
}

/** What a reader completes: a line of the reply, or one of the words where a line holds it. */
export type ReplyPart = { type: "word"; word: ReplyWord } | { type: "line"; line: ReplyLine }

/** Reads a reply as it arrives. */
export interface ReplyReader {
  /** Takes the next piece of the reply and returns what it completed, in order. */
  feed(piece: string): ReplyPart[]
  /** Ends the reply, which completes its last line. Not for a reply that was cut off: half a line is no line. */
  end(): ReplyPart[]
}

// A headline and two lines under it, or the sides of a conflict: what a reply holds beyond that is not read.
const MAX_LINES = 3
// A citation of an excerpt, the screen, general knowledge or the meeting, with the blanks before it.
const MARK = /\s*\[(?:E(\d+)|([SGM]))\]/g
const DASHES = /^(?:-\s+)+/
const SAYS_SOMETHING = /[\p{L}\p{N}]/u
// What parts a line into its runs of capital letters and underscores: one of the words is such a run.
const NOT_OF_A_WORD = /[^A-Z_]+/
// The words that say a reply holds no answer: read wherever they stand in a line, a reply can only say less.
const NO_ANSWER_WORDS = REPLY_WORDS.filter((word) => word !== "CONFLICT")
// CONFLICT with nothing beside it that says anything: no other letter, no numeral and no underscore.
const CONFLICT_ALONE = /^[^\p{L}\p{N}_]*CONFLICT[^\p{L}\p{N}_]*$/u

/** Whether a reply that opened with this word holds no answer, whatever stands below the word. */
export function saysNoAnswer(word: ReplyWord | undefined): boolean {
  return word !== undefined && word !== "CONFLICT"
}

/**
 * Builds the reader of one reply. A line is complete at its line break, whichever way the reply is cut into pieces. A line that
 * is read as one of the words is told as that word, never as a line of an answer: the reply opens with it when no line above it says anything.
 */
export function createReplyReader(): ReplyReader {
  let unfinished = ""
  let opened = false
  let word: ReplyWord | undefined
  let lines = 0

  function read(raw: string): ReplyPart[] {
    // The checks have to read a line as its reader will: on one line, and without anything that cannot be seen.
    const written = raw.replace(UNSEEN, "").replace(/\s+/g, " ").trim()
    if (written === "" || saysNoAnswer(word) || lines === MAX_LINES) return []
    const line = lineOf(written, word === "CONFLICT" ? "side" : lines === 0 ? "headline" : "bullet")
    const held = wordIn(written, line.text)
    if (held !== undefined) {
      if (!opened) word = held
      opened = true
      return [{ type: "word", word: held }]
    }
    // A rule, a code fence, citation marks alone or a dash with nothing after it say nothing: such a line opens no reply.
    if (!SAYS_SOMETHING.test(line.text)) return []
    opened = true
    lines += 1
    return [{ type: "line", line }]
  }

  return {
    feed(piece) {
      const ended = `${unfinished}${piece}`.split("\n")
      unfinished = ended.pop() ?? ""
      return ended.flatMap(read)
    },
    end() {
      const last = unfinished
      unfinished = ""
      return read(last)
    }
  }
}

/**
 * The word a line is read as, given what it says without its marks. A model that adds to a word that holds no answer has still said it.
 * CONFLICT is plain English that git writes in capitals, and makes sides of the lines below it: it is the word only where it stands alone.
 */
function wordIn(written: string, said: string): ReplyWord | undefined {
  const capitals = written.split(NOT_OF_A_WORD)
  return NO_ANSWER_WORDS.find((word) => capitals.includes(word)) ?? (CONFLICT_ALONE.test(said) ? "CONFLICT" : undefined)
}

/**
 * Reads one line apart: what it says without the dashes that open it and without its citation marks, and what those marks
 * cite. The text it hands back holds no mark and opens with no dash, so a line stored with its marks reads back as itself.
 */
export function lineOf(written: string, kind: LineKind): ReplyLine {
  const excerpts: number[] = []
  const marks = new Set<string>()
  let text = written
  let marked: string
  // Taking a mark out can leave another where it stood, as in [[E1]E3]: the text is read until it holds none.
  do {
    marked = text
    text = marked.replace(MARK, (_mark: string, digits: string | undefined, letter: string | undefined) => {
      if (letter !== undefined) marks.add(letter)
      else if (!excerpts.includes(Number(digits))) excerpts.push(Number(digits))
      return ""
    })
  } while (text !== marked)
  const cited = { screen: marks.has("S"), general: marks.has("G"), meeting: marks.has("M") }
  return { kind, text: text.trim().replace(DASHES, ""), excerpts, ...cited }
}
