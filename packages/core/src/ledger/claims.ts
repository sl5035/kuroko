import type { ObjectRef } from "../store/events"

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
