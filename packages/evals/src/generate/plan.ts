import { weekdayFrom, weekdaysIn } from "./calendar"
import type { Draw } from "./draw"
import type { TaskIdea, Theme, Topic } from "./themes"

/** The last day of a world: it runs for twelve weeks. */
export const LAST_DAY = 83
/** How many people a world has: a lead, the author of the design document, and those who own the tasks with that author. */
export const TEAM_SIZE = 8
const LEAD = 0
// How far each task moves through the states, most of them at least two states on; a world shuffles the list over its tasks.
const STEPS = [3, 3, 2, 3, 2, 1, 2, 0, 3, 1, 2, 3]
// How the last change of an owner or a due date is told, each mode as often as it is listed here.
const LAST_CHANGE = ["said", "said", "said", "said", "implied", "implied", "implied", "silent", "silent", "silent"] as const
// The same for a move to another state: the last one, and one that another follows.
const LAST_MOVE = ["said", "said", "implied", "implied", "silent", "silent", "silent"] as const
const EARLIER_MOVE = ["said", "said", "implied", "silent"] as const
// The share of the changes that are told which are told in a meeting, where one is held in time.
const IN_A_MEETING = 0.35
// The share said outright among the changes another one follows, which are always told.
const SAID_OUTRIGHT = 0.55
// The share of told changes after which the design document goes on saying the old value: of the last ones, and of the others.
const LEFT_STALE = 0.1
const LEFT_STALE_EARLIER = 0.2

/** How a change is told: outright, to be understood from what is said, or nowhere but in the tracker. */
export type Mode = "said" | "implied" | "silent"
export type Medium = "chat" | "meeting"

export interface Change {
  day: number
  /** The new value: a person's place in the team, a day of the world, or a state's place among the tracker's states. */
  to: number
  mode: Mode
  medium: Medium
  /** Whether the design document is brought up to date; otherwise it goes on saying what it said. */
  documented: boolean
}

export interface TaskPlan {
  key: string
  idea: TaskIdea
  createdDay: number
  /** Where its first owner and due date are said outside the tracker; the design document lists every task of the first day as well. */
  introducedIn: Medium | "document"
  owner: number
  dueDay: number
  owners: Change[]
  dues: Change[]
  /** Each move to the next state, the first of them out of the state every task begins in. */
  states: Change[]
}

export interface DecisionPlan {
  topic: Topic
  first: { day: number; value: string; where: Medium | "document" }
  /** Whether the design document has a section on the topic: always when it was settled there. */
  recorded: boolean
  second?: { day: number; value: string; where: Medium; documented: boolean }
  /** A value that is proposed and not adopted, for one topic of a world. */
  refused?: { day: number; value: string }
}

/** The days on which the team meets: one weekday of every week after the first. */
export function syncDays(draw: Draw): number[] {
  const weekday = draw.between(1, 3)
  return Array.from({ length: 11 }, (_, week) => (week + 1) * 7 + weekday)
}

export function planTasks(draw: Draw, theme: Theme, prefix: string, meetingDays: readonly number[]): TaskPlan[] {
  const count = draw.between(10, 12)
  const ideas = draw.shuffled(theme.tasks).slice(0, count)
  const madeLater = draw.between(2, 3)
  const owners = draw.shuffled(Array.from({ length: TEAM_SIZE - 1 }, (_, index) => index + 1))
  const ownerChanges = draw.shuffled(counts(count, draw.between(2, 3), draw.between(3, 4)))
  const dueChanges = draw.shuffled(counts(count, draw.between(1, 2), draw.between(3, 4)))
  const steps = draw.shuffled(STEPS.slice(0, count))
  // Sorted, so that a task made later has a later key, as a tracker numbers them.
  const laterDays = Array.from({ length: madeLater }, () => draw.pick(weekdaysIn(6, 20))).sort((one, other) => one - other)
  let number = draw.between(1, 8) * 100 + draw.between(1, 40)
  const tasks = ideas.map((idea, index): TaskPlan => {
    number += draw.between(1, 3)
    const createdDay = laterDays[index - (count - madeLater)] ?? 0
    const owner = owners[index % owners.length] ?? 1
    const dueDay = draw.pick(weekdaysIn(createdDay + 24, createdDay + 52))
    const reassigned = planOwners(draw, ownerChanges[index] ?? 0, createdDay, owner, meetingDays)
    const moved = planDues(draw, dueChanges[index] ?? 0, createdDay, dueDay, meetingDays)
    const lastChange = Math.max(createdDay, ...reassigned.map((change) => change.day), ...moved.map((change) => change.day))
    return {
      key: `${prefix}-${number}`,
      idea,
      createdDay,
      introducedIn: createdDay === 0 ? draw.pick(["chat", "chat", "meeting", "meeting", "document"] as const) : "chat",
      owner,
      dueDay,
      owners: reassigned,
      dues: moved,
      states: planStates(draw, steps[index] ?? 0, createdDay, lastChange)
    }
  })
  // A question on a state of today needs the state before it said in a text that stays: four tasks are sure to have that.
  const twice = tasks.filter((task) => task.states.length >= 2).slice(0, 4)
  for (const task of twice) {
    const before = task.states.at(-2)
    if (before !== undefined) before.mode = "said"
  }
  return tasks
}

/** For each of `count` tasks how often a field changes: `twos` of them twice, `ones` once, the others never. */
function counts(count: number, twos: number, ones: number): number[] {
  return Array.from({ length: count }, (_, index) => (index < twos ? 2 : index < twos + ones ? 1 : 0))
}

/** A change's telling: the last change of a field may be in the tracker alone, an earlier one is always told, so its value stays in a text. */
function telling(draw: Draw, last: boolean): Pick<Change, "mode" | "documented"> {
  const mode = last ? draw.pick(LAST_CHANGE) : toldMode(draw)
  return { mode, documented: mode !== "silent" && !draw.chance(last ? LEFT_STALE : LEFT_STALE_EARLIER) }
}

function toldMode(draw: Draw): Mode {
  return draw.chance(SAID_OUTRIGHT) ? "said" : "implied"
}

/** A day for a change between two days, on a day the team meets where it is to be told in a meeting and one lies between. */
function dayAndMedium(draw: Draw, low: number, high: number, mode: Mode, meetingDays: readonly number[]): Pick<Change, "day" | "medium"> {
  const meetings = meetingDays.filter((day) => day >= low && day <= high)
  if (mode !== "silent" && meetings.length > 0 && draw.chance(IN_A_MEETING)) return { day: draw.pick(meetings), medium: "meeting" }
  return { day: draw.pick(weekdaysIn(low, Math.max(low + 4, high))), medium: "chat" }
}

function planOwners(draw: Draw, times: number, createdDay: number, owner: number, meetingDays: readonly number[]): Change[] {
  const changes: Change[] = []
  const had = [LEAD, owner]
  for (let index = 0; index < times; index++) {
    const last = index === times - 1
    const told = telling(draw, last)
    const earlier = changes.at(-1)
    const [low, high] = earlier === undefined ? [createdDay + 6, times === 2 ? 34 : 72] : [earlier.day + 14, 74]
    const to = draw.pick(Array.from({ length: TEAM_SIZE }, (_, person) => person).filter((person) => !had.includes(person)))
    had.push(to)
    changes.push({ ...dayAndMedium(draw, low, high, told.mode, meetingDays), to, ...told })
  }
  return changes
}

function planDues(draw: Draw, times: number, createdDay: number, dueDay: number, meetingDays: readonly number[]): Change[] {
  const changes: Change[] = []
  let due = dueDay
  for (let index = 0; index < times; index++) {
    const last = index === times - 1
    const told = telling(draw, last)
    const earlier = changes.at(-1)
    const [low, high] =
      earlier === undefined ? [createdDay + 8, Math.min(due, times === 2 ? 40 : 74)] : [earlier.day + 10, Math.min(due + 2, 76)]
    const when = dayAndMedium(draw, low, high, told.mode, meetingDays)
    // A date is never moved to a day that is already past.
    due = weekdayFrom(Math.max(due, when.day) + draw.pick([3, 4, 7, 7, 7, 14, 14, 21]))
    changes.push({ ...when, to: due, ...told })
  }
  return changes
}

/** The moves of a task through the states, the last of them after everything else that changes of it. */
function planStates(draw: Draw, steps: number, createdDay: number, lastChange: number): Change[] {
  const windows: ((before: number) => [number, number])[] = [
    () => [createdDay + 1, createdDay + 10],
    (before) => [before + 5, 68],
    (before) => [Math.max(before + 3, lastChange + 1), LAST_DAY - 1]
  ]
  const changes: Change[] = []
  for (const [index, window] of windows.slice(0, steps).entries()) {
    const days = weekdaysIn(...window(changes.at(-1)?.day ?? createdDay))
    if (days.length === 0) break
    changes.push({ day: draw.pick(days), to: index + 1, mode: "silent", medium: "chat", documented: false })
  }
  for (const [index, change] of changes.entries()) {
    const last = index === changes.length - 1
    change.mode = draw.pick(last ? LAST_MOVE : EARLIER_MOVE)
  }
  return changes
}

export function planDecisions(draw: Draw, theme: Theme, meetingDays: readonly number[]): DecisionPlan[] {
  const count = draw.between(4, 5)
  const replaced = draw.between(2, 3)
  const wheres = draw.shuffled(["chat", "meeting", "document", draw.pick(["chat", "meeting"] as const), "document"] as const)
  const refusedAt = draw.between(0, count - 1)
  return draw
    .shuffled(theme.topics)
    .slice(0, count)
    .map((topic, index): DecisionPlan => {
      const [value = "", next = "", other = ""] = draw.shuffled(topic.values)
      const where = wheres[index] ?? "chat"
      const day =
        where === "document"
          ? 1
          : where === "chat"
            ? draw.pick(weekdaysIn(2, 30))
            : draw.pick(meetingDays.filter((meeting) => meeting <= 35))
      const recorded = where === "document" || draw.chance(0.5)
      const again = draw.chance(0.4)
        ? draw.pick(meetingDays.filter((meeting) => meeting >= day + 10 && meeting <= 76))
        : draw.pick(weekdaysIn(day + 10, 76))
      const medium: Medium = meetingDays.includes(again) ? "meeting" : "chat"
      // A value that only the document stated stays there when it is replaced: it would be written nowhere otherwise.
      const documented = recorded && where !== "document" && draw.chance(0.5)
      const second = index < replaced ? { day: again, value: next, where: medium, documented } : undefined
      const refusedDays = weekdaysIn(day + 3, 78).filter((free) => free !== second?.day)
      return {
        topic,
        first: { day, value, where },
        recorded,
        ...(second === undefined ? {} : { second }),
        ...(index === refusedAt ? { refused: { day: draw.pick(refusedDays), value: other } } : {})
      }
    })
}
