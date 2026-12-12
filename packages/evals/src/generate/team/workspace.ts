import { seededRandom } from "@kuroko/core/bench"
import type { Happening } from "../../world/timeline"
import type { Channel, Person, TaskState, World } from "../../world/world"
import { calendarFrom } from "../calendar"
import { drawFrom } from "../draw"
import { LAST_DAY, planTasks } from "../plan"
import { ask, significantWords } from "../questions"
import { type Cast, type Said, tell, trackerId } from "../tell"
import { COMPANIES, FAMILY_NAMES, GIVEN_NAMES, NICKNAMES, STATE_NAMES } from "../wording"
import { NO_SUCH_TASKS, numbersLikeNoKey } from "../world"
import { chatterOf } from "./chatter"
import { planTeam, POOL_SIZE, type ProjectPlan } from "./plan"
import type { TeamSet } from "./pools"
import { askTeam } from "./questions"
import { type Note, type ProjectStory, type Rendered, tellDecisions } from "./tell"

/** A team workspace with what its generator noted of it, from which its questions' evidence was read and which the audit checks. */
export interface TeamWorkspace {
  world: World
  set: TeamSet
  plans: ProjectPlan[]
  notes: Note[]
  rendered: Rendered[]
  /** The decision each question about one asks of, by the question's id. */
  subjects: ReadonlyMap<string, string>
  /** Each project's channel, document and the prefix of its meetings' ids, by its slug. */
  places: ReadonlyMap<string, { channel: string; document: string; meetings: string }>
  teamChannel: string
  chatter: ReadonlySet<string>
}

// The first Monday a workspace may begin on; the last of them still ends before December 2026.
const EARLIEST_START = Date.UTC(2026, 5, 1)
const WEEK_MS = 7 * 86_400_000
const LATEST_START_WEEK = 14
const STATE_CATEGORIES = ["todo", "started", "started", "done"] as const
const TEAM_CHANNELS = ["team-platform", "eng-team", "general", "team-chat"] as const
const COMPANY_STRIDE = 5
// Chatter draws from a source of its own, so that every other choice of a seed is the same at each level of chatter.
const CHATTER_STREAM = 1_000_003

/**
 * A made-up team that knows its own truth, the same for a seed: twenty people, six projects with a channel and a document each, a
 * team channel and a tracker, over twelve weeks; `chatter` lines that state no value come from a source of their own.
 */
export function generateTeamWorkspace(seed: number, set: TeamSet, chatter: number): TeamWorkspace {
  const draw = drawFrom(seededRandom(seed))
  const start = new Date(EARLIEST_START + draw.between(0, LATEST_START_WEEK) * WEEK_MS).toISOString()
  const calendar = calendarFrom(start, draw)
  const company = COMPANIES[(seed * COMPANY_STRIDE) % COMPANIES.length] ?? draw.pick(COMPANIES)
  const plans = planTeam(draw, set)
  const writers = new Set(plans.flatMap((plan) => plan.people.slice(0, 2)))
  const familyNames = draw.shuffled(FAMILY_NAMES)
  const people = draw
    .shuffled(GIVEN_NAMES)
    .slice(0, POOL_SIZE)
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
        ids: { slack: `U${number}`, linear: trackerId(101 + index), ...(writers.has(index) ? { gdrive: `70${number}` } : {}) }
      }
    })
  const states = draw
    .pick(STATE_NAMES)
    .map((name, index): TaskState => ({ id: trackerId(201 + index), name, category: STATE_CATEGORIES[index] ?? "started" }))
  const teamChannel: Channel = { id: "C07", name: draw.pick(TEAM_CHANNELS), visibility: "public" }
  const channels: Channel[] = plans.map((plan) => ({ id: `C0${plan.index + 1}`, name: plan.channel, visibility: "public" }))

  const tracked = plans.map((plan) => {
    const cast: Cast = {
      people: plan.people.map((place) => personAt(people, place)),
      states,
      project: plan.name,
      slug: plan.slug,
      prefix: plan.prefix,
      channel: channels[plan.index] ?? teamChannel,
      teamChannel,
      document: { id: `${plan.slug}-${plan.documentKind.replaceAll(" ", "-")}`, title: `${plan.name} ${plan.documentKind}` }
    }
    const tasks = planTasks(draw, plan.team.theme, plan.prefix, plan.meetingDays)
    // A document that is to stay unsaved after a decision's change is brought up to date on no task after its last save.
    for (const change of tasks.flatMap((task) => [...task.owners, ...task.dues])) {
      if (change.day > plan.lastSave) change.documented = false
    }
    const told = tell(draw, calendar, plan.team.theme, cast, tasks, [])
    const { timeline, said } = ownIds(told.timeline, told.said, plan, teamChannel.id)
    return { plan, cast, tasks, timeline, said }
  })

  const stories: ProjectStory[] = tracked.map(({ plan, cast, timeline }) => ({
    plan,
    people: cast.people,
    channel: cast.channel.id,
    document: cast.document,
    timeline
  }))
  const told = tellDecisions(draw, calendar, set, stories)
  // A task that does not exist has a title no word of which any project's tasks or topics hold.
  const vocabulary = new Set(
    plans
      .flatMap((plan) => [
        ...plan.team.theme.tasks.flatMap((idea) => [idea.title, idea.detail]),
        ...plan.decisions.flatMap(({ topic }) => [
          topic.name,
          topic.ask,
          topic.question,
          topic.statement,
          topic.restatement,
          topic.narrower
        ])
      ])
      .flatMap((text) => text.toLowerCase().split(/[^a-z0-9]+/))
  )
  const asked = askTeam(
    draw,
    calendar,
    told.timeline,
    told.notes,
    tracked.map(({ plan, cast, tasks, timeline, said }) => {
      const numbers = tasks.map((task) => Number(task.key.slice(plan.prefix.length + 1)))
      const titles = tasks.map((task) => `${task.idea.title} ${task.idea.detail}`.toLowerCase().split(/[^a-z0-9]+/))
      const unused = plan.team.theme.tasks
        .map((idea) => idea.title)
        .filter((title) => significantWords(title).every((word) => !titles.some((words) => words.includes(word.toLowerCase()))))
        .filter((title) => significantWords(title).every((word) => !vocabulary.has(word.toLowerCase())))
      const tracker = ask({
        draw,
        calendar,
        people: cast.people,
        project: plan.name,
        timeline,
        said,
        topics: [],
        missing: {
          key: `${plan.prefix}-${draw.pick(numbersLikeNoKey(numbers))}`,
          title: draw.pick(unused.length > 0 ? unused : NO_SUCH_TASKS)
        }
      })
      return { plan, documentId: cast.document.id, tracker }
    })
  )
  const talk = chatterOf(
    drawFrom(seededRandom(seed + CHATTER_STREAM)),
    calendar,
    set,
    chatter,
    tracked.map(({ plan, cast }) => ({
      slug: plan.slug,
      channel: cast.channel.id,
      people: cast.people,
      topics: plan.decisions.map((decision) => decision.topic)
    })),
    teamChannel.id
  )
  const timeline: Happening[] = [...told.timeline, ...talk.messages]
  timeline.sort((one, other) => (one.at === other.at ? 0 : one.at < other.at ? -1 : 1))
  const names = plans.map((plan) => plan.name)
  return {
    world: {
      name: `team-${seed}`,
      description: `One team at ${company}, a made-up company, running six projects at once: ${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}.`,
      start,
      end: calendar.moment(LAST_DAY, 23 * 60 + 59, 59_999),
      people,
      channels: [...channels, teamChannel],
      states,
      timeline,
      questions: asked.questions
    },
    set,
    plans,
    notes: told.notes,
    rendered: [...told.rendered, ...talk.rendered],
    subjects: asked.subjects,
    places: new Map(
      tracked.map(({ plan, cast }) => [plan.slug, { channel: cast.channel.id, document: cast.document.id, meetings: `${plan.slug}-` }])
    ),
    teamChannel: teamChannel.id,
    chatter: new Set(talk.messages.map((message) => message.id))
  }
}

function personAt(people: readonly Person[], place: number): Person {
  const found = people[place]
  if (found === undefined) throw new Error(`the team has no person ${place}`)
  return found
}

/**
 * The tracker's story of one project under ids of its own: its messages and meetings named after the project, its page
 * in the tracker under an id of its own, and the team channel's chatter kept from the first project's story alone.
 */
function ownIds(
  timeline: readonly Happening[],
  said: readonly Said[],
  plan: ProjectPlan,
  teamChannel: string
): { timeline: Happening[]; said: Said[] } {
  const renamed = (id: string): string => (/^(message|kickoff|sync)-/.test(id) ? `${plan.slug}-${id}` : id)
  const kept = timeline.flatMap((happening): Happening[] => {
    switch (happening.type) {
      case "message.posted":
        if (happening.channel === teamChannel && plan.index > 0) return []
        return [
          {
            ...happening,
            id: renamed(happening.id),
            ...(happening.thread === undefined ? {} : { thread: renamed(happening.thread) })
          }
        ]
      case "meeting.held":
        return [{ ...happening, id: renamed(happening.id) }]
      case "project.created":
        return [{ ...happening, trackerId: trackerId(301 + plan.index) }]
      default:
        return [happening]
    }
  })
  const where = (id: string): string => {
    const [meeting, line] = id.split("/")
    return line === undefined ? renamed(id) : `${renamed(meeting ?? "")}/${line}`
  }
  return { timeline: kept, said: said.map((one) => ({ ...one, where: where(one.where) })) }
}
