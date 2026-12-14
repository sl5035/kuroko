import { seededRandom } from "@kuroko/core/bench"
import type { Person, TaskState, World } from "../world/world"
import { calendarFrom } from "./calendar"
import { drawFrom } from "./draw"
import { LAST_DAY, planDecisions, planTasks, syncDays, TEAM_SIZE } from "./plan"
import { ask, significantWords } from "./questions"
import { type Cast, tell, trackerId } from "./tell"
import { THEMES } from "./themes"
import { COMPANIES, FAMILY_NAMES, GIVEN_NAMES, NICKNAMES, STATE_NAMES } from "./wording"

// The first Monday a world may begin on; the last of them still ends before December 2026.
const EARLIEST_START = Date.UTC(2026, 5, 1)
const WEEK_MS = 7 * 86_400_000
const LATEST_START_WEEK = 14
const STATE_CATEGORIES = ["todo", "started", "started", "done"] as const
const TEAM_CHANNELS = ["general", "team-chat", "office", "watercooler"] as const
const DOCUMENT_KINDS = ["design", "plan", "design notes"] as const
// The two who write in the documents, the lead and the author of the design document, are the two the documents know.
const DOCUMENT_WRITERS = 2
const COMPANY_STRIDE = 5
const FAR_FROM_THE_KEYS = 100
// Titles no theme has a word of, for a world whose theme has no unused title that shares no word with its tasks.
export const NO_SUCH_TASKS = [
  "Kiosk firmware",
  "Printer drivers",
  "Barcode scanner",
  "Voicemail greeting",
  "Warranty lookup",
  "Seating chart"
] as const

/**
 * A made-up project that knows its own truth, the same for the same seed: about eight people, about eleven tasks and
 * twelve weeks in which owners, due dates, states and a few decisions change, told in chat, meetings and a document.
 */
export function generateWorld(seed: number): World {
  const draw = drawFrom(seededRandom(seed))
  // By the seed itself and not by a draw, so that seeds in a row have themes that all differ, and the two sets share none.
  const theme = THEMES[seed % THEMES.length] ?? draw.pick(THEMES)
  const start = new Date(EARLIEST_START + draw.between(0, LATEST_START_WEEK) * WEEK_MS).toISOString()
  const calendar = calendarFrom(start, draw)
  // Also by the seed itself, at a stride that pairs the companies with the themes in another order.
  const company = COMPANIES[(seed * COMPANY_STRIDE) % COMPANIES.length] ?? draw.pick(COMPANIES)
  const project = draw.pick(theme.projects)
  const slug = project.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")
  const familyNames = draw.shuffled(FAMILY_NAMES)
  const people = draw
    .shuffled(GIVEN_NAMES)
    .slice(0, TEAM_SIZE)
    .map((given, index): Person => {
      const handle = given.toLowerCase()
      const nickname = NICKNAMES[given]
      const number = String(index + 1).padStart(2, "0")
      return {
        id: handle,
        name: `${given} ${familyNames[index] ?? ""}`,
        aliases: [given, ...(nickname === undefined ? [] : [nickname])],
        handle,
        email: `${handle}@${company.toLowerCase()}.example`,
        ids: { slack: `U${number}`, linear: trackerId(101 + index), ...(index < DOCUMENT_WRITERS ? { gdrive: `70${number}` } : {}) }
      }
    })
  const states = draw
    .pick(STATE_NAMES)
    .map((name, index): TaskState => ({ id: trackerId(201 + index), name, category: STATE_CATEGORIES[index] ?? "started" }))
  const documentKind = draw.pick(DOCUMENT_KINDS)
  const cast: Cast = {
    people,
    states,
    project,
    slug,
    prefix: draw.pick(theme.prefixes),
    channel: { id: "C01", name: draw.pick(theme.channels), visibility: "public" },
    teamChannel: { id: "C02", name: draw.pick(TEAM_CHANNELS), visibility: "public" },
    document: { id: `${slug}-${documentKind.replaceAll(" ", "-")}`, title: `${project} ${documentKind}` }
  }
  const meetingDays = syncDays(draw)
  const tasks = planTasks(draw, theme, cast.prefix, meetingDays)
  const decisions = planDecisions(draw, theme, meetingDays)
  const { timeline, said } = tell(draw, calendar, theme, cast, tasks, decisions)
  const numbers = tasks.map((task) => Number(task.key.slice(cast.prefix.length + 1)))
  // A task that does not exist has a title no word of which the tracker holds, so that nobody takes an existing task for it.
  const tracked = tasks.map((task) => `${task.idea.title} ${task.idea.detail}`.toLowerCase().split(/[^a-z0-9]+/))
  const unused = theme.tasks
    .map((idea) => idea.title)
    .filter((title) => significantWords(title).every((word) => !tracked.some((words) => words.includes(word.toLowerCase()))))
  return {
    name: `project-${seed}`,
    description: `One project at ${company}, a made-up company: ${theme.blurb}`,
    start,
    end: calendar.moment(LAST_DAY, 23 * 60 + 59, 59_999),
    people,
    channels: [cast.channel, cast.teamChannel],
    states,
    timeline,
    questions: ask({
      draw,
      calendar,
      people,
      project,
      timeline,
      said,
      topics: decisions.map((decision) => decision.topic),
      missing: {
        key: `${cast.prefix}-${draw.pick(numbersLikeNoKey(numbers))}`,
        title: draw.pick(unused.length > 0 ? unused : NO_SUCH_TASKS)
      }
    })
  }
}

/**
 * Numbers a hundred and more past the last key that no slip of the hand makes of a key there is: none ends in the two
 * digits a key ends in, and none is the digits of a key in another order.
 */
export function numbersLikeNoKey(numbers: readonly number[]): number[] {
  const digits = (number: number): string => [...String(number)].sort().join("")
  const first = Math.max(...numbers) + FAR_FROM_THE_KEYS
  return Array.from({ length: FAR_FROM_THE_KEYS }, (_, index) => first + index).filter((candidate) =>
    numbers.every((number) => candidate % 100 !== number % 100 && digits(candidate) !== digits(number))
  )
}
