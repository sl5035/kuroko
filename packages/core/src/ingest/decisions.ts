import type { DecisionVerdict } from "@kuroko/protocol"
import { failedWords, numbersOf, UNSEEN } from "../index/words"
import { replaceReadingClaims } from "../ledger/facts"
import { foldSingle } from "../ledger/fold"
import { decisionSentenceKeyOf, extractedClaimIdOf, topicIdOf, type StatementPlace } from "../ledger/ids"
import { PREDICATES, TIERS } from "../ledger/predicates"
import { locateQuote, quoteFinder, type QuoteSpan } from "../ledger/quote"
import { localDay, type Clock } from "../platform/clock"
import { foldName, resolveName } from "../store/aliases"
import type { FactKey, NewClaim } from "../store/claims"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import { storedVersion, versionsBefore, type ObjectRef } from "../store/events"
import { objectsSentTo } from "../store/extractionRuns"
import {
  foundTopic,
  keepQuestions,
  objectDecisionClaims,
  topicDecisionClaims,
  type DecisionClaim,
  type DecisionQuestion,
  type NewTopic
} from "../store/topics"
import type { PassedStatement } from "./extractChecks"
import { paragraphsOf, type DecisionEntry, type ExtractContext, type ExtractLine } from "./extractContext"
import type { ExtractReply, SpeechAct } from "./extractPrompt"
import type { HeldPair, HeldSide, JudgedPair } from "./verdict"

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
/** The most pairs one reading puts to the verdict; any more go to topics of their own. */
export const MOST_VERDICTS = 4

/** A written decision's place, with the time of the version it was read in. */
export interface StatedPlace extends StatementPlace {
  at: string
}

/** A verdict handed back to a plan: the decision in force it was asked against, and what came of it. */
export interface Judged {
  standingClaimId: string
  judged: JudgedPair
}

/** A decision whose question names no topic, to be looked up by the core's search before the plan is made again. */
export interface DecisionSearch {
  /** The id of the topic the reading's statement would found, `topicIdOf` of its place: its key in the topics found. */
  placeId: string
  /** Its question and its sentence. */
  query: string
}

/** A pair a plan still needs a verdict on before its reading is stored. */
export interface VerdictAsk {
  /** The id of the topic the reading's statement would found, `topicIdOf` of its place: its key in the verdicts handed back. */
  placeId: string
  standingClaimId: string
  pair: HeldPair
  /** The object of the decision in force, whose words the verdict reads. */
  standing: ObjectRef
}

/** Where a reading's decisions go. */
export interface DecisionPlan {
  /** The claims of the decisions stored, in the reply's order. */
  claims: NewClaim[]
  /** The topics they found, stored before the claims. */
  topics: NewTopic[]
  /** The questions kept with them, stored after the claims. */
  questions: DecisionQuestion[]
  /** The pairs still to judge: empty when `judged` held a verdict for each, or none was needed. */
  asks: VerdictAsk[]
  /** The decisions to look up by search first: empty once searched, or where none was needed. */
  searches: DecisionSearch[]
  /** The objects of the decisions in force that a pair of this reading was put to the verdict against: the reading was shaped by their words. */
  sent: ObjectRef[]
  /** The objects sent to each earlier reading whose filing of a statement this one keeps: a filing kept rests on the words that shaped it. */
  inherited: ObjectRef[]
  /** The decisions the reading passed and does not store: on a known item, said to commit or report, or new with no question kept. */
  left: number
}

/** A decision a reading passed, as a plan reads it: its line, where its quote stands, its words, and what code compares of them. */
interface ReadDecision {
  statement: PassedStatement
  line: ExtractLine
  place: StatementPlace
  /** The topic its place founds. */
  own: string
  quote: string
  /** On one line, where it may name a topic; undefined where it is not kept. */
  question: string | undefined
  /** The decision on record the reading said it decides the question of. */
  known: DecisionEntry | undefined
  key: string
  effectiveFrom: string
}

/** Where a decision is filed: on which topic, at which tier and value, from when, and whether the plan founds that topic. */
interface Filing {
  topic: string
  tier: number
  key: string
  effectiveFrom: string
  founds: boolean
  /** The pairs a verdict must judge before the decision may leave the topic it founds. */
  asks?: VerdictAsk[]
  /** The search to make before it may. */
  search?: DecisionSearch
  /** The objects of the decisions in force a verdict came back on, whose words shaped where it is filed. */
  judgedAgainst?: ObjectRef[]
  /** The earlier reading whose filing of this statement it keeps. */
  keptFrom?: string
}

/** What a plan reads and gathers while it files a reading's decisions in turn. */
interface Planning {
  plan: DecisionPlan
  /** The topic each question this plan keeps names, by the question folded: what the lookup gives once the plan is stored. */
  named: ReadonlyMap<string, string>
  finderOf: VersionFinder
  previous: readonly string[]
  verdicts: boolean
  searches: boolean
  timeZone: string
  /** The verdicts handed back, by the place of the decision each was asked for, in the order asked. */
  judged: ReadonlyMap<string, readonly Judged[]>
  /** The topics the search found for each decision whose question names none, by its place, best-ranked first. */
  found: ReadonlyMap<string, readonly string[]>
}

/** A locator of a stored version's whole text; undefined where the version holds no text. */
type VersionFinder = (eventSeq: number) => ((quote: string) => QuoteSpan) | undefined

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
// The double quote mark the quote locator takes off either edge of a span, with the stop it takes off before a closing one.
const MARK_BEFORE = /^["“”]$/u
const MARK_AFTER = /^\.?["“”]/u
const MOST_CHOICE_WORDS = 6
// What code compares as a value: a sentence's key compares only as the same words.
const TYPED_KEY = /^(?:number|choice):/
// The verdicts that file a later decision on the topic of the one in force.
const JOINING_VERDICTS: ReadonlySet<DecisionVerdict> = new Set(["supersedes", "same", "conflicts"])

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

/** The words of a line a decision's key is read from: its quote, with each double quote mark the locator took off its edges. */
function keyedWords(line: string, { start, end }: { start: number; end: number }): string {
  const from = MARK_BEFORE.test(line[start - 1] ?? "") ? start - 1 : start
  return line.slice(from, end + (MARK_AFTER.exec(line.slice(end))?.[0].length ?? 0))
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
 * When each place's object first stated what it holds there, by `topicIdOf(place)`, so that a document saved again restates no decision
 * as news: at most MOST_VERSIONS_BACK earlier versions are read.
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

/** Where each decision a reading passed is filed, and the pairs that need a verdict first unless `judged` holds their verdict. */
export function planDecisions(
  db: Db,
  passed: readonly PassedStatement[],
  context: ExtractContext,
  reading: {
    derivationId: string
    previous: readonly string[]
    at: string
    timeZone: string
    verdicts: boolean
    /** Whether a decision whose question names no topic may be listed for a search. */
    searches: boolean
    found: ReadonlyMap<string, readonly string[]>
    /** `firstStatedTimes` of the reading's written decisions. */
    stated: ReadonlyMap<string, string>
  },
  judged: ReadonlyMap<string, readonly Judged[]>
): DecisionPlan {
  const plan: DecisionPlan = { claims: [], topics: [], questions: [], asks: [], searches: [], sent: [], inherited: [], left: 0 }
  const named = new Map<string, string>()
  const keptFrom = new Set<string>()
  const { previous, verdicts, searches, found, timeZone } = reading
  const planning: Planning = { plan, named, finderOf: versionFinders(db), previous, verdicts, searches, timeZone, judged, found }
  for (const statement of passed) {
    if (statement.predicate !== "decision") continue
    const read = readDecision(db, statement, context, reading.stated)
    const filing = read === undefined ? undefined : fileDecision(db, read, planning)
    if (read === undefined || filing === undefined) {
      plan.left += 1
      continue
    }
    const claim = decisionClaim(read, filing, context, reading.derivationId)
    if (plan.claims.some(({ id }) => id === claim.id)) continue
    plan.claims.push(claim)
    if (filing.founds && !plan.topics.some(({ id }) => id === filing.topic)) plan.topics.push({ id: filing.topic, createdAt: reading.at })
    plan.asks.push(...(filing.asks ?? []))
    if (filing.search !== undefined) plan.searches.push(filing.search)
    for (const against of filing.judgedAgainst ?? []) if (!plan.sent.some((object) => isOfObject(object, against))) plan.sent.push(against)
    if (filing.keptFrom !== undefined) keptFrom.add(filing.keptFrom)
    if (read.question === undefined) continue
    const names = topicsNamed(db, read.question, named).every((topic) => topic === filing.topic)
    plan.questions.push({ claimId: claim.id, question: read.question, names })
    if (names) named.set(foldName(read.question), filing.topic)
  }
  plan.inherited.push(...objectsSentTo(db, [...keptFrom]))
  return plan
}

/**
 * Replaces the claims of the readings `previous` by `claims` and the plan's, as `replaceReadingClaims` does, storing the plan's topics
 * before and its questions after, in one transaction. Returns the keys whose facts changed, in the order of subject and predicate.
 */
export function replaceDecidedReading(
  db: Db,
  previous: readonly string[],
  claims: readonly NewClaim[],
  plan: DecisionPlan | null,
  at: string
): FactKey[] {
  return db.transaction(() => {
    for (const topic of plan?.topics ?? []) foundTopic(db, topic)
    const changed = replaceReadingClaims(db, previous, [...claims, ...(plan?.claims ?? [])], at)
    keepQuestions(db, plan?.questions ?? [])
    return changed
  })
}

/** A written or spoken decision with no known item, said to state or decide, as a plan reads it; undefined for any other. */
function readDecision(
  db: Db,
  statement: PassedStatement,
  context: ExtractContext,
  stated: ReadonlyMap<string, string>
): ReadDecision | undefined {
  const line = context.lines.find(({ n }) => n === statement.line)
  const deciding = DECIDING_ACTS.some((act) => act === statement.speechAct)
  const { subject } = statement
  if ("item" in subject || !deciding || line === undefined) return undefined
  const { accountId, source } = context.unit
  const quote = line.text.slice(statement.quote.start, statement.quote.end)
  const place: StatementPlace = {
    accountId,
    source,
    objectId: line.objectId,
    eventSeq: line.eventSeq,
    quoteStart: line.offset + statement.quote.start,
    quoteEnd: line.offset + statement.quote.end
  }
  const own = topicIdOf(place)
  return {
    statement,
    line,
    place,
    own,
    quote,
    question: "question" in subject ? keptQuestion(db, subject.question, quote) : undefined,
    known: "decision" in subject ? subject.decision : undefined,
    key: decisionKey(keyedWords(line.text, statement.quote)).key,
    effectiveFrom: line.spoken ? line.at : (stated.get(own) ?? line.at)
  }
}

/** A decision's question on one line, where every name and number of it stands in the quote and the lookup gives it nothing but topics. */
function keptQuestion(db: Db, asked: string, quote: string): string | undefined {
  const question = asked.replace(UNSEEN, "").replace(/\s+/g, " ").trim()
  if (foldName(question) === "" || failedWords(question, [quote.replace(UNSEEN, "")]) !== undefined) return undefined
  // A question that already names a person or another thing would make that name name two, which every reader takes as naming none.
  return resolveName(db, question).every((match) => match.kind === "entity" && match.type === "topic") ? question : undefined
}

/** The topic a decision is filed on, by the first of the rules that holds; undefined for a new decision with no question kept. */
function fileDecision(db: Db, read: ReadDecision, planning: Planning): Filing | undefined {
  const again = readBefore(db, read, planning.finderOf)
  if (again !== undefined) return again
  const { own } = read
  if (readEntity(db, own)?.type === "topic" || planning.plan.topics.some(({ id }) => id === own)) return filedOn(own, read)
  if (read.known !== undefined) return joining(db, read, read.known.question, read.known.topicId, planning)
  if (read.question === undefined) return undefined
  const [topic, other] = topicsNamed(db, read.question, planning.named)
  if (topic === undefined) return searched(db, read, read.question, planning)
  return other !== undefined ? founding(read) : joining(db, read, read.question, topic, planning)
}

/**
 * Where a statement read before was filed: on the one topic its earlier claims speak of, at the earliest one's tier and value, and from
 * the earlier of the two times; undefined where none speaks of it, or several topics do.
 */
function readBefore(db: Db, read: ReadDecision, finderOf: VersionFinder): Filing | undefined {
  const same = objectDecisionClaims(db, read.place).filter((claim) => isSameStatement(claim, read, finderOf))
  const [earliest] = same.toSorted(earlierFirst)
  if (earliest === undefined || same.some(({ subjectId }) => subjectId !== earliest.subjectId)) return undefined
  const effectiveFrom = earliest.effectiveFrom < read.effectiveFrom ? earliest.effectiveFrom : read.effectiveFrom
  const keptFrom = earliest.derivationId
  return { topic: earliest.subjectId, tier: earliest.tier, key: earliest.valueKey, effectiveFrom, founds: false, keptFrom }
}

/**
 * Whether a stored claim of the statement's object is this statement: of its version with an overlapping span, or of another version
 * whose quote and this one each find the other once, each standing once in its own version's whole text.
 */
function isSameStatement(claim: DecisionClaim, { place, quote }: ReadDecision, finderOf: VersionFinder): boolean {
  if (claim.eventSeq === place.eventSeq) return overlaps(claim, place)
  return (
    locateQuote(claim.valueText, quote).found === "once" &&
    locateQuote(quote, claim.valueText).found === "once" &&
    finderOf(place.eventSeq)?.(quote).found === "once" &&
    finderOf(claim.eventSeq)?.(claim.valueText).found === "once"
  )
}

/**
 * Files a decision on the topic its question names: beside the decision in force where code can tell how the two stand, else where a
 * verdict on the pair says.
 */
function joining(db: Db, read: ReadDecision, question: string, topic: string, planning: Planning): Filing {
  const filed = filedOn(topic, read)
  const standing = decisionInForce(db, topic, planning.previous)
  if (standing === undefined || read.line.spoken || standing.valueKey === read.key) return filed
  const ofItsObject = isOfObject(standing, read.place)
  if (ofItsObject && standing.eventSeq === read.place.eventSeq && overlaps(standing, read.place)) return filed
  // Two values at one instant from two objects are not ordered: the fold would keep one by where its quote starts and drop the other.
  if (!ofItsObject && standing.effectiveFrom === read.effectiveFrom) return founding(read)
  return TYPED_KEY.test(standing.valueKey) && TYPED_KEY.test(read.key) ? filed : judging(db, read, question, standing, planning)
}

/**
 * Files a decision only a verdict can tell from the one in force: where the verdict handed back against that decision says, else on its
 * own topic, with an ask while the reading may still ask.
 */
function judging(db: Db, read: ReadDecision, question: string, standing: DecisionClaim, planning: Planning): Filing {
  const against = objectOf(standing)
  const handed = verdictOn(read, standing, planning)
  if (handed !== undefined) return { ...byVerdict(read, standing, handed), judgedAgainst: [against] }
  const asking = planning.verdicts && planning.plan.asks.length < MOST_VERDICTS
  const pair = asking ? verdictPair(db, question, read, standing, planning.timeZone) : undefined
  return pair === undefined
    ? founding(read)
    : { ...founding(read), asks: [{ placeId: read.own, standingClaimId: standing.id, pair, standing: against }] }
}

/**
 * Files a decision whose question names no topic on the first topic the search found, best-ranked first, whose decision in force the
 * verdict says it restates, replaces or conflicts with; else on its own topic, which a topic with no verdict ends the walk at. Unsearched,
 * it founds its own topic, with a search while the reading may still make one.
 */
function searched(db: Db, read: ReadDecision, question: string, planning: Planning): Filing {
  const found = planning.found.get(read.own)
  if (found === undefined) {
    if (!planning.searches) return founding(read)
    return { ...founding(read), search: { placeId: read.own, query: `${question} ${read.statement.value.text}` } }
  }
  const asks: VerdictAsk[] = []
  const judgedAgainst: ObjectRef[] = []
  for (const { standing, pair } of judgeable(db, read, question, found, planning)) {
    const against = objectOf(standing)
    const handed = verdictOn(read, standing, planning)
    if (handed === undefined) {
      if (!planning.verdicts || planning.plan.asks.length + asks.length >= MOST_VERDICTS) break
      asks.push({ placeId: read.own, standingClaimId: standing.id, pair, standing: against })
      continue
    }
    judgedAgainst.push(against)
    if (settles(handed)) return { ...byVerdict(read, standing, handed), judgedAgainst }
  }
  return { ...founding(read), asks, judgedAgainst }
}

/**
 * The decision in force on each topic found that a verdict may set the decision read beside, with the pair it would judge: one stated
 * earlier, whose words are still stored. A written decision read is set beside a topic's open proposal where nothing written is in force.
 */
function judgeable(
  db: Db,
  read: ReadDecision,
  question: string,
  found: readonly string[],
  planning: Planning
): { standing: DecisionClaim; pair: HeldPair }[] {
  return found.flatMap((topic) => {
    // Only a written decision is set beside a proposal: a spoken one would end it whatever the verdict, a conflict too.
    const standing = decisionInForce(db, topic, planning.previous, !read.line.spoken)
    // Set beside a later decision, it would close a stretch of the topic's past that no verdict compared it with.
    if (standing === undefined || standing.effectiveFrom >= read.effectiveFrom) return []
    const pair = verdictPair(db, question, read, standing, planning.timeZone)
    return pair === undefined ? [] : [{ standing, pair }]
  })
}

/** The verdict handed back on the decision read against this decision in force, if one was. */
function verdictOn(read: ReadDecision, standing: DecisionClaim, planning: Planning): JudgedPair | undefined {
  return planning.judged.get(read.own)?.find(({ standingClaimId }) => standingClaimId === standing.id)?.judged
}

/**
 * Whether a verdict settles where a decision whose question names no topic goes, so that no later topic the search found is put to the
 * verdict: it files the decision there, or gives no verdict at all.
 */
export function settles(judged: JudgedPair): boolean {
  return judged.outcome === "unanswered" || JOINING_VERDICTS.has(judged.verdict)
}

/** Where a verdict files the decision read, whichever of the pair it is: beside the one in force only where the two cannot both hold. */
function byVerdict(read: ReadDecision, standing: DecisionClaim, judged: JudgedPair): Filing {
  if (judged.outcome === "unanswered" || !judged.quotesFound) return founding(read)
  const filed = filedOn(standing.subjectId, read)
  switch (judged.verdict) {
    case "supersedes":
      return filed
    case "same":
      return { ...filed, key: standing.valueKey }
    case "conflicts":
      // Beside a proposal nothing written stands to close: the written decision takes it up as a name of the topic would.
      if (standing.tier > PREDICATES.decision.authoritativeTier) return filed
      // Neither replaces the other: the newer is proposed beside the one in force and closes nothing. An older one there would only
      // dispute what stood at its own time, so it goes apart.
      return isLater(read, standing) ? { ...filed, tier: Math.min(filed.tier + 1, TIERS.spoken) } : founding(read)
    case "compatible":
    case "scoped":
      return founding(read)
  }
}

/** Whether the decision read is the later of the pair: by time, and at one instant by where each stands, as the fold orders them. */
function isLater(read: ReadDecision, standing: DecisionClaim): boolean {
  if (read.effectiveFrom !== standing.effectiveFrom) return read.effectiveFrom > standing.effectiveFrom
  return read.place.quoteStart > standing.ordinal
}

/** The pair put to the verdict, the earlier first; undefined where the words of the decision in force are no longer stored. */
function verdictPair(db: Db, question: string, read: ReadDecision, standing: DecisionClaim, timeZone: string): HeldPair | undefined {
  const shown = lineOf(db, standing)
  if (shown === undefined) return undefined
  const { start, end } = read.statement.quote
  const ours = { line: read.line.text, day: localDay(Date.parse(read.effectiveFrom), timeZone), quote: { start, end } }
  const theirs = { ...shown, day: localDay(Date.parse(standing.effectiveFrom), timeZone) }
  return isLater(read, standing) ? { question, older: theirs, newer: ours } : { question, older: ours, newer: theirs }
}

/**
 * The line a reading would show a decision claim's words in, a document's paragraph that holds its quote's start else its whole text,
 * with where its quote stands in that line.
 */
function lineOf(db: Db, claim: DecisionClaim): Omit<HeldSide, "day"> | undefined {
  const version = storedVersion(db, claim.eventSeq)
  if (version === undefined || version.text === null) return undefined
  const { quoteStart, quoteEnd } = claim
  const lines = version.kind === "document" ? paragraphsOf(version.text) : [{ offset: 0, text: version.text }]
  const line = lines.find(({ offset, text }) => offset <= quoteStart && quoteStart < offset + text.length)
  return line === undefined ? undefined : { line: line.text, quote: { start: quoteStart - line.offset, end: quoteEnd - line.offset } }
}

/**
 * The basis of a topic's asserted open stretch, folded from its decision claims less those of the readings being replaced; where it has
 * none and `proposals` is set, that of its newest open proposal.
 */
export function decisionInForce(db: Db, topic: string, previous: readonly string[], proposals = false): DecisionClaim | undefined {
  const claims = topicDecisionClaims(db, topic).filter(({ derivationId }) => !previous.includes(derivationId))
  const stretches = foldSingle({ subjectId: topic, predicate: "decision" }, claims, PREDICATES.decision.authoritativeTier)
  const open = stretches.filter(({ validTo }) => validTo === null)
  const standing =
    open.find(({ status }) => status === "asserted") ?? (proposals ? open.findLast(({ status }) => status === "proposed") : undefined)
  const basis = standing?.claims.find(({ role }) => role === "basis")
  return claims.find(({ id }) => id === basis?.claimId)
}

function founding(read: ReadDecision): Filing {
  return { ...filedOn(read.own, read), founds: true }
}

function filedOn(topic: string, { statement, key, effectiveFrom }: ReadDecision): Filing {
  return { topic, tier: statement.tier, key, effectiveFrom, founds: false }
}

/** The topics a question names: those the lookup gives, and the one a question this plan keeps names, each once. */
function topicsNamed(db: Db, question: string, named: ReadonlyMap<string, string>): string[] {
  const looked = resolveName(db, question).flatMap((match) => (match.kind === "entity" && match.type === "topic" ? [match.entityId] : []))
  const kept = named.get(foldName(question))
  return [...new Set(kept === undefined ? looked : [...looked, kept])]
}

function overlaps(claim: Pick<DecisionClaim, "quoteStart" | "quoteEnd">, place: StatementPlace): boolean {
  return claim.quoteStart < place.quoteEnd && place.quoteStart < claim.quoteEnd
}

function objectOf({ accountId, source, objectId }: ObjectRef): ObjectRef {
  return { accountId, source, objectId }
}

function isOfObject(claim: ObjectRef, object: ObjectRef): boolean {
  return claim.accountId === object.accountId && claim.source === object.source && claim.objectId === object.objectId
}

/** By time, then by id: the order in which a topic's label takes the question of its earliest claim. */
function earlierFirst(a: DecisionClaim, b: DecisionClaim): number {
  if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1
  return a.id < b.id ? -1 : 1
}

/** A locator of each stored version's whole text, each folded once, the first time a plan asks for it. */
function versionFinders(db: Db): VersionFinder {
  const finders = new Map<number, ((quote: string) => QuoteSpan) | undefined>()
  return (eventSeq) => {
    if (!finders.has(eventSeq)) {
      const text = storedVersion(db, eventSeq)?.text ?? null
      finders.set(eventSeq, text === null ? undefined : quoteFinder(text))
    }
    return finders.get(eventSeq)
  }
}

/** The claim of a decision filed on its topic: its quote as its line writes it, and its place as the span of its version's text. */
function decisionClaim(read: ReadDecision, filing: Filing, context: ExtractContext, derivationId: string): NewClaim {
  const { accountId, source, unitKey } = context.unit
  const { line, place, quote, statement } = read
  const key = { subjectId: filing.topic, predicate: "decision", valueKey: filing.key, effectiveFrom: filing.effectiveFrom }
  const object = { accountId, source, objectId: place.objectId }
  return {
    id: extractedClaimIdOf({ ...object, ...key, unitKey, quoteStart: place.quoteStart, quoteEnd: place.quoteEnd }),
    ...object,
    ...key,
    eventSeq: place.eventSeq,
    ordinal: place.quoteStart,
    op: "set",
    valueKind: "text",
    valueText: quote,
    valueCategory: null,
    effectiveBasis: line.spoken ? "said" : "stated",
    assertedAt: line.at,
    actorIdentityId: line.authorIdentityId,
    tier: filing.tier,
    method: "llm",
    quote: { speechAct: statement.speechAct, start: place.quoteStart, end: place.quoteEnd },
    derivationId
  }
}
