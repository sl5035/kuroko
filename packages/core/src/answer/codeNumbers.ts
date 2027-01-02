// A number in numerals, with the signs that group its digits, and a decimal part. One joined to a word, as in UTF-16, is a name.
const NUMERAL = /(?<![\p{L}\p{N}_.]|\p{L}-)\d(?:[\d,_]*\d)?(?:\.\d+)?/gu
// A number of the code: a name or a version can hold one too, and it counts, since a line may name either.
const CODE_NUMERAL = /\d[\d_]*(?:\.\d+)?/g
// A product of numbers, as code writes 24 hours in milliseconds.
const PRODUCT = /\d[\d_]*(?:\.\d+)?(?:\s*\*\s*\d[\d_]*(?:\.\d+)?)+/g
const WORDS: Readonly<Record<string, number>> = {
  zero: 0,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  ninety: 90,
  hundred: 100,
  half: 0.5,
  twice: 2,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10
}
const NUMBER_WORD = new RegExp(`\\b(?:${Object.keys(WORDS).join("|")})\\b`, "gi")
// A word that counts only in front of what it counts: "the second time" does, "one second" is a unit.
const UNIT_SECOND = /(?:\d|\b(?:a|one|per|each|every|half|\w+-))\s*$/i
// A half that is a number halves what stands behind it: "half a second" does, "the first half" does not.
const HALVES = /^(?:-|\s+(?:an?|of|the)\b)/i
const MS = 1
const SECOND = 1_000 * MS
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const KILO = 1_024
// What the unit behind a number makes of it, in each measure code may keep it in.
const UNITS: readonly { unit: RegExp; factors: readonly number[] }[] = [
  { unit: /^(?:ms|milliseconds?)\b/i, factors: [0.001] },
  { unit: /^(?:s|secs?|seconds?)\b/i, factors: [SECOND] },
  { unit: /^(?:m|mins?|minutes?)\b/i, factors: [60, MINUTE] },
  { unit: /^(?:h|hrs?|hours?)\b/i, factors: [60, 3_600, HOUR, 1 / 24] },
  { unit: /^days?\b/i, factors: [24, 1_440, 86_400, DAY] },
  { unit: /^weeks?\b/i, factors: [7, 168, 7 * DAY] },
  { unit: /^(?:kb|kib|kilobytes?|k)\b/i, factors: [1_000, KILO] },
  { unit: /^(?:mb|mib|megabytes?|million)\b/i, factors: [1e6, KILO ** 2] },
  { unit: /^(?:gb|gib|gigabytes?|billion)\b/i, factors: [1e9, KILO ** 3] },
  { unit: /^thousand\b/i, factors: [1_000] },
  { unit: /^khz\b/i, factors: [1_000] },
  { unit: /^(?:%|percent\b)/i, factors: [0.01] },
  { unit: /^cents?\b/i, factors: [0.01] }
]
// The rest of a list behind one of its numbers, whose unit stands behind its last: 1, 2, 5 and 10 seconds.
const LIST_REST = /^(?:\s*(?:,\s*(?:and|or)?|and|or|to|[-–])\s*\d(?:[\d,_]*\d)?(?:\.\d+)?)+(?=[\s%-])/u
// Turning a unit can leave a number off by a rounding, and by no more.
const CLOSE = 1e-9

/**
 * Whether every number a line says stands in the code it cites, as code writes one: 24 hours as 86_400_000 or 24 * 60 * 60 * 1000,
 * 50 MB as 52_428_800, 70% as 0.7.
 */
export function numbersHold(line: string, sources: readonly string[]): boolean {
  const written = sources.flatMap(numbersOfCode)
  return numbersOfLine(line).every((candidates) =>
    candidates.some((candidate) => written.some((number) => Math.abs(number - candidate) <= Math.abs(candidate) * CLOSE))
  )
}

/** Each number of a line, as every value code may hold it as. */
function numbersOfLine(line: string): number[][] {
  const numerals = [...line.matchAll(NUMERAL)].map(({ 0: text, index }) => ({ value: valueOf(text), end: index + text.length }))
  const inWords = [...line.matchAll(NUMBER_WORD)].flatMap(({ 0: word, index }) => {
    const name = word.toLowerCase()
    const end = index + word.length
    if (name === "second" && UNIT_SECOND.test(line.slice(0, index))) return []
    if (name === "half" && !HALVES.test(line.slice(end))) return []
    return [{ value: WORDS[name] ?? 0, end }]
  })
  return [...numerals, ...inWords].flatMap(({ value, end }) => {
    const behind = line
      .slice(end)
      .replace(LIST_REST, "")
      .replace(/^[\s-]+/, "")
    const factors = UNITS.find(({ unit }) => unit.test(behind))?.factors ?? []
    // One of something is no value of the code's, in a numeral as in the word for it.
    return value === 1 && factors.length === 0 ? [] : [[value, ...factors.map((factor) => value * factor)]]
  })
}

function numbersOfCode(source: string): number[] {
  const products = (source.match(PRODUCT) ?? []).map((product) => product.split("*").reduce((so, part) => so * valueOf(part), 1))
  const words = (source.match(NUMBER_WORD) ?? []).map((word) => WORDS[word.toLowerCase()] ?? 0)
  return [...(source.match(CODE_NUMERAL) ?? []).map(valueOf), ...products, ...words]
}

function valueOf(text: string): number {
  return Number(text.replace(/[,_\s]/g, ""))
}
