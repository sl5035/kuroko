import { nowAndBefore } from "../ledger/timeline"
import type { EffectiveBasis } from "../store/claims"
import type { DatedFact } from "../store/facts"
import type { AskedPredicate } from "./factQuestion"
import { lineOf, UNSEEN } from "./parse"

/** A line composed from what an item's own record holds of one property. */
export interface FactLine {
  /** The line, without any citation mark. */
  text: string
  /** The values it says in the item's own words, now and before where it says that: what it is cited as has to say them too. */
  values: string[]
}

/** How each property is said of the thing it is a property of: with a value, with none, and what an earlier state with none is called. */
const WORDS: Readonly<Record<AskedPredicate, { value(label: string, value: string): string; none?(label: string): string; was: string }>> =
  {
    owner: { value: (label, name) => `${name} owns ${label}`, none: (label) => `${label} is unassigned`, was: "unassigned" },
    status: { value: (label, state) => `${label} is ${state}`, was: "not set" },
    due_date: { value: (label, day) => `${label} is due ${day}`, none: (label) => `${label} has no due date`, was: "not set" }
  }
// How a beginning is known from the item's own record. A statement is read from another object, whose words are not the item's.
const OWN_RECORD: ReadonlySet<EffectiveBasis> = new Set(["recorded", "created", "observed"])

/**
 * The line that says what the item's record holds of one property now, in its words, with the day and the value before for a change
 * the source recorded. Undefined where it holds no one value now, while a weaker source proposes another, or for a value with no words.
 */
export function factLine(label: string, predicate: AskedPredicate, facts: readonly DatedFact[]): FactLine | undefined {
  // What holds now is not settled while a weaker source proposes a newer value, and the record alone cannot say so.
  if (facts.some((fact) => fact.status !== "asserted" && fact.validTo === null)) return undefined
  const { current, replaced } = nowAndBefore(facts)
  const [now] = current
  // Nobody, or several at once: neither is one value to say.
  if (now === undefined || current.length > 1) return undefined
  const words = WORDS[predicate]
  const value = valueOf(now)
  if (value === undefined) return undefined
  const said = value === null ? words.none?.(label) : words.value(label, value)
  if (said === undefined) return undefined
  const values = value === null ? [] : [value]
  // Only a change the source recorded has a day it began on, and a value before that the item's text writes beside the day.
  if (now.basis !== "recorded") return { text: asLine(said), values }
  const before = beforeOf(replaced, words.was, value)
  if (before === undefined) return undefined
  const aside = [`since ${now.validFrom.slice(0, 10)}`, ...(before.was === undefined ? [] : [`was ${before.was}`])]
  return { text: asLine(`${said} (${aside.join("; ")})`), values: before.value === undefined ? values : [...values, before.value] }
}

/** A stretch's value in the item's words: null for none, and undefined where it rests on no record of the item or has no words. */
function valueOf({ valueKind, valueText, basis }: DatedFact): string | null | undefined {
  if (!OWN_RECORD.has(basis)) return undefined
  if (valueKind === "none") return null
  const text = plain(valueText)
  return text === "" ? undefined : text
}

/** What is said of the value a change replaced, and the item's word for it; undefined where nothing may be said of the change. */
function beforeOf(replaced: DatedFact | undefined, none: string, now: string | null): { was?: string; value?: string } | undefined {
  if (replaced === undefined) return {}
  const before = valueOf(replaced)
  if (before === undefined) return undefined
  if (before === null) return { was: none }
  // Two values can be written alike, as two teams' states of one name are: that is no change to tell of.
  return before.toLowerCase() === now?.toLowerCase() ? {} : { was: before, value: before }
}

/** A source's words on one line: nothing that cannot be seen, and one space for every run of white space. */
function plain(text: string): string {
  return text.replace(UNSEEN, "").replace(/\s+/g, " ").trim()
}

/** A composed text as a line is stored and read back: on one line, with no citation mark and no opening dash. */
function asLine(text: string): string {
  return lineOf(plain(text), "headline").text
}
