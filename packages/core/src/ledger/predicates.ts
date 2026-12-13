import { KurokoError } from "../platform/errors"

/** Whose word a claim is, strongest first. */
export const TIERS = { user: 0, tracker: 1 } as const

export type Tier = (typeof TIERS)[keyof typeof TIERS]

/** What the timeline holds about one property of a subject. */
export interface PredicateRule {
  /** The weakest tier whose claims form the asserted line. */
  authoritativeTier: Tier
  /** The sources whose subjects hold several values at once; a subject of any other source holds one at a time. */
  many: readonly string[]
}

/** Every property the timeline keeps facts about. */
export const PREDICATES = {
  owner: { authoritativeTier: TIERS.tracker, many: ["github"] },
  status: { authoritativeTier: TIERS.tracker, many: [] },
  due_date: { authoritativeTier: TIERS.tracker, many: [] }
} as const satisfies Record<string, PredicateRule>

/** The name of a property the timeline keeps facts about. */
export type Predicate = keyof typeof PREDICATES

const RULES: ReadonlyMap<string, PredicateRule> = new Map(Object.entries(PREDICATES))

/** The rule of a predicate as a row names it. A name that is not in the table is a defect of whoever wrote the row. */
export function predicateRule(predicate: string): PredicateRule {
  const rule = RULES.get(predicate)
  if (rule === undefined) throw new KurokoError(`predicate = ${predicate} is not one of ${[...RULES.keys()].join(", ")}`)
  return rule
}

/** Whether a name is one of the properties the timeline keeps: a key under any other name cannot be folded. */
export function isPredicate(name: string): name is Predicate {
  return RULES.has(name)
}

/** Whether a subject of this source holds one value of the predicate at a time. */
export function holdsOneValue(predicate: string, source: string): boolean {
  return !predicateRule(predicate).many.includes(source)
}
