import type { ExtractionDropReason } from "@kuroko/protocol"
import { failedWords, UNSEEN } from "../index/words"
import type { DateReading } from "../ledger/dates"
import { extractedClaimIdOf } from "../ledger/ids"
import { TIERS, type Predicate, type Tier } from "../ledger/predicates"
import { locateQuote } from "../ledger/quote"
import { foldName } from "../store/aliases"
import type { NewClaim, ValueKind } from "../store/claims"
import type { DecisionEntry, ExtractContext, ExtractLine, FactEntry, ItemEntry, PersonEntry } from "./extractContext"
import type { ExtractedStatement, ExtractReply } from "./extractPrompt"

/** The fewest characters a quote may span in its line. */
export const MIN_QUOTE_CHARS = 8
/** The most words of a question a decision with no known item may be about. */
export const MOST_TOPIC_WORDS = 12

/** A state an item's own record has given it. */
export interface RecordedState {
  key: string
  name: string
  category: string | null
}

/** What the checks read of the store, handed in so that they stay plain code. */
export interface StatementLookups {
  /** The person a name names, by the lookup of names: undefined unless it names exactly one person and nothing else. */
  personNamed(name: string): string | undefined
  /** The name a person is called by now. */
  personName(principalId: string): string | null
  /** The person an identity is now: how a line's writer is told from the people handed out. */
  principalOf(identityId: string): string | undefined
  /** The identity a person has in an item's own account and source, where exactly one. */
  identityIn(principalId: string, item: ItemEntry): string | undefined
  /** The states the item's own record has given it, each once. */
  statesOf(item: ItemEntry): RecordedState[]
  /** What code reads of a date phrase said at a time (`resolveDatePhrase`, looking ahead). */
  readDate(phrase: string, at: string): DateReading
}

/** What a statement that passed every check says, as code read it. */
export interface PassedStatement {
  line: number
  /** In the line's text, as `locateQuote` found it once. */
  quote: { start: number; end: number }
  speechAct: "states" | "decides" | "commits" | "reports"
  /** An item it is about, a decision on record whose question it decides, or the question of a decision new to the reading. */
  subject: { item: ItemEntry } | { decision: DecisionEntry } | { question: string }
  predicate: Predicate
  value: {
    kind: ValueKind
    key: string
    /** What the claim stores for a person to read: for an owner, only words of the quote. */
    text: string
    category: string | null
    /** What a developer's call is told: the person's name now, the status's category, the day, the decision's sentence. */
    shown: string
  }
  /** The open fact the words say is no longer so, when the model named one of the same item and predicate: a hint, never acted on. */
  replaces: FactEntry | null
  tier: Tier
}

export interface CheckedReply {
  passed: PassedStatement[]
  dropped: Record<ExtractionDropReason, number>
}

/** The predicates whose statements become claims of the item they name: a decision becomes one of its topic, in `planDecisions`. */
export const STORED_PREDICATES = ["owner", "status", "due_date"] as const satisfies readonly Predicate[]

type Value = PassedStatement["value"]

/** A span of a text, [start, end) in UTF-16 units. */
interface Span {
  start: number
  end: number
}

/** One word of a text folded as names are, with its span in the text. */
interface FoldedWord extends Span {
  word: string
}

/** The line a statement stands in, and its quote's words as the line writes them. */
interface Said {
  line: ExtractLine
  quoted: string
}

// The subject of a decision on a question no item handed out covers.
const NEW_SUBJECT = "new"
// The words a status may be said in, folded: the six the instructions list, and the others teams write for them.
const STATUS_WORDS: ReadonlySet<string> = new Set([
  "not started",
  "to do",
  "todo",
  "in progress",
  "in review",
  "blocked",
  "done",
  "shipped",
  "merged",
  "landed",
  "finished",
  "cancelled",
  "canceled"
])
// Words for work that ended or was given up: where no state of the item bears the word, its one state of that category is meant.
const CATEGORY_WORDS: ReadonlyMap<string, string> = new Map([
  ["done", "done"],
  ["shipped", "done"],
  ["merged", "done"],
  ["landed", "done"],
  ["finished", "done"],
  ["cancelled", "canceled"],
  ["canceled", "canceled"]
])
// A word as the lookup of names reads one: letters, digits, marks and `#`, through the marks that take no room on a line.
const WORD = /(?:[\p{L}\p{N}\p{M}#]|\p{Cf}|(?!\s)\p{Cc})+/gu
// A word of a question counts where it holds a letter or a digit.
const COUNTED_WORD = /[\p{L}\p{N}]/u

/**
 * Holds every statement of a reply to the eight checks, in the reply's order; each one dropped is counted under the first it fails, and
 * one that says what an earlier one of the reply said (its line, quote, subject, predicate and value) under `duplicate`.
 */
export function checkStatements(reply: ExtractReply, context: ExtractContext, lookups: StatementLookups): CheckedReply {
  const passed: PassedStatement[] = []
  const dropped: Record<ExtractionDropReason, number> = {
    not_a_line: 0,
    quote: 0,
    speech_act: 0,
    subject: 0,
    owner: 0,
    due_date: 0,
    decision_words: 0,
    status: 0,
    duplicate: 0
  }
  const sayings = new Set<string>()
  for (const statement of reply.claims) {
    const checked = checkStatement(statement, context, lookups)
    if (typeof checked === "string") {
      dropped[checked] += 1
      continue
    }
    const saying = sayingOf(checked)
    if (sayings.has(saying)) {
      dropped.duplicate += 1
      continue
    }
    sayings.add(saying)
    passed.push(checked)
  }
  return { passed, dropped }
}

/** The claims of the statements that passed, of the predicates stored, in their order. */
export function claimsOf(passed: readonly PassedStatement[], context: ExtractContext, derivationId: string): NewClaim[] {
  const { accountId, source, unitKey } = context.unit
  return passed.flatMap(({ line: n, quote, speechAct, subject, predicate, value, tier }) => {
    const line = context.lines.find((each) => each.n === n)
    if (line === undefined || !("item" in subject) || !STORED_PREDICATES.some((stored) => stored === predicate)) return []
    // A document's line is one of its paragraphs: the claim's span is in the whole text of the version it was read from.
    const span = { start: line.offset + quote.start, end: line.offset + quote.end }
    const key = { subjectId: subject.item.entityId, predicate, valueKey: value.key, effectiveFrom: line.at }
    const object = { accountId, source, objectId: line.objectId }
    const claim: NewClaim = {
      id: extractedClaimIdOf({ ...object, ...key, unitKey, quoteStart: span.start, quoteEnd: span.end }),
      ...object,
      ...key,
      eventSeq: line.eventSeq,
      ordinal: span.start,
      op: "set",
      valueKind: value.kind,
      valueText: value.text,
      valueCategory: value.category,
      effectiveBasis: line.spoken ? "said" : "stated",
      assertedAt: line.at,
      actorIdentityId: line.authorIdentityId,
      tier,
      method: "llm",
      quote: { speechAct, ...span },
      derivationId
    }
    return [claim]
  })
}

/** A statement as code reads it, or the first check it fails. */
function checkStatement(
  statement: ExtractedStatement,
  context: ExtractContext,
  lookups: StatementLookups
): PassedStatement | ExtractionDropReason {
  const line = context.lines.find(({ n }) => n === statement.line)
  if (line === undefined) return "not_a_line"
  const found = locateQuote(line.text, statement.quote)
  if (found.found !== "once" || found.end - found.start < MIN_QUOTE_CHARS) return "quote"
  const quote = { start: found.start, end: found.end }
  const act = claimingAct(statement.speech_act, line)
  if (act === undefined) return "speech_act"
  const item = context.items.find(({ id }) => id === statement.subject)
  const decision = statement.predicate === "decision" ? context.decisions?.find(({ id }) => id === statement.subject) : undefined
  const subject = item !== undefined ? { item } : decision !== undefined ? { decision } : questionOf(statement)
  if (subject === undefined) return "subject"
  // Nothing records which person the user is, and a line of system audio has no speaker: a spoken commitment names nobody.
  if (act.speechAct === "commits" && line.spoken) return "owner"
  const said = { line, quoted: line.text.slice(quote.start, quote.end) }
  // Only a decision has a question for its subject.
  const value = item === undefined ? decisionOf(statement.value, said) : valueOf(statement, said, item, context.people, lookups)
  if (typeof value === "string") return value
  const { predicate } = statement
  const replaces = item === undefined ? undefined : context.facts.find((fact) => isReplaced(fact, statement.replaces, item, predicate))
  return { line: line.n, quote, ...act, subject, predicate, value, replaces: replaces ?? null }
}

/** The speech act of a statement that makes a claim, at the tier of its line; undefined for one that makes none. */
function claimingAct(act: ExtractedStatement["speech_act"], line: ExtractLine): Pick<PassedStatement, "speechAct" | "tier"> | undefined {
  switch (act) {
    case "states":
    case "decides":
    case "commits":
      return { speechAct: act, tier: line.spoken ? TIERS.spoken : TIERS.written }
    // What someone else said is one tier weaker than the line that passes it on, and nothing is weaker than speech.
    case "reports":
      return line.spoken ? undefined : { speechAct: act, tier: TIERS.spoken }
    case "proposes":
    case "asks":
    case "denies":
    case "supposes":
      return undefined
  }
}

/** The question a decision settles where no item handed out covers it; undefined for any other statement. */
function questionOf({ subject, predicate, new_topic: question }: ExtractedStatement): { question: string } | undefined {
  if (subject !== NEW_SUBJECT || predicate !== "decision") return undefined
  const words = question.split(/\s+/).filter((word) => COUNTED_WORD.test(word)).length
  return words >= 1 && words <= MOST_TOPIC_WORDS ? { question } : undefined
}

/** The value a statement gives a property of its item, as code reads it out of the quote, or the check it fails. */
function valueOf(
  statement: ExtractedStatement,
  said: Said,
  item: ItemEntry,
  people: readonly PersonEntry[],
  lookups: StatementLookups
): Value | ExtractionDropReason {
  switch (statement.predicate) {
    case "owner":
      return ownerOf(statement, said, item, people, lookups)
    case "due_date":
      return dueDateOf(statement, said, lookups)
    case "decision":
      return decisionOf(statement.value, said)
    case "status":
      return statusOf(statement.value, said, item, lookups)
  }
}

/** An owner the quote names, or the writer who takes the item on, by their identity in the item's own account. */
function ownerOf(
  statement: ExtractedStatement,
  said: Said,
  item: ItemEntry,
  people: readonly PersonEntry[],
  lookups: StatementLookups
): Value | "owner" {
  const owner = namedOwner(statement, said, people, lookups)
  const identityId = owner === undefined ? undefined : lookups.identityIn(owner.principalId, item)
  if (owner === undefined || identityId === undefined) return "owner"
  return { kind: "identity", key: identityId, text: owner.text, category: null, shown: lookups.personName(owner.principalId) ?? owner.text }
}

/** The person a statement makes the owner, with the quote's words that name them: none for a writer who takes the item on. */
function namedOwner(
  statement: ExtractedStatement,
  { line, quoted }: Said,
  people: readonly PersonEntry[],
  lookups: StatementLookups
): { principalId: string; text: string } | undefined {
  const person = people.find(({ id }) => id === statement.person)
  if (statement.speech_act === "commits") {
    const writer = line.authorIdentityId === null ? undefined : lookups.principalOf(line.authorIdentityId)
    return person !== undefined && person.principalId === writer ? { principalId: person.principalId, text: "" } : undefined
  }
  if (person !== undefined) {
    const named = longest([person.name, ...person.names].flatMap((name) => wordsAt(quoted, name) ?? []))
    return named === undefined ? undefined : { principalId: person.principalId, text: quoted.slice(named.start, named.end) }
  }
  const named = statement.person === "" ? wordsAt(quoted, statement.value) : undefined
  if (named === undefined) return undefined
  const text = quoted.slice(named.start, named.end)
  const principalId = lookups.personNamed(text)
  return principalId === undefined ? undefined : { principalId, text }
}

/** The day the quote's own words name, where the model gave that day too. */
function dueDateOf(statement: ExtractedStatement, { line, quoted }: Said, lookups: StatementLookups): Value | "due_date" {
  const phrase = wordsAt(quoted, statement.date_phrase)
  // Code reads the words as the line writes them: the model's spelling of them is not what was said.
  const reading = phrase === undefined ? undefined : lookups.readDate(quoted.slice(phrase.start, phrase.end).replace(UNSEEN, ""), line.at)
  if (reading?.kind !== "day" || reading.day !== statement.date_iso) return "due_date"
  return { kind: "date", key: reading.day, text: reading.day, category: null, shown: reading.day }
}

/** A decision's sentence, where it says no number and no name its quote does not. */
function decisionOf(sentence: string, { quoted }: Said): Value | "decision_words" {
  const key = foldName(sentence)
  if (key === "" || failedWords(sentence, [quoted.replace(UNSEEN, "")]) !== undefined) return "decision_words"
  return { kind: "text", key, text: sentence, category: null, shown: sentence }
}

/** The item's own state a status the quote says names: the state of that name, else the one state of the category its words name. */
function statusOf(status: string, { quoted }: Said, item: ItemEntry, lookups: StatementLookups): Value | "status" {
  const folded = foldName(status)
  if (!STATUS_WORDS.has(folded) || wordsAt(quoted, status) === undefined) return "status"
  const states = lookups.statesOf(item)
  const named = states.filter(({ name }) => foldName(name) === folded)
  const category = CATEGORY_WORDS.get(folded)
  const [state, other] = named.length > 0 ? named : states.filter((recorded) => category !== undefined && recorded.category === category)
  if (state === undefined || other !== undefined) return "status"
  return { kind: "category", key: state.key, text: state.name, category: state.category, shown: state.category ?? state.name }
}

/** Whether the model's `replaces` names an open fact of the statement's own item and predicate. */
function isReplaced(fact: FactEntry, replaces: string, item: ItemEntry, predicate: Predicate): boolean {
  return fact.id === replaces && fact.item === item.id && fact.predicate === predicate
}

/** What a passed statement says, compared to tell a statement the reply gave twice. */
function sayingOf({ line, quote, subject, predicate, value }: PassedStatement): string {
  const about =
    "item" in subject
      ? ["item", subject.item.entityId]
      : "decision" in subject
        ? ["topic", subject.decision.topicId]
        : ["question", foldName(subject.question)]
  return JSON.stringify([line, quote.start, quote.end, ...about, predicate, value.key])
}

/** Where a phrase's words first stand in a text as whole words, both folded as names are; undefined where they do not. */
function wordsAt(text: string, phrase: string): Span | undefined {
  const sought = foldedWords(phrase).map(({ word }) => word)
  const words = foldedWords(text)
  for (let at = 0; sought.length > 0 && at + sought.length <= words.length; at += 1) {
    const [first, last] = [words[at], words[at + sought.length - 1]]
    if (first !== undefined && last !== undefined && sought.every((word, index) => words[at + index]?.word === word)) {
      return { start: first.start, end: last.end }
    }
  }
  return undefined
}

/** A text's words, each folded as names are into one word, with its span in the text. */
function foldedWords(text: string): FoldedWord[] {
  return Array.from(text.matchAll(WORD)).flatMap(({ 0: written, index: start }) => {
    const word = foldName(written).replaceAll(" ", "")
    return word === "" ? [] : [{ word, start, end: start + written.length }]
  })
}

/** The longest span, the earliest of those as long. */
function longest(spans: readonly Span[]): Span | undefined {
  return spans.reduce<Span | undefined>((best, span) => {
    if (best === undefined) return span
    const [length, bestLength] = [span.end - span.start, best.end - best.start]
    return length > bestLength || (length === bestLength && span.start < best.start) ? span : best
  }, undefined)
}
