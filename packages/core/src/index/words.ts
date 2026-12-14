import { namedKeys } from "./keyword"

/**
 * What takes no room on a line: a format character such as a zero-width space, and a control character that is no blank.
 * The zero-width no-break space is a format character too, though JavaScript counts it among the blanks.
 */
export const UNSEEN = /\p{Cf}|(?!\s)\p{Cc}/gu

/** The two checks of a text's words against its sources. */
export type WordCheck = "number" | "name"

// A number as it is written: numerals of any kind, through the signs that join them into one number. A date, a time and
// a decimal are each one, as 2026-10-10, 09:45 and 1,000.5 are, and none of their parts is a number by itself.
const NUMBER = /\p{N}+(?:[.,:/-]\p{N}+)*/gu
// Numbers written as words. The ordinals are left out, and "one" is a number only beside another of these words, as in
// "one hundred": an ordinal and a "one" that stands alone say something else more often than they count.
const NUMBER_WORDS: ReadonlySet<string> = new Set(
  `zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen
   twenty thirty forty fifty sixty seventy eighty ninety hundred hundreds thousand thousands million millions billion billions
   half dozen dozens twice`.split(/\s+/)
)
// A Roman numeral of two letters or more among i, v and x: a single one of them is a word or a sign far more often.
const ROMAN = /^(?=[ivx]{2,}$)x{0,3}(?:ix|iv|v?i{0,3})$/
const WORD = /[\p{L}\p{N}]+/gu
// The parts a word is written of: its digits, a run of capitals before the small letters that end it, as in PRs and QAed,
// and each word of camel case.
const PART = /\p{N}+|\p{Lu}?\p{Ll}+|\p{Lu}+|\p{L}+/gu
const CAPITALISED = /^\p{Lu}/u
// What lies between the last word of one sentence and the first word of the next.
const SENTENCE_BREAK = /[.!?]\S*\s/
// Words that name nothing and take a capital only where a sentence opens with them: articles, pronouns, prepositions,
// conjunctions, auxiliaries, and the adverbs and verbs a line most often begins with. Not will, may or can: they are names too.
const OPENERS: ReadonlySet<string> = new Set(
  `a an the this that these those all another any both each either every few many more most much neither no none one other
   several some such he her his i it its my our she their them they we you your here there how what which who whose why
   whoever whatever anyone anything everyone everything nobody nothing someone something
   about above across after against along among around as at because before behind below besides between beyond by despite
   during except following for from in inside into like near of off on onto out outside over per prior regarding since
   starting through throughout to toward towards under unlike until up upon via with within without
   and but or nor so yet if unless although though while whereas when whenever where wherever whether once than
   are be been being did do does had has have is was were could might must should would cannot
   according actually additionally afterwards almost already also always apparently approximately based currently earlier
   effective even eventually exactly finally first formerly further furthermore generally given hence however initially
   instead just last lately later likely mainly maybe meanwhile moreover mostly nearly never not now often only originally
   otherwise overall partly perhaps possibly presumably previously probably recently reportedly roughly separately shortly
   similarly sometimes specifically still subsequently then therefore thus today tomorrow typically usually yes yesterday
   ask check note read see write`.split(/\s+/)
)

/** The first of the two word checks a text fails against the sources, numbers before names; undefined when the sources hold them all. */
export function failedWords(text: string, sources: readonly string[]): WordCheck | undefined {
  if (!numbersAppear(text, sources)) return "number"
  return namesAppear(text, sources) ? undefined : "name"
}

/** Whether every number in the text is a number of one of the sources, written there as the text writes it. */
function numbersAppear(text: string, sources: readonly string[]): boolean {
  const written = new Set(sources.flatMap(numbersOf))
  return numbersOf(text).every((number) => written.has(number))
}

/**
 * The numbers a text writes, each whole: in numerals, and in words across the blank or the hyphen between them. So
 * "twenty-five" is one number, and neither "twenty" nor "five" is a number of a text that writes it.
 */
export function numbersOf(text: string): string[] {
  const counts = (word: string): boolean => word === "one" || NUMBER_WORDS.has(word) || ROMAN.test(word)
  const inWords = runsOf(text, (word) => counts(word.toLowerCase()), [" ", "-"]).filter((run) => run !== "one")
  return [...(text.match(NUMBER) ?? []), ...inWords]
}

/**
 * Whether every proper name in the text is in one of the sources word for word, and every key in one of them as a key. A source's
 * word stands for its parts too: a line writes the ERP that a source wrote as Sync2ERP, and the PR of its PRs.
 */
function namesAppear(text: string, sources: readonly string[]): boolean {
  const said = sources.flatMap((source) => [` ${wordsOf(source).join(" ")} `, ` ${partsOf(source).join(" ")} `])
  const keys = new Set(sources.flatMap(keysOf))
  return properNames(text).every((name) => said.some((words) => words.includes(` ${name} `))) && keysOf(text).every((key) => keys.has(key))
}

/**
 * The runs of capitalised words in a text, across the single space between them. A sentence's first word is capitalised
 * whatever it is: it is in a run all the same, unless it is one of the words that name nothing.
 */
function properNames(text: string): string[] {
  return runsOf(text, (word, opensSentence) => CAPITALISED.test(word) && !(opensSentence && OPENERS.has(word.toLowerCase())), [" "])
}

/**
 * The runs of the words that `taken` takes, each in lower case with one space between its words. A run goes on only from
 * one such word to the next, across one of the `joins`.
 */
function runsOf(text: string, taken: (word: string, opensSentence: boolean) => boolean, joins: readonly string[]): string[] {
  const runs: string[] = []
  let run: string[] = []
  let previousEnd = 0
  for (const { 0: word, index } of text.matchAll(WORD)) {
    const gap = text.slice(previousEnd, index)
    const takes = taken(word, previousEnd === 0 || SENTENCE_BREAK.test(gap))
    if (run.length > 0 && !(takes && joins.includes(gap))) {
      runs.push(run.join(" "))
      run = []
    }
    if (takes) run.push(word.toLowerCase())
    previousEnd = index + word.length
  }
  return run.length > 0 ? [...runs, run.join(" ")] : runs
}

/**
 * Whether one of the sources says each value's words in their order, whatever their letters: the check of names takes only
 * a run of capitalised words, and a value can be a login or a state in small letters.
 */
export function valuesAppear(values: readonly string[], sources: readonly string[]): boolean {
  const said = sources.map((source) => ` ${wordsOf(source).join(" ")} `)
  return values.every((value) => {
    const words = wordsOf(value)
    return words.length > 0 && said.some((source) => source.includes(` ${words.join(" ")} `))
  })
}

function wordsOf(text: string): string[] {
  return (text.match(WORD) ?? []).map((word) => word.toLowerCase())
}

function partsOf(text: string): string[] {
  return (text.match(WORD) ?? []).flatMap((word) => word.match(PART) ?? []).map((part) => part.toLowerCase())
}

function keysOf(text: string): string[] {
  return namedKeys(text).map((key) => key.toLowerCase())
}
