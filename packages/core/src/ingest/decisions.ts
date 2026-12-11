import { numbersOf } from "../index/words"
import { decisionSentenceKeyOf, topicIdOf, type StatementPlace } from "../ledger/ids"
import { locateQuote, quoteFinder } from "../ledger/quote"
import type { Clock } from "../platform/clock"
import { foldName } from "../store/aliases"
import type { Db } from "../store/database"
import { storedVersion, versionsBefore } from "../store/events"
import type { ExtractContext } from "./extractContext"
import type { ExtractReply, SpeechAct } from "./extractPrompt"

/** The speech acts whose decisions are stored and may found a topic: the group settles a question, or a text says how it stands. */
export const DECIDING_ACTS = ["states", "decides"] as const satisfies readonly SpeechAct[]
/** Words that make a decision more than its value, a negation or a condition: words that hold one are compared as a sentence. */
export const QUALIFIERS: ReadonlySet<string> = new Set([
  "not",
  "no",
  "never",
  "cannot",
  "without",
  "instead",
  "neither",
  "nor",
  "except",
  "unless",
  "if"
])
/** How many of its object's earlier stored versions are read for the first statement of a decision. */
export const MOST_VERSIONS_BACK = 100

/** A written decision's place, with the time of the version it was read in. */
export interface StatedPlace extends StatementPlace {
  at: string
}

// The numbers in words code compares, each at the index of its value: past twelve, words say more often than they count.
const SMALL_NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
const UNITS_OF_TIME = ["second", "minute", "hour", "day", "week", "fortnight", "month", "quarter", "year"]
// A number beside one of these is a day, a time or a span, which says more than a value code could compare.
const TIME_WORDS: ReadonlySet<string> = new Set([
  ...[...MONTHS, ...WEEKDAYS].flatMap((name) => [name, name.slice(0, 3)]),
  "sept",
  ...UNITS_OF_TIME.flatMap((unit) => [unit, `${unit}s`])
])
const WORD = /[\p{L}\p{N}]+/gu
const NEGATED = /n['’]t(?![\p{L}\p{N}])/iu
const DIGITS = /^[0-9]+(?:[.,:/-][0-9]+)*$/
// A comma between groups of three digits, as in 1,000.
const GROUPING = /(?<=[0-9]),(?=[0-9]{3}(?![0-9]))/g
// What may open or close a word without being part of it: quote marks, brackets, and the stops after it.
const AROUND_WORD = /^[("'“‘[]+|[)"'”’\].,;:!?]+$/gu
const QUOTED_RUN = /"([^"]*)"|“([^”]*)”|`([^`]*)`/g
const MOST_CHOICE_WORDS = 6

/**
 * What code compares of a decision's words: `number:` or `choice:` and the value where they hold exactly one and no qualifier, else a
 * sentence's key.
 */
export function decisionKey(text: string): { key: string; typed: boolean } {
  const words = (text.match(WORD) ?? []).map((word) => word.toLowerCase())
  const qualified = NEGATED.test(text) || words.some((word) => QUALIFIERS.has(word) || TIME_WORDS.has(word))
  const numbers = numbersOf(text)
  const [number] = numbers
  const value = number === undefined || numbers.length > 1 || qualified ? undefined : bareValue(text, number)
  if (value !== undefined) return { key: `number:${value}`, typed: true }
  const runs = Array.from(text.matchAll(QUOTED_RUN), (match) => match[1] ?? match[2] ?? match[3] ?? "")
  const [run] = runs
  const runWords = run?.match(WORD)?.length ?? 0
  if (run !== undefined && runs.length === 1 && numbers.length === 0 && !qualified && runWords >= 1 && runWords <= MOST_CHOICE_WORDS) {
    return { key: `choice:${foldName(run)}`, typed: true }
  }
  return { key: decisionSentenceKeyOf(text), typed: false }
}

/**
 * The digits of a number written in digits or as a word up to twelve that stands as a word of its own, as 3 does and 3rd, ENG-101, -3
 * and 3% do not: a letter or a sign joined to it says more than its value. Undefined for any other.
 */
function bareValue(text: string, number: string): string | undefined {
  if (!text.split(/\s+/).some((word) => word.replace(AROUND_WORD, "").toLowerCase() === number)) return undefined
  if (DIGITS.test(number)) return number.replace(GROUPING, "")
  const small = SMALL_NUMBERS.indexOf(number)
  return small === -1 ? undefined : String(small)
}

/** The places of the written decisions a reply lists, by `DECIDING_ACTS`, whose quote stands once in its line: read before any check. */
export function writtenDecisionPlaces(reply: ExtractReply, context: ExtractContext): StatedPlace[] {
  const { accountId, source } = context.unit
  return reply.claims.flatMap((statement) => {
    const line = context.lines.find(({ n }) => n === statement.line)
    const deciding = DECIDING_ACTS.some((act) => act === statement.speech_act)
    if (statement.predicate !== "decision" || !deciding || line === undefined || line.spoken) return []
    const found = locateQuote(line.text, statement.quote)
    if (found.found !== "once") return []
    const { objectId, eventSeq, offset, at } = line
    return [{ accountId, source, objectId, eventSeq, quoteStart: offset + found.start, quoteEnd: offset + found.end, at }]
  })
}

/**
 * When each place's object first stated what it holds there, by `topicIdOf(place)`: the time of the oldest of its stored versions, in
 * an unbroken run back from the one read, that still holds it, passing over an absence and reading at most MOST_VERSIONS_BACK; the
 * place's own time where none does. Each object's versions are read in two statements and folded once each, newest first, with a turn
 * of the event loop after each, until every place's walk has ended.
 */
export async function firstStatedTimes(
  seams: { db: Db; clock: Pick<Clock, "turn"> },
  places: readonly StatedPlace[],
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const times = new Map<string, string>()
  for (const group of byVersion(places)) {
    for (const [placeId, time] of await firstStatedInVersion(seams, group, signal)) times.set(placeId, time)
  }
  return times
}

/** The places grouped by the stored version they stand in, in the order met. */
function byVersion(places: readonly StatedPlace[]): StatedPlace[][] {
  const groups = new Map<string, StatedPlace[]>()
  for (const place of places) {
    const version = JSON.stringify([place.accountId, place.source, place.objectId, place.eventSeq])
    groups.set(version, [...(groups.get(version) ?? []), place])
  }
  return [...groups.values()]
}

/** The first-stated time of each place of one stored version, by its topic's id. */
async function firstStatedInVersion(
  seams: { db: Db; clock: Pick<Clock, "turn"> },
  group: readonly StatedPlace[],
  signal: AbortSignal | undefined
): Promise<[string, string][]> {
  const [first] = group
  if (first === undefined) return []
  const own = storedVersion(seams.db, first.eventSeq)
  if (own === undefined || own.text === null) return group.map((place) => [topicIdOf(place), place.at])
  const ownText = own.text
  const walks = group.map((place) => ({ place, said: ownText.slice(place.quoteStart, place.quoteEnd), oldest: place.at, walking: true }))
  for (const version of [own, ...versionsBefore(seams.db, first, first.eventSeq, MOST_VERSIONS_BACK)]) {
    if (version.op === "absent") continue
    if (version.op === "tombstone" || version.text === null) break
    // Folded once for every place still walking: a whole version folded for each would hold the event loop for each.
    const find = quoteFinder(version.text)
    for (const walk of walks.filter(({ walking }) => walking)) {
      if (find(walk.said).found === "none") walk.walking = false
      else walk.oldest = version.occurredAt
    }
    await seams.clock.turn()
    signal?.throwIfAborted()
    if (walks.every(({ walking }) => !walking)) break
  }
  return walks.map(({ place, oldest }) => [topicIdOf(place), oldest])
}
