import { isWeekday, weekdaysIn } from "../calendar"
import type { Draw } from "../draw"
import { syncDays } from "../plan"
import type { TeamSet } from "./pools"
import { TEAM_THEMES, type TeamTheme, type TeamTopic } from "./topics"

/** How many projects a team runs at once, and how many people it has between them. */
export const PROJECTS = 6
export const POOL_SIZE = 20
/** How often each of a project's eight decisions changes: three once, two twice, one four times, and two never. */
export const CHANGE_COUNTS = [1, 1, 1, 2, 2, 4, 0, 0] as const
// The last weekday of the twelve weeks is day 81; a later line of a decision needs a weekday after its last change.
const LAST_WORKDAY = 81
const LATEST_CHANGE = 79
// A change keeps this many days from the statement before it and the one after it.
const GAP = 5
// Where the document is saved again after a change or not at all, the change falls late enough for the save to come before it.
const CONTAINER_CHANGES_FROM = 44
const RESAVED_WITHIN = 8
const DOCUMENT_KINDS = ["design", "design notes", "plan", "proposal"] as const

export type Place = "chat" | "meeting" | "document"
export type Spoken = Exclude<Place, "document">
export type Wording = "same" | "other" | "reference"
export type LookAlikeKind = "echo" | "proposal" | "narrower"

export interface ChangePlan {
  day: number
  place: Place
  wording: Wording
  value: string
}

export interface DecisionPlan {
  topic: TeamTopic
  /** What the world calls the decision: the project's slug and the topic's name. */
  key: string
  first: { day: number; place: Place; value: string }
  /** Oldest first; the last of them is the value that holds at the end. */
  changes: ChangePlan[]
  /** A later line that changes nothing, after the last change: an echo of the old value, a proposal nobody takes up, or a narrower case. */
  lookAlike?: { kind: LookAlikeKind; day: number; place: Spoken; value: string }
  /**
   * For a decision first written in the document and changed last in chat or a meeting: true where the document is saved
   * again after that change, still holding the old value, and false where it is not saved again; null for the others.
   */
  stale: boolean | null
  /** The day the document is saved again after the last change, where `stale` is true. */
  resaved?: number
}

export interface ProjectPlan {
  index: number
  team: TeamTheme
  name: string
  slug: string
  prefix: string
  channel: string
  documentKind: string
  /** Places in the team's pool: the lead, the author of the design document, then six more. */
  people: number[]
  meetingDays: number[]
  /** The last day the design document may be saved, so that no save follows a change that is to leave no stale copy. */
  lastSave: number
  /** Days the document gains a note that touches no decision. */
  noteDays: number[]
  decisions: DecisionPlan[]
}

/** The planned shares the labels of a workspace's questions add up to; each holds exactly in every workspace. */
export const PLANNED_SHARES = {
  firstPlace: { chat: 1 / 3, meeting: 1 / 3, document: 1 / 3 },
  lastChangePlace: { chat: 1 / 3, meeting: 1 / 3, document: 1 / 3 },
  lastChangeWording: { same: 1 / 3, other: 1 / 3, reference: 1 / 3 },
  staleContainer: { stale: 1 / 2, control: 1 / 2 },
  lookAlike: { echo: 1 / 6, proposal: 1 / 6, narrower: 1 / 6, none: 1 / 2 }
} as const

/** Plans a team's twelve weeks: six projects with a theme each, their people, and their decisions with every change and later line. */
export function planTeam(draw: Draw, set: TeamSet): ProjectPlan[] {
  const themes = draw.shuffled(TEAM_THEMES[set]).slice(0, PROJECTS)
  const pool = draw.shuffled(Array.from({ length: POOL_SIZE }, (_, place) => place))
  // Two projects of the six have two decisions each whose document is or is not saved again, the other four one each.
  const containers = draw.shuffled([2, 2, 1, 1, 1, 1])
  const roles = containerRoles(draw, containers)
  const lookAlikes = lookAlikeDecks(draw)
  return themes.map((team, index): ProjectPlan => {
    const name = draw.pick(team.theme.projects)
    const [lead = 0, author = 1] = [pool[index * 2], pool[index * 2 + 1]]
    const others = draw.shuffled(pool.filter((person) => person !== lead && person !== author)).slice(0, 6)
    const meetingDays = syncDays(draw)
    const slots = placeSlots(draw, index, containers[index] ?? 1)
    const stale = roles[index] ?? false
    const decisions = planDecisions(draw, team, slugOf(name), meetingDays, slots, stale, lookAlikes)
    const lastSave = Math.min(LAST_WORKDAY, ...decisions.flatMap((decision) => (decision.stale === false ? [lastDay(decision) - 1] : [])))
    return {
      index,
      team,
      name,
      slug: slugOf(name),
      prefix: draw.pick(team.theme.prefixes),
      channel: draw.pick(team.theme.channels),
      documentKind: draw.pick(DOCUMENT_KINDS),
      people: [lead, author, ...others],
      meetingDays,
      lastSave,
      noteDays: draw.shuffled(weekdaysIn(3, lastSave)).slice(0, draw.between(1, 2)),
      decisions
    }
  })
}

export function slugOf(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")
}

/** The day of a decision's last statement: its last change, or its first statement where it never changes. */
export function lastDay(decision: DecisionPlan): number {
  return decision.changes.at(-1)?.day ?? decision.first.day
}

/** Whether each project's decisions whose document is or is not saved again are of the first kind: half of them are. */
function containerRoles(draw: Draw, containers: readonly number[]): boolean[] {
  const pairs = containers.flatMap((count, index) => (count === 2 ? [index] : []))
  const singles = draw.shuffled(containers.flatMap((count, index) => (count === 1 ? [index] : [])))
  const [stalePair] = draw.shuffled(pairs)
  return containers.map((_, index) => index === stalePair || singles.slice(0, singles.length / 2).includes(index))
}

/** The kinds of later line, dealt to the decisions that get one: half of the changed ones and half of those that never change. */
function lookAlikeDecks(draw: Draw): { changed: LookAlikeKind[]; unchanged: LookAlikeKind[] } {
  const changed: LookAlikeKind[] = draw.shuffled([
    ...Array<LookAlikeKind>(8).fill("echo"),
    ...Array<LookAlikeKind>(5).fill("proposal"),
    ...Array<LookAlikeKind>(5).fill("narrower")
  ])
  const unchanged: LookAlikeKind[] = draw.shuffled([
    ...Array<LookAlikeKind>(3).fill("proposal"),
    ...Array<LookAlikeKind>(3).fill("narrower")
  ])
  return { changed, unchanged }
}

interface Slot {
  changes: number
  first: Place
  /** Where the last change is told and in what words; none for a decision that never changes. */
  last?: { place: Place; wording: Wording }
}

/**
 * Deals eight decisions their changes, first places (3, 3 and 2, the 2 going round the projects) and last places and wordings (two
 * each, never by reference in the document), drawn until exactly `containers` are first in the document and last changed elsewhere.
 */
function placeSlots(draw: Draw, project: number, containers: number): Slot[] {
  const places: Place[] = ["chat", "meeting", "document"]
  const firsts = places.flatMap((place, index) => Array<Place>(index === project % 3 ? 2 : 3).fill(place))
  const wordingsSpoken: Wording[] = ["reference", "reference", "same", "other"]
  for (;;) {
    const counts = draw.shuffled(CHANGE_COUNTS)
    const first = draw.shuffled(firsts)
    const lastPlaces = draw.shuffled<Place>(["chat", "chat", "meeting", "meeting", "document", "document"])
    const written = draw.shuffled<Wording>(["same", "other"])
    const spoken = draw.shuffled(wordingsSpoken)
    let changed = 0
    const slots = counts.map((changes, index): Slot => {
      const firstPlace = first[index] ?? "chat"
      if (changes === 0) return { changes, first: firstPlace }
      const place = lastPlaces[changed] ?? "chat"
      changed += 1
      const wording = (place === "document" ? written.shift() : spoken.shift()) ?? "same"
      return { changes, first: firstPlace, last: { place, wording } }
    })
    const eligible = slots.filter((slot) => slot.first === "document" && slot.last !== undefined && slot.last.place !== "document")
    if (eligible.length === containers) return slots
  }
}

function planDecisions(
  draw: Draw,
  team: TeamTheme,
  slug: string,
  meetingDays: readonly number[],
  slots: readonly Slot[],
  stale: boolean,
  lookAlikes: { changed: LookAlikeKind[]; unchanged: LookAlikeKind[] }
): DecisionPlan[] {
  const topics = draw.shuffled(team.topics)
  const withLater = new Set([
    ...draw.shuffled(slots.flatMap((slot, index) => (slot.changes > 0 ? [index] : []))).slice(0, 3),
    ...draw.shuffled(slots.flatMap((slot, index) => (slot.changes === 0 ? [index] : []))).slice(0, 1)
  ])
  const container = (slot: Slot): boolean => slot.first === "document" && slot.last !== undefined && slot.last.place !== "document"
  // The decisions whose document is not saved again settle the last day the document may be saved, so they are placed first.
  const lastDays = new Map<number, number>()
  for (const [index, slot] of slots.entries()) {
    if (!container(slot) || stale || slot.last === undefined) continue
    lastDays.set(index, dayFor(draw, slot.last.place, CONTAINER_CHANGES_FROM, LATEST_CHANGE, meetingDays))
  }
  const lastSave = Math.min(LAST_WORKDAY, ...[...lastDays.values()].map((day) => day - 1))
  return slots.map((slot, index): DecisionPlan => {
    const topic = topics[index]
    if (topic === undefined) throw new Error(`the theme of ${slug} has fewer topics than a project decides`)
    const values = draw.shuffled(topic.values)
    const first = firstOf(draw, slot, meetingDays, values[0] ?? "")
    const changes = changesOf(draw, slot, first.day, values, meetingDays, {
      last: lastDays.get(index),
      from: container(slot) ? CONTAINER_CHANGES_FROM : first.day + GAP * slot.changes + 1,
      lastSave
    })
    const plan: DecisionPlan = { topic, key: `${slug}/${topic.name}`, first, changes, stale: container(slot) ? stale : null }
    const last = changes.at(-1)?.day ?? first.day
    if (plan.stale === true) plan.resaved = draw.pick(weekdaysIn(last + 1, Math.min(last + RESAVED_WITHIN, LAST_WORKDAY)))
    if (withLater.has(index)) {
      const kind = (slot.changes > 0 ? lookAlikes.changed.shift() : lookAlikes.unchanged.shift()) ?? "proposal"
      // An echo says the value the last change replaced; the others a value the decision never had.
      const value = kind === "echo" ? (changes.at(-2)?.value ?? first.value) : (values[slot.changes + (kind === "proposal" ? 1 : 2)] ?? "")
      const later = meetingDays.filter((day) => day > last && day <= LAST_WORKDAY)
      const place: Spoken = later.length > 0 && draw.chance(0.5) ? "meeting" : "chat"
      const day = place === "meeting" ? draw.pick(later) : draw.pick(weekdaysIn(last + 1, LAST_WORKDAY))
      plan.lookAlike = { kind, day, place, value }
    }
    return plan
  })
}

/** The first statement: in the document's first version, or in chat or a meeting of the first weeks. */
function firstOf(draw: Draw, slot: Slot, meetingDays: readonly number[], value: string): DecisionPlan["first"] {
  if (slot.first === "document") return { day: 1, place: "document", value }
  // A decision that changes four times is settled early, so that its changes have room.
  const latest = slot.changes === 4 ? 12 : slot.changes > 0 ? 19 : 40
  return { day: dayFor(draw, slot.first, 2, Math.max(latest, (meetingDays[0] ?? 8) + 1), meetingDays), place: slot.first, value }
}

/**
 * A decision's changes, oldest first, a gap apart: the last on `last` where it is fixed, else from `from` on; one before it is told
 * in the document only where the decision was first written there, and none in the document falls after its last save.
 */
function changesOf(
  draw: Draw,
  slot: Slot,
  firstDay: number,
  values: readonly string[],
  meetingDays: readonly number[],
  bounds: { last: number | undefined; from: number; lastSave: number }
): ChangePlan[] {
  if (slot.last === undefined) return []
  const { place, wording } = slot.last
  const latest = place === "document" ? Math.min(LATEST_CHANGE, bounds.lastSave) : LATEST_CHANGE
  const lastDay = bounds.last ?? dayFor(draw, place, Math.min(bounds.from, latest), latest, meetingDays)
  const changes: ChangePlan[] = []
  let before = firstDay
  for (let index = 1; index < slot.changes; index++) {
    const room = slot.changes - index
    const high = lastDay - GAP * room
    const choices: Place[] = slot.first === "document" && high <= bounds.lastSave ? ["chat", "meeting", "document"] : ["chat", "meeting"]
    const between = draw.pick(choices)
    const day = dayFor(draw, between, Math.min(before + GAP, high), high, meetingDays)
    const words: Wording[] = between === "document" ? ["same", "other"] : ["same", "other", "reference"]
    changes.push({ day, place: between, wording: draw.pick(words), value: values[index] ?? "" })
    before = day
  }
  changes.push({ day: lastDay, place, wording, value: values[slot.changes] ?? "" })
  return changes
}

/** A day from `low` to `high` on which a statement can be made in a place: a meeting day for a meeting, else a weekday. */
function dayFor(draw: Draw, place: Place, low: number, high: number, meetingDays: readonly number[]): number {
  const meetings = meetingDays.filter((day) => day >= low && day <= high)
  if (place === "meeting" && meetings.length > 0) return draw.pick(meetings)
  const weekdays = weekdaysIn(low, high)
  if (weekdays.length > 0) return draw.pick(weekdays)
  // A range that holds no weekday is a weekend: the Monday after it.
  let day = Math.max(low, 0)
  while (!isWeekday(day)) day += 1
  return day
}
