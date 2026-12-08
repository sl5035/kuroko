import type { EffectiveBasis, ValueKind } from "../store/claims"
import type { Db } from "../store/database"
import { readEntity, type Entity } from "../store/entities"
import { subjectFacts, type DatedFact, type FactStatus } from "../store/facts"
import { readIdentity, readPrincipal } from "../store/people"
import { PREDICATES } from "./predicates"

/** One stretch of a subject's timeline as a reader is shown it. */
export interface ShownFact {
  status: FactStatus
  valueKind: ValueKind
  /** What code compares: an identity's id for an owner, a state's id or its name in lower case, a day; empty for no value. */
  valueKey: string
  /** What a person reads: an owner's name as the accounts in use give it, else the source's own words; empty for no value. */
  text: string
  /** A status's category, and null for every other value. */
  category: string | null
  /** The stretch is `[validFrom, validTo)`, and open while `validTo` is null. */
  validFrom: string
  validTo: string | null
  /** How `validFrom` is known: `recorded` as a change, `created` with the item, `observed` in a version that says nothing of before. */
  basis: EffectiveBasis
}

/** What the timeline holds of one property of a subject. */
export interface KeyTimeline {
  predicate: string
  /** Whether the property holds one value at a time. */
  single: boolean
  /** What is asserted now: one stretch, or one for each of several owners; none where nothing is, as when each of several has left. */
  current: ShownFact[]
  /** The value the current one took the place of: null where there was none, and for a property that holds several at once. */
  replaced: ShownFact | null
  /** Every believed stretch, newest first: what holds, what held, and what is only proposed or disputed. */
  history: ShownFact[]
}

export interface SubjectTimeline {
  subject: Entity
  /** The properties that have a stretch, in the order they are declared in. */
  keys: KeyTimeline[]
}

/**
 * What the timeline holds of a subject as it stands, which is behind while an event of the item waits for its reading. Undefined
 * for a subject that is none, or whose account is on its way out; no keys where nothing is believed.
 */
export function subjectTimeline(db: Db, subjectId: string): SubjectTimeline | undefined {
  const subject = readEntity(db, subjectId)
  if (subject === undefined) return undefined
  const believed = subjectFacts(db, subjectId)
  const shown = (fact: DatedFact): ShownFact => shownFact(db, fact)
  const keys = Object.keys(PREDICATES).flatMap((predicate): KeyTimeline[] => {
    const facts = believed.filter((fact) => fact.predicate === predicate)
    const [newest] = facts
    if (newest === undefined) return []
    const { current, replaced } = nowAndBefore(facts)
    return [
      {
        predicate,
        single: newest.single,
        current: current.map(shown),
        replaced: replaced === undefined ? null : shown(replaced),
        history: facts.map(shown)
      }
    ]
  })
  return { subject, keys }
}

/**
 * Of one property's believed stretches, newest first: what is asserted now, and the stretch the first of those took the place
 * of. Not the stretch before it in time, which can be a proposal or a disputed one: the one that names it as what ended it.
 */
export function nowAndBefore(facts: readonly DatedFact[]): { current: DatedFact[]; replaced: DatedFact | undefined } {
  const current = facts.filter((fact) => fact.status === "asserted" && fact.validTo === null)
  // Where several values hold at once no stretch names another, so none is found.
  return { current, replaced: facts.find((fact) => fact.closedBy === current[0]?.episodeId) }
}

function shownFact(db: Db, { status, valueKind, valueKey, valueText, valueCategory, validFrom, validTo, basis }: DatedFact): ShownFact {
  // A person is read through their identity, so a rename or a merge shows at once; one nobody has named keeps the item's word.
  const person = valueKind === "identity" ? readIdentity(db, valueKey)?.principalId : undefined
  const name = person === undefined ? undefined : readPrincipal(db, person)?.displayName
  return { status, valueKind, valueKey, text: name ?? valueText, category: valueCategory, validFrom, validTo, basis }
}
