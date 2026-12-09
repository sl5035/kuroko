import { namedKeys } from "../index/keyword"
import type { EvidencePack } from "./evidence"
import type { ReplyLine } from "./parse"

/** The checks a line has to pass before it is handed on, in the order they are made. */
export const CHECK_NAMES = ["citation", "number", "name", "link"] as const
export type CheckName = (typeof CHECK_NAMES)[number]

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
const LINKS: readonly RegExp[] = [
  // An address with its scheme, and the two kinds a renderer links without one.
  /[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\./i,
  /\bmailto:/i,
  // An address that reads as one without its scheme: it opens with two slashes, is a mail address, or is a host with a path.
  // Each is found from its sign, looking back: begun at the host, the search of a long word would start again at every letter.
  /(?<![:/\p{L}\p{N}])\/\/[\p{L}\p{N}]/u,
  /(?<=[\p{L}\p{N}._%+-])@[\p{L}\p{N}.-]+\.\p{L}{2,}/u,
  /(?<=[\p{L}\p{N}-]\.\p{L}{2,})\//u,
  // A host alone, under a suffix most addresses end in. In small letters only: asp.net is an address, ASP.NET a product.
  /(?<=[\p{L}\p{N}-])\.(?:com|org|net|edu|gov|io|ai|co)(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/u,
  // Markdown's link and image, its reference to one, and its definition of one.
  /\]\(|\]\[|\]:/,
  // An address in angle brackets, or a tag.
  /<[a-z/!]/i
]

/**
 * The first check a line fails, or undefined for a line that may be handed on. `screen` says whether an image of the
 * user's screen went to the model: only then may a line cite it. The checks compare words: what a line means, none can see.
 */
export function failedCheck(line: ReplyLine, pack: EvidencePack, screen: boolean): CheckName | undefined {
  const cited = line.excerpts.flatMap((n) => pack.excerpts[n - 1] ?? [])
  const citesNothing = line.excerpts.length === 0 && !line.screen
  if (citesNothing || cited.length < line.excerpts.length || (line.screen && !screen)) return "citation"
  // Code cannot read the image, so a line that rests on the screen alone has nothing its names and numbers could be held against.
  if (cited.length > 0) {
    const sources = cited.map((excerpt) => `${excerpt.label}\n${excerpt.text}`)
    const failed = failedWords(line.text, sources)
    if (failed !== undefined) return failed
  }
  return LINKS.some((pattern) => pattern.test(line.text)) ? "link" : undefined
}

/** The first of the two word checks a text fails against the sources, numbers before names; undefined when the sources hold them all. */
export function failedWords(text: string, sources: readonly string[]): Extract<CheckName, "number" | "name"> | undefined {
  if (!numbersAppear(text, sources)) return "number"
  return namesAppear(text, sources) ? undefined : "name"
}

/** Whether every number in the text is a number of one of the sources, written there as the text writes it. */
function numbersAppear(text: string, sources: readonly string[]): boolean {
  const written = new Set(sources.flatMap(numbersIn))
  return numbersIn(text).every((number) => written.has(number))
}

/**
 * The numbers a text writes, each whole: in numerals, and in words across the blank or the hyphen between them. So
 * "twenty-five" is one number, and neither "twenty" nor "five" is a number of a text that writes it.
 */
function numbersIn(text: string): string[] {
  const counts = (word: string): boolean => word === "one" || NUMBER_WORDS.has(word) || ROMAN.test(word)
  const inWords = runsOf(text, (word) => counts(word.toLowerCase()), [" ", "-"]).filter((run) => run !== "one")
  return [...(text.match(NUMBER) ?? []), ...inWords]
}

/** Whether every proper name in the text is in one of the sources word for word, and every key in one of them as a key. */
function namesAppear(text: string, sources: readonly string[]): boolean {
  const said = sources.map((source) => ` ${wordsOf(source).join(" ")} `)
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

function keysOf(text: string): string[] {
  return namedKeys(text).map((key) => key.toLowerCase())
}
