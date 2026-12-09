import type { ClaimOp, EffectiveBasis, ValueKind } from "../store/claims"
import type { ObjectRef } from "../store/events"
import type { ObjectClaim } from "./facts"
import { claimIdOf, identityIdOf } from "./ids"
import { holdsOneValue, TIERS, type PREDICATES } from "./predicates"

/** Names the rules below. A claim's derivation carries it, so that claims read under other rules can be told from these. */
export const CLAIMS_VERSION = "item-claims-1"

/** The fields of an issue or a pull request that the timeline reads, by the names every source writes them under. */
export const ITEM_FIELDS = { owner: "assignee", status: "status", dueDate: "dueDate" } as const

/** One change as an item's own record holds it: the source's words for each side, and its ids where it gives any. */
export interface RecordedChange {
  field: string
  from: string | null
  to: string | null
  at: string
  /** Whoever made the change, by the id their source's events name a person by; null for anyone else. */
  actorRef: string | null
  /** For a change of owner, the person's id as `actorRef` has it, and null for anything else; for a status, the state's id. */
  fromRef?: string | null
  toRef?: string | null
  fromCategory?: string | null
  toCategory?: string | null
}

/** One stored version of an issue or a pull request: as much of it as says who owns it, what state it is in and when it is due. */
export interface ItemVersion {
  /** The version's place in the log. */
  eventSeq: number
  occurredAt: string
  /** When the item was made at its source. */
  createdAt: string
  fields: Readonly<Record<string, string | number | boolean | null>>
  /** The ids behind `fields`. An entry of `assignee` is a person's id as `actorRef` has it, and null for anything else. */
  refs?: { assignee?: readonly (string | null)[]; status?: string }
  statusCategory?: string | null
  /** In the source's own order: the whole history, or only what the version brought. */
  changes: readonly RecordedChange[]
}

/** An issue or a pull request as the log holds it. */
export interface ItemRecord extends ObjectRef {
  /** The id of the item's entity, which its claims are about. */
  subjectId: string
  /** Every version whose content the log holds, oldest first. */
  versions: readonly ItemVersion[]
  /** Names this reading of the item; every claim carries it. */
  derivationId: string
}

export interface ItemClaims {
  claims: ObjectClaim[]
  /** Changes whose earlier side is not what the record gave until then; each was taken at its later side all the same. */
  disagreements: number
}

/** The name of a property the timeline keeps facts about. */
type Predicate = keyof typeof PREDICATES

/** A value as a claim carries it: what code compares, what a person reads, and a state's category. */
interface Value {
  kind: ValueKind
  key: string
  text: string
  category: string | null
}

/** Where in an item's record something is said. */
interface Place {
  /** Its number in the item's whole record, which orders what is said at one instant. */
  ordinal: number
  at: string
  /** The place in the log of the newest version that says it. */
  eventSeq: number
}

/** One entry of an item's whole record: a change, or what one version itself says holds. */
export type RecordEntry = Place & ({ change: RecordedChange } | { version: ItemVersion })

/** Something said of one property, and whoever made the change that says it. */
interface Saying extends Place {
  actorRef: string | null
}

/** What one entry of the record says of one property: the two sides of a change, or the values a version says hold. */
type Spoken = Saying & ({ from: Value; to: Value } | { holds: Value[] })

/** One thing a line is told, in the record's order: a change, or with no `from` what a version says holds. */
interface Told extends Saying {
  from?: Value
  to: Value
}

/** One value a line takes, and how its time is known. */
interface Step extends Saying {
  basis: EffectiveBasis
  value: Value
}

/** What reads one property out of a change and out of a version. */
interface Property {
  predicate: Predicate
  field: string
  /** The value one side of a change names, or `UNREADABLE`. */
  side(name: string | null, ref: string | null, category: string | null): Value | typeof UNREADABLE
  /** The values a version itself gives, none where the property is empty; undefined where the version does not speak of it. */
  stated(version: ItemVersion): Value[] | typeof UNREADABLE | undefined
}

// Stands for a value code cannot compare, such as a person who has a name and no id.
const UNREADABLE = "unreadable"
const NOTHING: Value = { kind: "none", key: "", text: "", category: null }
const DAY = /^\d{4}-\d{2}-\d{2}$/
// What stands between the names of several owners in the one field that names them.
const NAMES_BETWEEN = ", "

/**
 * The claims an item's own record makes about who owns it, what state it is in and when it is due, read from every version
 * the log holds of it. The same versions give the same claims in whatever order they arrived.
 */
export function claimsOfItem(item: ItemRecord): ItemClaims {
  const createdAt = item.versions.at(-1)?.createdAt
  if (createdAt === undefined) return { claims: [], disagreements: 0 }
  const entries = recordOf(item.versions)
  // A record that holds a change was read from the source's history: what it shows no change of has held since the item was made.
  const holdsChanges = entries.some((entry) => "change" in entry)
  const claims: ObjectClaim[] = []
  let disagreements = 0
  for (const property of propertiesOf(item)) {
    const { predicate } = property
    // A value code cannot compare would make the line wrong from there on: the item then says nothing of the property.
    const spoken = spokenOf(entries, property)
    if (spoken === UNREADABLE) continue
    if (holdsOneValue(predicate, item.source)) {
      const told = toldOfOne(spoken)
      if (told === UNREADABLE) continue
      const line = lineOf(told, createdAt, holdsChanges)
      disagreements += line.disagreements
      for (const step of line.steps) claims.push(claimOf(item, predicate, "set", step))
      continue
    }
    for (const told of toldOfEach(spoken)) {
      // Whether a source writes a change for an owner the item was made with is not known: one no change names is only seen.
      const line = lineOf(told, createdAt, false)
      disagreements += line.disagreements
      claims.push(...addsAndRemoves(item, predicate, line.steps))
    }
  }
  return { claims, disagreements }
}

/**
 * The item's whole record in the source's order, each entry numbered from 1: the changes of every version, each once however
 * many versions repeat it, and after the changes a version brought, what that version itself says holds.
 */
export function recordOf(versions: readonly ItemVersion[]): RecordEntry[] {
  const changes = new Map<string, { at: string; home: number; index: number; eventSeq: number; change: RecordedChange }>()
  for (const [home, version] of versions.entries()) {
    const seen = new Map<string, number>()
    for (const [index, change] of version.changes.entries()) {
      const { field, at, from, to, fromRef, toRef } = change
      // Each side by its id where the source gives one: a person or a state that was renamed is still one change in every version.
      const sides = JSON.stringify([field, at, fromRef ?? from, toRef ?? to])
      // The same sides twice in one version are two changes: a person assigned, unassigned and assigned again within a second.
      const nth = (seen.get(sides) ?? 0) + 1
      seen.set(sides, nth)
      const name = JSON.stringify([sides, nth])
      const first = changes.get(name)
      // Placed where the first version to carry it has it, and read from the newest that does.
      changes.set(name, { at, home: first?.home ?? home, index: first?.index ?? index, eventSeq: version.eventSeq, change })
    }
  }
  const stated = versions.map((version, home) => {
    return { at: version.occurredAt, home, index: version.changes.length, eventSeq: version.eventSeq, version }
  })
  return [...changes.values(), ...stated]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.home - b.home || a.index - b.index))
    .map(({ home: _home, index: _index, ...entry }, place) => ({ ...entry, ordinal: place + 1 }))
}

/** What each entry of the record says of one property, or `UNREADABLE` when any of them names a value code cannot compare. */
function spokenOf(entries: readonly RecordEntry[], { field, side, stated }: Property): Spoken[] | typeof UNREADABLE {
  const spoken: Spoken[] = []
  for (const entry of entries) {
    if ("change" in entry) {
      const { change, ...place } = entry
      if (change.field !== field) continue
      const from = side(change.from, change.fromRef ?? null, change.fromCategory ?? null)
      const to = side(change.to, change.toRef ?? null, change.toCategory ?? null)
      if (from === UNREADABLE || to === UNREADABLE) return UNREADABLE
      spoken.push({ ...place, actorRef: change.actorRef, from, to })
    } else {
      const { version, ...place } = entry
      const holds = stated(version)
      if (holds === UNREADABLE) return UNREADABLE
      if (holds !== undefined) spoken.push({ ...place, actorRef: null, holds })
    }
  }
  return spoken
}

/** What the record tells of a property that holds one value at a time, or `UNREADABLE` when a version gives it several. */
function toldOfOne(spoken: readonly Spoken[]): Told[] | typeof UNREADABLE {
  const told: Told[] = []
  for (const said of spoken) {
    if ("holds" in said) {
      const { holds, ...place } = said
      if (holds.length > 1) return UNREADABLE
      told.push({ ...place, to: holds[0] ?? NOTHING })
    } else {
      told.push(said)
    }
  }
  return told
}

/**
 * What the record tells of a property that holds several values at once: for each value it ever names, a line of its own
 * that says when the value stood and when it did not.
 */
function toldOfEach(spoken: readonly Spoken[]): Told[][] {
  const lines = new Map<string, Told[]>()
  for (const said of spoken) {
    for (const value of "holds" in said ? said.holds : [said.from, said.to]) {
      if (value.kind !== NOTHING.kind) lines.set(value.key, [])
    }
  }
  for (const said of spoken) {
    for (const [key, told] of lines) {
      if ("holds" in said) {
        const { holds, ...place } = said
        told.push({ ...place, to: holds.find((held) => held.key === key) ?? NOTHING })
      } else {
        const { from, to, ...place } = said
        const leaves = from.key === key
        const joins = to.key === key
        // A change that names the value on neither side, or on both, tells its line nothing.
        if (leaves !== joins) told.push({ ...place, from: leaves ? from : NOTHING, to: joins ? to : NOTHING })
      }
    }
  }
  return [...lines.values()]
}

/**
 * The values one line takes, in order: what held when the item was made, then each change, and what a version says wherever
 * the line gives nothing or another value. With no change, the line began when the item was made only where `sinceMade`.
 */
function lineOf(told: readonly Told[], createdAt: string, sinceMade: boolean): { steps: Step[]; disagreements: number } {
  const steps: Step[] = []
  let disagreements = 0
  const [first] = told
  if (first === undefined) return { steps, disagreements }
  // What held when the item was made is the earlier side of the line's first change; with none, what the oldest version shows.
  const origin = told.find((each) => each.from !== undefined) ?? (sinceMade ? first : undefined)
  if (origin !== undefined) {
    // Never after the first thing the record tells: a change dated before the item was made is still its first.
    const began = createdAt < first.at ? createdAt : first.at
    steps.push({ ordinal: 0, at: began, eventSeq: origin.eventSeq, actorRef: null, basis: "created", value: origin.from ?? origin.to })
  }
  for (const { from, to, ...place } of told) {
    const holds = steps.at(-1)?.value
    if (from === undefined) {
      if (same(holds, to)) continue
      steps.push({ ...place, basis: "observed", value: to })
    } else {
      if (same(from, to)) continue
      if (!same(holds, from)) disagreements += 1
      steps.push({ ...place, basis: "recorded", value: to })
    }
  }
  return { steps, disagreements }
}

/** A step of a line as the claim the timeline stores: the tracker's own word, read by code. */
function claimOf(
  item: ItemRecord,
  predicate: Predicate,
  op: ClaimOp,
  { value, ordinal, at, eventSeq, actorRef, basis }: Step
): ObjectClaim {
  const { accountId, source, objectId, subjectId, derivationId } = item
  return {
    id: claimIdOf({ accountId, source, objectId, subjectId, predicate, op, valueKey: value.key, effectiveFrom: at, ordinal }),
    subjectId,
    predicate,
    op,
    ordinal,
    eventSeq,
    valueKind: value.kind,
    valueKey: value.key,
    valueText: value.text,
    valueCategory: value.category,
    effectiveFrom: at,
    effectiveBasis: basis,
    assertedAt: at,
    actorIdentityId: actorRef === null ? null : identityIdOf(accountId, source, actorRef),
    tier: TIERS.tracker,
    method: "code",
    quote: null,
    derivationId
  }
}

/** The claims of the line of one of several values: the value is added at each step that has it, and taken away where it stood. */
function addsAndRemoves(item: ItemRecord, predicate: Predicate, steps: readonly Step[]): ObjectClaim[] {
  const claims: ObjectClaim[] = []
  let stands: Value | undefined
  for (const step of steps) {
    if (step.value.kind !== NOTHING.kind) {
      claims.push(claimOf(item, predicate, "add", step))
      stands = step.value
    } else if (stands !== undefined) {
      // Only a value that stands can be taken away: that it was not there before it first came needs no saying.
      claims.push(claimOf(item, predicate, "remove", { ...step, value: stands }))
      stands = undefined
    }
  }
  return claims
}

// By the key alone, as the fold compares: a state is one value under one key, whatever category a change gives it.
// A line that has taken no value yet gives `undefined`, which no value is the same as.
function same(a: Value | undefined, b: Value): boolean {
  return a?.key === b.key
}

/** How each of the three properties is read out of an item of this account and source. */
function propertiesOf({ accountId, source }: ObjectRef): Property[] {
  const person = (ref: string, name: string): Value => {
    return { kind: "identity", key: identityIdOf(accountId, source, ref), text: name, category: null }
  }
  const state = (name: string | null, ref: string | null, category: string | null): Value | typeof UNREADABLE => {
    if (name === null && ref === null) return NOTHING
    const key = ref ?? name?.toLowerCase() ?? ""
    return key === "" ? UNREADABLE : { kind: "category", key, text: name ?? "", category }
  }
  const day = (name: string | null): Value | typeof UNREADABLE => {
    if (name === null) return NOTHING
    return DAY.test(name) ? { kind: "date", key: name, text: name, category: null } : UNREADABLE
  }
  // The people a version gives as owners, by the ids beside its fields.
  const owners = ({ fields, refs }: ItemVersion): Value[] | typeof UNREADABLE | undefined => {
    const names = fields[ITEM_FIELDS.owner]
    const ids = refs?.assignee
    if (ids === undefined && names === undefined) return undefined
    // With no id, a name is somebody code cannot compare: only a version that names nobody says that nobody owns the item.
    if (ids === undefined || ids.length === 0) return (names ?? null) === null ? [] : UNREADABLE
    const split = typeof names !== "string" ? [] : ids.length === 1 ? [names] : names.split(NAMES_BETWEEN)
    // Names that are not as many as the ids say nothing of which name is whose.
    const each = split.length === ids.length ? split : []
    const people: Value[] = []
    for (const [index, id] of ids.entries()) {
      if (id === null) return UNREADABLE
      people.push(person(id, each[index] ?? ""))
    }
    return people
  }
  // The one value a version's field gives, or none where it holds none; a field that is neither text nor null cannot be read.
  const oneOrNone = (
    name: string | number | boolean | null | undefined,
    read: (name: string | null) => Value | typeof UNREADABLE
  ): Value[] | typeof UNREADABLE | undefined => {
    if (name === undefined) return undefined
    const said = name === null || typeof name === "string" ? read(name) : UNREADABLE
    return said === UNREADABLE ? UNREADABLE : said.kind === NOTHING.kind ? [] : [said]
  }
  return [
    // A name with no id of a person is somebody code cannot tell from anybody else of that name.
    {
      predicate: "owner",
      field: ITEM_FIELDS.owner,
      side: (name, ref) => (ref !== null ? person(ref, name ?? "") : name === null ? NOTHING : UNREADABLE),
      stated: owners
    },
    {
      predicate: "status",
      field: ITEM_FIELDS.status,
      side: state,
      stated: ({ fields, refs, statusCategory }) => {
        return oneOrNone(fields[ITEM_FIELDS.status], (name) => state(name, refs?.status ?? null, statusCategory ?? null))
      }
    },
    { predicate: "due_date", field: ITEM_FIELDS.dueDate, side: day, stated: ({ fields }) => oneOrNone(fields[ITEM_FIELDS.dueDate], day) }
  ]
}
