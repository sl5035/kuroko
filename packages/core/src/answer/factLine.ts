import { nowAndBefore } from "../ledger/timeline"
import type { EffectiveBasis } from "../store/claims"
import type { DatedFact } from "../store/facts"
import type { DatedLine } from "./evidence"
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
 * the source recorded. Undefined where it holds no one value now, while the record leaves an open stretch unasserted, or for a value with
 * no words.
 */
export function factLine(label: string, predicate: AskedPredicate, facts: readonly DatedFact[]): FactLine | undefined {
  if (unsettled(facts)) return undefined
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

/**
 * What holds now is not settled while the tracker's own record leaves an open stretch unasserted. A claim read from what people wrote
 * or said unsettles nothing here: the text that states it is among the excerpts of a search, dated, and the model weighs it there.
 */
function unsettled(facts: readonly DatedFact[]): boolean {
  return facts.some((fact) => OWN_RECORD.has(fact.basis) && fact.status !== "asserted" && fact.validTo === null)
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

/** One line of what an item's own record says: one value one of its fields held, and when. */
export interface RecordLine extends DatedLine {
  /** The value in the item's own words, none for a field with no value: what the record is cited as has to say it too. */
  values: string[]
  /** Whether the value holds today. */
  holds: boolean
}

/** The fields a record gives, in its order. */
export const RECORD_FIELDS = ["owner", "status", "due_date"] as const satisfies readonly AskedPredicate[]
/** Each field under the name a record gives it. */
export const FIELD_NAMES: Readonly<Record<AskedPredicate, string>> = { owner: "owner", status: "status", due_date: "due date" }

/** A line of an item's own record, with the field it is of and the believed stretch whose value it says. */
export interface StretchLine {
  field: AskedPredicate
  stretch: DatedFact
  line: RecordLine
}

/**
 * What an item's own record says of its owner, status and due date: a line for each value a field held, oldest first, with the days the
 * source recorded. A field says nothing while the record leaves an open stretch of it unasserted, or where a value is another object's
 * word or has none.
 */
export function recordLines(facts: readonly DatedFact[]): RecordLine[] {
  return recordStretches(facts).map(({ line }) => line)
}

/** What `recordLines` says, in its order, each line with its field and its stretch. */
export function recordStretches(facts: readonly DatedFact[]): StretchLine[] {
  const stretchesOf = (field: AskedPredicate): DatedFact[] => facts.filter((fact) => fact.predicate === field)
  return RECORD_FIELDS.flatMap((field) => fieldLines(field, stretchesOf(field)))
}

/**
 * The lines among `said` whose values held at some moment of `span`, of the fields asked, in the record's order. A field gives them all
 * or none: none where one of them is a value `said` leaves out, or one whose end, or whose start within the span, no change recorded.
 */
export function linesDuring(
  said: readonly StretchLine[],
  facts: readonly DatedFact[],
  fields: readonly AskedPredicate[],
  { from, to }: { from: number; to: number }
): StretchLine[] {
  // A day the clocks jumped over has no moment, yet the value that held at the jump would overlap it.
  if (to <= from) return []
  return RECORD_FIELDS.filter((field) => fields.includes(field)).flatMap((field) => {
    const stretches = facts.filter((fact) => fact.predicate === field)
    const held = stretches.filter(
      (fact) => fact.status === "asserted" && Date.parse(fact.validFrom) < to && (fact.validTo === null || from < Date.parse(fact.validTo))
    )
    const lines = said.filter(({ stretch }) => held.some(({ episodeId }) => episodeId === stretch.episodeId))
    // A field told in part would read as every value it had then, and where no change dated an end, or a start within the span,
    // another value may have held in it too.
    const whole = held.every(
      (fact) =>
        lines.some(({ stretch }) => stretch.episodeId === fact.episodeId) &&
        endedOn(fact, stretches) !== undefined &&
        (fact.basis !== "observed" || Date.parse(fact.validFrom) < from)
    )
    return whole ? lines : []
  })
}

/**
 * The fields among `lines` one of whose values began within `span`, after its first instant, by a change the source recorded, in the
 * record's order: a field that holds one value at a time then shows two values or more, and one that holds several gained one.
 */
export function changedDuring(lines: readonly StretchLine[], { from, to }: { from: number; to: number }): AskedPredicate[] {
  const within = (at: number): boolean => from < at && at < to
  return RECORD_FIELDS.filter((field) =>
    lines.some((line) => line.field === field && line.stretch.basis === "recorded" && within(Date.parse(line.stretch.validFrom)))
  )
}

function fieldLines(predicate: AskedPredicate, facts: readonly DatedFact[]): StretchLine[] {
  if (unsettled(facts)) return []
  // Of several values at once no stretch names what ended it, so the day it ended is not known: only those that hold are said.
  const said = facts.filter((fact) => fact.status === "asserted" && (fact.single || fact.validTo === null))
  const lines = said.toReversed().map((stretch) => {
    const line = recordLine(predicate, stretch, facts)
    return line === undefined ? undefined : { field: predicate, stretch, line }
  })
  return lines.every((line): line is StretchLine => line !== undefined) ? lines : []
}

function recordLine(predicate: AskedPredicate, fact: DatedFact, facts: readonly DatedFact[]): RecordLine | undefined {
  const value = valueOf(fact)
  if (value === undefined) return undefined
  // Only a change the source recorded has a day it began on that the item's text writes; a value a version showed began before it.
  const began = fact.basis === "recorded" ? `from ${dayOf(fact.validFrom)}` : fact.basis === "created" ? "from when it was made" : undefined
  const until = endedOn(fact, facts)
  const end = until === null ? "holds today" : until === undefined ? "until a later change" : `until ${until}`
  const span = began === undefined ? end : typeof until === "string" ? `${began} ${end}` : `${began}, ${end}`
  return {
    text: `${FIELD_NAMES[predicate]}: ${value ?? WORDS[predicate].was}, ${span}`,
    values: value === null ? [] : [value],
    at: dayOf(fact.validFrom),
    ownTime: fact.basis !== "observed",
    holds: fact.validTo === null
  }
}

/** The day a stretch ended on where the change that ended it was recorded; null while it holds, undefined where the day is not known. */
function endedOn({ validTo, closedBy }: DatedFact, facts: readonly DatedFact[]): string | null | undefined {
  if (validTo === null) return null
  return facts.find((fact) => fact.episodeId === closedBy)?.basis === "recorded" ? dayOf(validTo) : undefined
}

function dayOf(time: string): string {
  return time.slice(0, 10)
}
