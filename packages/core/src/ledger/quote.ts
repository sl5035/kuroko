/** Where a quote stands in the text it was copied from: once, as a span of the text itself, twice or more, or nowhere. */
export type QuoteSpan = { found: "once"; start: number; end: number } | { found: "twice" } | { found: "none" }

// The kinds of quote marks, apostrophes, dashes and ellipses a model writes for one another.
const FOLDS: readonly (readonly [RegExp, string])[] = [
  [/[‘’‚′]/g, "'"],
  [/[“”„″]/g, '"'],
  [/[‐-―−]/g, "-"],
  [/…/g, "..."]
]
// What takes no room on a line, as a line shown to a model loses it: a format character, and a control character that is no blank.
const UNSEEN = /^(?:\p{Cf}|(?!\s)\p{Cc})$/u
// What may stand around a quote without being part of it: quote marks, a final stop, spaces. The run at the end is matched only from
// its start, since a pattern tried at each mark of a long run costs time in the square of its length.
const AROUND = /^["'.\s]+|(?<!["'.\s])["'.\s]+$/g
const WORDLIKE = /^[\p{L}\p{N}\p{M}]$/u
// Scripts written without spaces between words, where a quote may begin or end beside any letter.
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u
const DIGIT = /^\p{Nd}$/u

/**
 * Finds a model's quote in the text it was copied from, both folded alike (compatibility forms, case, quote marks, dashes, spacing, marks
 * that take no room) and standing only on the edges of words and numbers, as a span of the text as it is, [start, end) in UTF-16 units.
 */
export function locateQuote(text: string, quote: string): QuoteSpan {
  return quoteFinder(text)(quote)
}

/** Folds a text once for many quotes: `quoteFinder(text)(quote)` is `locateQuote(text, quote)`. */
export function quoteFinder(text: string): (quote: string) => QuoteSpan {
  const source = folded(text)
  return (quote) => {
    const wanted = folded(quote).folded.replace(AROUND, "")
    if (wanted.length === 0) return { found: "none" }
    const found: number[] = []
    for (let at = source.folded.indexOf(wanted); at !== -1 && found.length < 2; at = source.folded.indexOf(wanted, at + 1)) {
      if (edge(source, at) && edge(source, at + wanted.length)) found.push(at)
    }
    const [at] = found
    if (at === undefined) return { found: "none" }
    if (found.length > 1) return { found: "twice" }
    const start = source.origin[at] ?? 0
    const last = source.origin[at + wanted.length - 1] ?? start
    return { found: "once", start, end: last + String.fromCodePoint(text.codePointAt(last) ?? 0).length }
  }
}

/** The text folded, with the place in the text that each unit of the folded one came from. */
function folded(text: string): { folded: string; origin: number[] } {
  let out = ""
  const origin: number[] = []
  let afterSpace = true
  for (let index = 0; index < text.length;) {
    const point = String.fromCodePoint(text.codePointAt(index) ?? 0)
    index += point.length
    if (UNSEEN.test(point)) continue
    // Before NFKC, which splits a double prime into two primes, and after it, which makes a small em dash an em dash.
    const piece = marks(marks(point).normalize("NFKC").toLowerCase())
    if (/^\s+$/u.test(piece)) {
      if (!afterSpace) {
        out += " "
        origin.push(index - point.length)
      }
      afterSpace = true
    } else {
      out += piece
      for (let unit = 0; unit < piece.length; unit += 1) origin.push(index - point.length)
      afterSpace = false
    }
  }
  return { folded: out.trimEnd(), origin }
}

function marks(text: string): string {
  return FOLDS.reduce((out, [from, to]) => out.replace(from, to), text)
}

/** Whether a match may begin or end at an index of the folded text: not inside a character of the text, a word, or a number such as 3.5. */
function edge({ folded: text, origin }: { folded: string; origin: number[] }, at: number): boolean {
  // NFKC writes some characters as several units, a half as 1, a fraction slash and 2: no quote begins or ends inside one.
  if (at > 0 && at < text.length && origin[at] === origin[at - 1]) return false
  const before = [...text.slice(Math.max(0, at - 2), at)].pop()
  const after = at < text.length ? String.fromCodePoint(text.codePointAt(at) ?? 0) : undefined
  if (before === undefined || after === undefined) return true
  if (WORDLIKE.test(before) && WORDLIKE.test(after)) return UNSPACED.test(before) || UNSPACED.test(after)
  // A point, a comma, a colon, a slash or a hyphen between two digits is inside a number: 3.5, 1,500, 10:30, 2/3, 2026-11-13.
  if (DIGIT.test(before) && /^[.,:/-]$/.test(after)) return !DIGIT.test(text[at + 1] ?? "")
  if (/^[.,:/-]$/.test(before) && DIGIT.test(after)) return !DIGIT.test(text[at - 2] ?? "")
  return true
}
