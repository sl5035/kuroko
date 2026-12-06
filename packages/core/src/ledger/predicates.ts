import { KurokoError } from "../platform/errors"
import type { ValueKind } from "../store/claims"

/** Whose word a claim is, strongest first. */
export const TIERS = { user: 0, tracker: 1, written: 2, spoken: 3 } as const

export type Tier = (typeof TIERS)[keyof typeof TIERS]

/** What the timeline holds about one property of a subject. */
export interface PredicateRule {
  /** The kind of a value; a stretch with no value, such as an issue nobody owns, is of the kind `none` whatever this says. */
  valueKind: Exclude<ValueKind, "none">
  /** The weakest tier whose claims form the asserted line. A weaker claim can only support it, propose or dispute. */
  authoritativeTier: Tier
  /** The sources whose subjects hold several values at once; a subject of any other source holds one at a time. */
  many: readonly string[]
}

/** Every property the timeline keeps facts about. */
export const PREDICATES = {
  owner: { valueKind: "identity", authoritativeTier: TIERS.tracker, many: ["github"] },
  status: { valueKind: "category", authoritativeTier: TIERS.tracker, many: [] },
  due_date: { valueKind: "date", authoritativeTier: TIERS.tracker, many: [] },
  decision: { valueKind: "text", authoritativeTier: TIERS.written, many: [] }
} as const satisfies Record<string, PredicateRule>

export type Predicate = keyof typeof PREDICATES

const RULES: ReadonlyMap<string, PredicateRule> = new Map(Object.entries(PREDICATES))

/** The rule of a predicate as a row names it. A name that is not in the table is a defect of whoever wrote the row. */
export function predicateRule(predicate: string): PredicateRule {
  const rule = RULES.get(predicate)
  if (rule === undefined) throw new KurokoError(`predicate = ${predicate} is not one of ${[...RULES.keys()].join(", ")}`)
  return rule
}

/** Whether a subject of this source holds one value of the predicate at a time. A topic has no source. */
export function holdsOneValue(predicate: string, source: string | null): boolean {
  const { many } = predicateRule(predicate)
  return source === null || !many.includes(source)
}
