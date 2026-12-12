import type { StoredDecisionClaim } from "@kuroko/core/bench"
import type { LookAlikeKind, Place } from "../generate/team/plan"
import { type Interval, wilsonInterval } from "../scoring/stats"
import type { ReadingTruth, StatementWording, TrueStatement } from "./truth"

/** How many of `n` counted; pooled, with the Wilson interval at 95% of the share. */
export interface Count {
  hits: number
  n: number
  /** Null when there was nothing to count. */
  share: number | null
  interval?: Interval | null
}

/** Look-alike lines read as a decision, and the speech acts of the claims read from them. */
export interface LookAlikeCount {
  lines: Count
  speechActs: Record<string, number>
}

/** What a home's reading came to against the generator's truth. */
export interface ReadingScore {
  /** Every decision claim on a topic the home holds. */
  claims: number
  /** The statements a claim was read from the line of, of those the core was shown. */
  statements: {
    all: Count
    byPlace: Record<Place, Count>
    byWording: Record<StatementWording, Count>
    /** Statements of the document a later edit replaced before its last version, which is the one read: in no count above. */
    notInLastVersion: number
  }
  lookAlikes: { all: LookAlikeCount; byKind: Record<LookAlikeKind, LookAlikeCount> }
  /** Over the pairs of the claims read from a statement's line, each claim of that statement's decision. */
  linking: {
    claims: number
    /** Of the pairs on one topic, those of one decision. */
    precision: Count
    /** Of the pairs of one decision, those on one topic. */
    recall: Count
    /** How many decisions are on so many topics, by the number of topics; and how many topics hold so many decisions. */
    topicsPerDecision: Record<string, number>
    decisionsPerTopic: Record<string, number>
  }
  /** The claims read from a line that states no decision's value and is no look-alike line. */
  otherClaims: number
}

const PLACES: readonly Place[] = ["chat", "meeting", "document"]
const WORDINGS: readonly StatementWording[] = ["first", "same", "other", "reference"]
const LOOK_ALIKE_KINDS: readonly LookAlikeKind[] = ["echo", "proposal", "narrower"]

/** What the decision claims a home holds come to against the truth of the workspace it read. */
export function scoreReading(truth: ReadingTruth, claims: readonly StoredDecisionClaim[]): ReadingScore {
  const read = new Set<TrueStatement>()
  const lookAlikeActs = new Map<string, string[]>()
  const linked: { topic: string; decision: string }[] = []
  let otherClaims = 0
  for (const claim of claims) {
    const origin = truth.originOf(claim)
    if (origin === undefined) otherClaims += 1
    else if ("statement" in origin) {
      read.add(origin.statement)
      linked.push({ topic: claim.topicId, decision: origin.statement.decision })
    } else {
      const key = `${origin.lookAlike.object.source} ${origin.lookAlike.object.objectId}`
      lookAlikeActs.set(key, [...(lookAlikeActs.get(key) ?? []), claim.speechAct])
    }
  }
  const shown = truth.statements.filter(({ inLastVersion }) => inLastVersion)
  const statementsCount = (statements: readonly TrueStatement[]): Count =>
    count(statements.filter((statement) => read.has(statement)).length, statements.length)
  const lookAlikeCount = (kind?: LookAlikeKind): LookAlikeCount => {
    const lines = truth.lookAlikes.filter((line) => kind === undefined || line.kind === kind)
    const acts = lines.map(({ object }) => lookAlikeActs.get(`${object.source} ${object.objectId}`) ?? [])
    return { lines: count(acts.filter((one) => one.length > 0).length, lines.length), speechActs: tally(acts.flat()) }
  }
  return {
    claims: claims.length,
    statements: {
      all: statementsCount(shown),
      byPlace: byKey(PLACES, (place) => statementsCount(shown.filter((statement) => statement.place === place))),
      byWording: byKey(WORDINGS, (wording) => statementsCount(shown.filter((statement) => statement.wording === wording))),
      notInLastVersion: truth.statements.length - shown.length
    },
    lookAlikes: { all: lookAlikeCount(), byKind: byKey(LOOK_ALIKE_KINDS, lookAlikeCount) },
    linking: linkingOf(linked),
    otherClaims
  }
}

/** The readings of several homes as one: every count, speech act and spread added up, and each share with its Wilson interval. */
export function pooledScore(scores: readonly ReadingScore[]): ReadingScore {
  const pooled = (counts: readonly Count[]): Count => {
    const hits = sum(counts.map((one) => one.hits))
    const n = sum(counts.map((one) => one.n))
    return { ...count(hits, n), interval: wilsonInterval(hits, n) }
  }
  const lookAlikes = (pick: (score: ReadingScore) => LookAlikeCount): LookAlikeCount => ({
    lines: pooled(scores.map((score) => pick(score).lines)),
    speechActs: added(scores.map((score) => pick(score).speechActs))
  })
  return {
    claims: sum(scores.map((score) => score.claims)),
    statements: {
      all: pooled(scores.map((score) => score.statements.all)),
      byPlace: byKey(PLACES, (place) => pooled(scores.map((score) => score.statements.byPlace[place]))),
      byWording: byKey(WORDINGS, (wording) => pooled(scores.map((score) => score.statements.byWording[wording]))),
      notInLastVersion: sum(scores.map((score) => score.statements.notInLastVersion))
    },
    lookAlikes: {
      all: lookAlikes((score) => score.lookAlikes.all),
      byKind: byKey(LOOK_ALIKE_KINDS, (kind) => lookAlikes((score) => score.lookAlikes.byKind[kind]))
    },
    linking: {
      claims: sum(scores.map((score) => score.linking.claims)),
      precision: pooled(scores.map((score) => score.linking.precision)),
      recall: pooled(scores.map((score) => score.linking.recall)),
      topicsPerDecision: added(scores.map((score) => score.linking.topicsPerDecision)),
      decisionsPerTopic: added(scores.map((score) => score.linking.decisionsPerTopic))
    },
    otherClaims: sum(scores.map((score) => score.otherClaims))
  }
}

function linkingOf(linked: readonly { topic: string; decision: string }[]): ReadingScore["linking"] {
  let sameTopic = 0
  let sameDecision = 0
  let both = 0
  for (const [index, one] of linked.entries()) {
    for (const other of linked.slice(index + 1)) {
      const topic = one.topic === other.topic
      const decision = one.decision === other.decision
      if (topic) sameTopic += 1
      if (decision) sameDecision += 1
      if (topic && decision) both += 1
    }
  }
  return {
    claims: linked.length,
    precision: count(both, sameTopic),
    recall: count(both, sameDecision),
    topicsPerDecision: spread(
      linked,
      ({ decision }) => decision,
      ({ topic }) => topic
    ),
    decisionsPerTopic: spread(
      linked,
      ({ topic }) => topic,
      ({ decision }) => decision
    )
  }
}

/** How many groups, by `group`, hold so many distinct values, by `value`, keyed by that number. */
function spread<T>(items: readonly T[], group: (item: T) => string, value: (item: T) => string): Record<string, number> {
  const values = new Map<string, Set<string>>()
  for (const item of items) values.set(group(item), new Set([...(values.get(group(item)) ?? []), value(item)]))
  return tally([...values.values()].map((held) => String(held.size)))
}

function count(hits: number, n: number): Count {
  return { hits, n, share: n === 0 ? null : hits / n }
}

function tally(keys: readonly string[]): Record<string, number> {
  const counted: Record<string, number> = {}
  for (const key of keys.toSorted()) counted[key] = (counted[key] ?? 0) + 1
  return counted
}

function added(records: readonly Record<string, number>[]): Record<string, number> {
  const total: Record<string, number> = {}
  for (const [key, value] of records.flatMap((record) => Object.entries(record)).toSorted(([one], [other]) => one.localeCompare(other)))
    total[key] = (total[key] ?? 0) + value
  return total
}

function byKey<K extends string, V>(keys: readonly K[], value: (key: K) => V): Record<K, V> {
  return Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, V>
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
