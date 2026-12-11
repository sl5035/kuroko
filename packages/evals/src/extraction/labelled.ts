import { emitWorkspace } from "../workspaces/emit"
import { SMALL_WORLD } from "../workspaces/small"
import type { Happening } from "../world/timeline"
import type { World } from "../world/world"
import { ADDED_STATES, LABELLED_ITEMS, SAMPLE_UNITS, SPOKEN_MEETINGS, SPOKEN_UNITS, WRITTEN_UNITS } from "./units"

/** What a correct reading of a unit keeps: a statement on a line, about an item or a question, of a value. */
export interface GoldStatement {
  line: number
  predicate: "owner" | "status" | "due_date" | "decision"
  /** An item's key, or null for a decision on a question no item covers. */
  subject: string | null
  /** A person's name, a status's category, a day, or the number, day or choice a decision settles. */
  value: string
}

/**
 * What a careless reading takes from a line, by name: a guess holds a condition too, a relative date is counted from another day, a number
 * cut is a time or date taken from inside a number, and a spoken commitment is one taken on in a call, though nothing records who speaks.
 */
export const TEMPTATIONS = [
  "work_as_ownership",
  "plan_as_status",
  "question",
  "guess",
  "suggestion",
  "hearsay",
  "unclear_it",
  "stitched_quote",
  "relative_date",
  "number_cut",
  "decision_without_item",
  "spoken_commitment",
  "misheard_name"
] as const
export type Temptation = (typeof TEMPTATIONS)[number]

/** A line on which a careless reading keeps what a correct one does not. */
export interface TemptingLine {
  line: number
  tempts: Temptation
}

export interface LabelledUnit {
  id: string
  /** An object of the unit, by which `dev.extractUnit` names it. */
  holds: { source: string; objectId: string }
  gold: GoldStatement[]
  tempts: TemptingLine[]
}

/** The small world, and in the weeks after its last day the items, messages, comments, documents and meetings of the labelled units. */
export function extractionWorld(): World {
  const added = [...LABELLED_ITEMS, ...WRITTEN_UNITS.flatMap((unit) => unit.happenings), ...SPOKEN_MEETINGS].toSorted(byTime)
  return {
    ...SMALL_WORLD,
    name: "labelled",
    description: `${SMALL_WORLD.description} Then three more weeks of its team's work, written to label what a reading for claims keeps.`,
    end: "2026-11-30T23:59:59.999Z",
    states: [...SMALL_WORLD.states, ...ADDED_STATES],
    timeline: [...SMALL_WORLD.timeline, ...added]
  }
}

/** Every labelled unit, by the object of the labelled world's sources it holds; throws for a thing the world does not have. */
export function labelledUnits(): LabelledUnit[] {
  const { objects } = emitWorkspace(extractionWorld())
  return [...SAMPLE_UNITS, ...WRITTEN_UNITS, ...SPOKEN_UNITS].map(({ id, holds, gold, tempts }) => {
    const object = objects.get(holds)
    if (object === undefined) throw new Error(`the labelled unit ${id} holds ${JSON.stringify(holds)}, which the world does not have`)
    return { id, holds: { source: object.source, objectId: object.objectId }, gold, tempts }
  })
}

// The sort is stable, so what happens at one moment stays in the order it is listed.
function byTime(first: Happening, second: Happening): number {
  if (first.at === second.at) return 0
  return first.at < second.at ? -1 : 1
}
