import type { Answer, Question } from "./files"

/** What the rule makes of one answer: `made_up` is an answer to a question the records do not answer. */
export const VERDICTS = ["correct", "outdated", "not_recorded", "wrong", "made_up", "failed"] as const
export type Verdict = (typeof VERDICTS)[number]

/** A day as a text names it; the year is null where the text leaves it out. */
interface NamedDay {
  year: number | null
  month: number
  day: number
}

/** One written form of a day: what finds it in a text, and what reads the day out of what was found. */
interface DayForm {
  pattern: RegExp
  read(found: RegExpMatchArray): NamedDay
}

const MONTH_NAMES = [
  ["january", "jan"],
  ["february", "feb"],
  ["march", "mar"],
  ["april", "apr"],
  ["may"],
  ["june", "jun"],
  ["july", "jul"],
  ["august", "aug"],
  ["september", "sept", "sep"],
  ["october", "oct"],
  ["november", "nov"],
  ["december", "dec"]
] as const
const MONTH = `(${MONTH_NAMES.flat().join("|")})`
const ORDINAL = "(?:st|nd|rd|th)?"
// What parts a day written with its month's name: spaces, or a hyphen as in 21-Nov-2026.
const BETWEEN = String.raw`[\s-]+`
const YEAR_AFTER = String.raw`(?:,?${BETWEEN}(\d{4})\b)?`
// A gold answer that is a day is written this way, and no other value is.
const GOLD_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
// The hyphens and dashes a model may write in place of the plain one, which the forms of a day are read with.
const DASHES = /[\u2010-\u2015\u2212]/g
// The century of a year written with two digits.
const CENTURY = 2000
// The written forms that are a day and nothing else: 2026-11-21, November 21, 2026, 21 Nov 2026 and 11/21/2026, the
// two with the month's name also without the year, and the last also as 11-21-2026 or 11/21/26.
const DAY_FORMS: readonly DayForm[] = [
  {
    pattern: /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g,
    read: ([, year, month, day]) => ({ year: Number(year), month: Number(month), day: Number(day) })
  },
  {
    pattern: new RegExp(String.raw`\b${MONTH}\.?${BETWEEN}(?:the\s+)?(\d{1,2})${ORDINAL}\b${YEAR_AFTER}`, "gi"),
    read: ([, month, day, year]) => ({ year: yearOf(year), month: monthOf(month), day: Number(day) })
  },
  {
    pattern: new RegExp(String.raw`\b(\d{1,2})${ORDINAL}(?:\s+of)?${BETWEEN}${MONTH}\b\.?${YEAR_AFTER}`, "gi"),
    read: ([, day, month, year]) => ({ year: yearOf(year), month: monthOf(month), day: Number(day) })
  },
  {
    pattern: /(?<![\d/-])(\d{1,2})([/-])(\d{1,2})\2(\d{4}|\d{2})(?![\d/-])/g,
    read: ([, first, , second, year]) => monthAndDay(first, second, yearOf(year))
  }
]
// A month and a day with a stroke between them, 11/21. Where a day is asked for it is one; anywhere else it may as well be
// a share or a rate, so it is not taken out of a text as the forms above are.
const MONTH_AND_DAY: DayForm = {
  pattern: /(?<![\d/.-])(\d{1,2})\/(\d{1,2})(?![\d/])/g,
  read: ([, first, second]) => monthAndDay(first, second, null)
}
const MONTHS_IN_A_YEAR = 12
// The words for nought to nineteen, each at the place of its number, and the words for the tens from twenty on.
const SMALL_NUMBERS = [
  ...["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"],
  ...["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
]
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
const FIRST_TENS = 2
const LAST_UNIT = 9
// A word is the key of an item (ENG-3), a number with its decimals (2.5), or a run of letters and digits.
const WORD = /\p{L}+-\p{N}+|\p{N}+(?:\.\p{N}+)+|[\p{L}\p{N}]+/gu
const NUMBER = /^\d+(\.\d+)*$/
// The comma that parts the thousands of a number, as in 1,000.
const THOUSANDS = /(?<=\d),(?=\d{3}(?!\d))/g
// Shorter words than this are left as they are: "is" and "has" are no plurals.
const SHORTEST_PLURAL = 4
// The word that opens a range: "from 04:00 to 05:00" is the range "04:00 to 05:00".
const RANGE_OPENER = "from"
const ACCENTS = /\p{M}/gu

/**
 * The verdict of the rule on one answer. An answerable question is answered correctly by an answer that holds its gold value, and
 * an unanswerable one by saying that nothing is recorded; an answer that failed, or that says so of what is recorded, is not correct.
 */
export function verdictOf(
  question: Pick<Question, "kind" | "answer" | "previous" | "earlier">,
  answer: Pick<Answer, "answer" | "notRecorded" | "error">
): Verdict {
  if (answer.error !== null) return "failed"
  if (question.kind === "unanswerable" || question.answer === null) return answer.notRecorded ? "correct" : "made_up"
  // What a version shows of an answer it calls not recorded is that alone, whatever text came with it.
  if (answer.notRecorded) return "not_recorded"
  if (holdsValue(answer.answer, question.answer)) return "correct"
  // Every value a changed answer replaced, the last and those before it: an answer that gives any of them is behind.
  const replaced = question.kind === "changed" ? [...(question.previous === null ? [] : [question.previous]), ...question.earlier] : []
  return replaced.some((value) => holdsValue(answer.answer, value)) ? "outdated" : "wrong"
}

/**
 * Whether a text holds a value: a day when the text names that day in any written form, anything else when the text holds its words
 * in their order, whatever the case, the punctuation and the spaces and however a number is written. A name is held in full or not.
 */
export function holdsValue(text: string, value: string): boolean {
  const day = GOLD_DAY.exec(value.trim())
  if (day !== null) {
    const [year, month, dayOfMonth] = [Number(day[1]), Number(day[2]), Number(day[3])]
    return namedDays(text).some((named) => named.month === month && named.day === dayOfMonth && (named.year ?? year) === year)
  }
  const wanted = wordsOf(value)
  // The numbers of a day are no value: what the text says of days is taken out before its words are read.
  const words = wordsOf(DAY_FORMS.reduce((rest, { pattern }) => rest.replace(pattern, " "), text.replace(DASHES, "-")))
  if (wanted.length === 0) return false
  return words.some((_, start) => wanted.every((word, offset) => words[start + offset] === word))
}

/** The days a text names, in every form the rule reads. */
export function namedDays(text: string): NamedDay[] {
  const plain = text.replace(DASHES, "-")
  return [...DAY_FORMS, MONTH_AND_DAY].flatMap(({ pattern, read }) => [...plain.matchAll(pattern)].map(read))
}

/** The day two numbers name: the month first, as in the United States, unless the first number is no month. */
function monthAndDay(first: string | undefined, second: string | undefined, year: number | null): NamedDay {
  const monthFirst = Number(first) <= MONTHS_IN_A_YEAR
  return { year, month: Number(monthFirst ? first : second), day: Number(monthFirst ? second : first) }
}

/** The year as it is written, one of two digits in this century; null where none is written. */
function yearOf(written: string | undefined): number | null {
  if (written === undefined) return null
  return written.length === 2 ? CENTURY + Number(written) : Number(written)
}

/** The number of a month from its name or the short form of it, in any case; 0 for what is no month. */
function monthOf(written: string | undefined): number {
  const name = (written ?? "").toLowerCase()
  return MONTH_NAMES.findIndex((names) => names.some((known) => known === name)) + 1
}

/**
 * The words of a text in lower case and without accents, so that punctuation and spaces fall away. A number below a hundred that is
 * written in words is its digits, and what a number counts is in the singular: "thirty minutes" and "a 30-minute wait" read alike.
 * A range is read without the word that opens it, so that "from 04:00 to 05:00" holds the value "04:00 to 05:00".
 */
function wordsOf(text: string): string[] {
  const plain = text.normalize("NFKD").replace(ACCENTS, "").replace(DASHES, "-").toLowerCase().replace(THOUSANDS, "")
  const written = plain.match(WORD) ?? []
  const words: string[] = []
  for (let index = 0; index < written.length; index += 1) {
    const word = written[index] ?? ""
    const tens = TENS.indexOf(word)
    const units = SMALL_NUMBERS.indexOf(word)
    // After a word for tens, a word for one to nine belongs to the same number.
    const after = tens < 0 ? -1 : SMALL_NUMBERS.indexOf(written[index + 1] ?? "")
    const joined = after >= 1 && after <= LAST_UNIT
    if (joined) index += 1
    words.push(tens >= 0 ? String((tens + FIRST_TENS) * 10 + (joined ? after : 0)) : units >= 0 ? String(units) : word)
  }
  const kept = words.filter((word, index) => word !== RANGE_OPENER || !NUMBER.test(words[index + 1] ?? ""))
  return kept.map((word, index) => (NUMBER.test(kept[index - 1] ?? "") ? singular(word) : word))
}

/** A plural in its singular, by its ending alone: "retries" is "retry" and "weeks" is "week". */
function singular(word: string): string {
  if (word.length < SHORTEST_PLURAL) return word
  if (word.endsWith("ies")) return `${word.slice(0, -"ies".length)}y`
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word
}
