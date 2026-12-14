import type { Happening, Section, TranscriptLine } from "../world/timeline"
import type { Channel, Person, TaskState } from "../world/world"
import { type Calendar, dayInWords, dayWordings, weekdaysIn } from "./calendar"
import type { Draw } from "./draw"
import { type Change, type DecisionPlan, LAST_DAY, type TaskPlan, TEAM_SIZE } from "./plan"
import type { Theme, Topic } from "./themes"
import {
  DOCUMENT_ANNOUNCED,
  DUE_IMPLIED,
  DUE_IMPLIED_BY_LENGTH,
  DUE_SAID,
  INTRODUCED_IN_CHAT,
  INTRODUCED_IN_MEETING,
  KICKED_OFF,
  MEETING_CLOSED,
  KICKOFF_OPENED,
  MEETING_OPENED,
  MEETING_SMALL_TALK,
  NO_SWAP,
  NOT_NOW,
  OFF_TOPIC,
  OWNER_IMPLIED,
  OWNER_KEPT,
  OWNER_PROPOSED,
  OWNER_SAID,
  PLAN_ROWS,
  PROGRESS,
  PROPOSED,
  REPLACED,
  RUNNING_LATE,
  SECOND_THOUGHTS,
  SETTLED,
  STATE_IMPLIED,
  STATE_SAID,
  TURNED_DOWN,
  WEIGHING,
  type Words
} from "./wording"

export type Field = "assignee" | "dueDate" | "status"

/** One thing a text of the world states: a value of a task's field or of a topic, in the newest version of that text. */
export interface Said {
  /** The id the world knows the text by: a message, the document, or a line of a meeting. */
  where: string
  subject: string
  /** A person's id, a calendar day, a state's name, or a topic's value. */
  value: string
  /** Whether the text writes the value out, and does not leave it to be worked out. */
  plain: boolean
}

/** Who and what a world is made of besides what happens in it. */
export interface Cast {
  people: Person[]
  states: TaskState[]
  project: string
  /** The project's name as an id: in lower case, with hyphens. */
  slug: string
  prefix: string
  channel: Channel
  teamChannel: Channel
  document: { id: string; title: string }
}

export interface Told {
  timeline: Happening[]
  said: Said[]
}

interface Meeting {
  id: string
  title: string
  lines: TranscriptLine[]
}

const LEAD = 0
const AUTHOR = 1
const LAST_RANK = 2
const NICKNAME_SHARE = 0.3
const MEETING_STARTS = 14 * 60
// The kickoff is held once the first day's tasks are all in the tracker.
const KICKOFF_STARTS = 16 * 60

function startOf(day: number): number {
  return day === 0 ? KICKOFF_STARTS : MEETING_STARTS
}

export function fieldSubject(task: string, field: Field): string {
  return `${task}/${field}`
}

export function topicSubject(topic: Topic): string {
  return `topic/${topic.name}`
}

/** A topic's value as a sentence without its full stop. */
export function stated(topic: Topic, value: string): string {
  return topic.statement.replace("{value}", value)
}

/** A name as it stands inside a sentence: in lower case unless it begins with an abbreviation. */
export function inLowerCase(name: string): string {
  return /^[A-Z][a-z]/.test(name) ? `${name.charAt(0).toLowerCase()}${name.slice(1)}` : name
}

/** The words a text puts after a task's title, so that a title in the plural still reads as one thing. */
export const TASK_NOUNS = ["ticket", "task"] as const

/** A task named by its title inside a sentence, such as "the index rebuild job ticket". */
export function titleInWords(title: string, noun: string): string {
  return `the ${inLowerCase(title)} ${noun}`
}

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/**
 * Tells a plan as a team would live it: the tracker's records, the chat, the meetings and the design document, with a
 * note of every value a text states, from which the evidence of a question is read.
 */
export function tell(
  draw: Draw,
  calendar: Calendar,
  theme: Theme,
  cast: Cast,
  tasks: readonly TaskPlan[],
  decisions: readonly DecisionPlan[]
): Told {
  const timeline: Happening[] = []
  const said: Said[] = []
  const meetings = new Map<number, Meeting>()
  const rows = new Map<string, { title: string; owner: number; due: number }>()
  const sections = new Map<string, { topic: Topic; value: string }>()
  const rowStyle = draw.pick(PLAN_ROWS)
  const datesInWords = draw.chance(0.4)
  let posted = 0

  const person = (index: number): Person => {
    const found = cast.people[index]
    if (found === undefined) throw new Error(`the team has no person ${index}`)
    return found
  }
  /** What a text calls a person: their given name, or now and then the short name they go by, where they have one. */
  const given = (index: number): string => {
    const [name = person(index).name, nickname] = person(index).aliases
    return nickname !== undefined && draw.chance(NICKNAME_SHARE) ? nickname : name
  }
  const anyone = (...except: number[]): number =>
    draw.pick(Array.from({ length: TEAM_SIZE }, (_, index) => index).filter((index) => !except.includes(index)))
  const stateName = (index: number): string => cast.states[index]?.name ?? ""
  const note = (where: string, subject: string, value: string, plain = true): void => void said.push({ where, subject, value, plain })

  const post = (day: number, by: number, text: string, options: { thread?: string; team?: boolean; soon?: boolean } = {}): string => {
    posted += 1
    const id = `message-${posted}`
    const at = options.soon === true ? calendar.next(day, 1, 5) : calendar.next(day, 4, 18)
    const channel = options.team === true ? cast.teamChannel.id : cast.channel.id
    timeline.push({
      type: "message.posted",
      at,
      by: person(by).id,
      channel,
      id,
      ...(options.thread === undefined ? {} : { thread: options.thread }),
      text
    })
    return id
  }

  const meetingOn = (day: number): Meeting => {
    const held = meetings.get(day)
    if (held !== undefined) return held
    const kind = day === 0 ? "kickoff" : "sync"
    const meeting: Meeting = { id: `${kind}-${calendar.date(day)}`, title: `${cast.project} ${kind}`, lines: [] }
    meetings.set(day, meeting)
    speak(day, LEAD, draw.pick(day === 0 ? KICKOFF_OPENED : MEETING_OPENED))
    if (draw.chance(0.5)) speak(day, anyone(LEAD), draw.pick(MEETING_SMALL_TALK))
    return meeting
  }

  /** Adds a line to the meeting of a day, and answers with the line's id and the moment its last word was said. */
  function speak(day: number, by: number, text: string): { id: string; at: string } {
    const meeting = meetingOn(day)
    const before = meeting.lines.at(-1)
    const startMs = before === undefined ? 0 : before.endMs + draw.between(4, 9) * 100
    const endMs = startMs + Math.max(1_800, text.length * 70)
    meeting.lines.push({ speaker: person(by).id, startMs, endMs, text })
    return { id: `${meeting.id}/${meeting.lines.length - 1}`, at: calendar.moment(day, startOf(day), endMs) }
  }

  const documentSections = (): Section[] => [
    { heading: "Goal", text: theme.goal },
    {
      heading: "Plan",
      text: [
        ...rowStyle.header,
        ...[...rows].map(([key, { title, owner, due }]) => {
          const date = calendar.date(due)
          return rowStyle.row({ key, title, owner: person(owner).name, due: datesInWords ? (dayWordings(date)[1] ?? date) : date })
        })
      ].join("\n")
    },
    ...[...sections.values()].map(({ topic, value }) => ({
      heading: sentence(topic.name.replace(/^the /, "")),
      text: `${stated(topic, value)}.`
    }))
  ]
  /** Writes the document as it now stands, late in the day: after what the day's chat and meeting said. */
  const editDocument = (day: number): void => {
    const at = calendar.late(day, 10, 40)
    timeline.push({ type: "document.edited", at, by: person(AUTHOR).id, document: cast.document.id, sections: documentSections() })
  }

  /** How a text names a task: by its key, by its title or by both, and aloud without the brackets nobody speaks. */
  const refTo = (task: TaskPlan, spoken: boolean, both = false): string => {
    const title = titleInWords(task.idea.title, draw.pick(TASK_NOUNS))
    const keyed = spoken ? `${title} ${task.key}` : `${task.key} (${task.idea.title})`
    if (both) return draw.chance(0.5) && !spoken ? `${title} (${task.key})` : keyed
    return draw.pick([task.key, task.key, title, title, keyed])
  }
  /** Who owns a task on a day; on the day it changes hands, whoever gets it. */
  const ownerOn = (task: TaskPlan, day: number): number => task.owners.findLast((change) => change.day <= day)?.to ?? task.owner
  const words = (ref: string, more: Partial<Words> = {}): Words => ({ ref, name: "", date: "", state: "", reason: "", ...more })

  /** Records a change in the tracker and tells it as planned, in chat soon after or in that day's meeting: answers with the text's id. */
  const change = (
    task: TaskPlan,
    field: Field,
    planned: Change,
    to: string,
    by: number,
    speaker: number,
    text: string,
    plain = true
  ): string | undefined => {
    timeline.push({ type: "task.changed", at: calendar.next(planned.day, 4, 18), by: person(by).id, task: task.key, field, to })
    if (planned.mode === "silent") return undefined
    const where = planned.medium === "meeting" ? speak(planned.day, speaker, text).id : post(planned.day, speaker, text, { soon: true })
    note(where, fieldSubject(task.key, field), to, plain)
    return where
  }

  /** Brings the task's row of the design document up to date, where the plan says so and the document lists the task. */
  const document = (task: TaskPlan, planned: Change, update: (row: { owner: number; due: number }) => void): void => {
    const row = rows.get(task.key)
    // A task that only the document introduced keeps its first values there: they are said nowhere else.
    if (row === undefined || !planned.documented || task.introducedIn === "document") return
    update(row)
    editDocument(planned.day)
  }

  const make = (task: TaskPlan): void => {
    timeline.push({
      type: "task.created",
      at: calendar.next(task.createdDay, 1, 3),
      by: person(LEAD).id,
      task: task.key,
      title: task.idea.title,
      description: `${task.idea.detail} Part of the ${cast.project}.`,
      status: stateName(0),
      assignee: person(task.owner).id,
      dueDate: calendar.date(task.dueDay)
    })
  }

  /** Says a task's first owner and due date in chat or in the kickoff, unless only the document is to say them. */
  const introduce = (task: TaskPlan): void => {
    if (task.introducedIn === "document") return
    const due = calendar.date(task.dueDay)
    const told = words(refTo(task, task.introducedIn === "meeting", true), { name: given(task.owner), date: dayInWords(due, draw) })
    const where =
      task.introducedIn === "meeting"
        ? speak(task.createdDay, LEAD, sentence(draw.pick(INTRODUCED_IN_MEETING)(told))).id
        : post(task.createdDay, LEAD, sentence(draw.pick(INTRODUCED_IN_CHAT)(told)))
    note(where, fieldSubject(task.key, "assignee"), person(task.owner).id)
    note(where, fieldSubject(task.key, "dueDate"), due)
  }

  const reassign = (task: TaskPlan, planned: Change, index: number): void => {
    const from = index === 0 ? task.owner : (task.owners[index - 1]?.to ?? task.owner)
    const told = words(refTo(task, planned.medium === "meeting"), { name: given(planned.to) })
    const outright = planned.mode === "said"
    const text = sentence(draw.pick(outright ? OWNER_SAID : OWNER_IMPLIED)(told))
    const where = change(task, "assignee", planned, person(planned.to).id, LEAD, outright && draw.chance(0.5) ? LEAD : from, text)
    // Whoever hands a task on in their own words is thereby said to have had it, though the text does not write their name.
    if (!outright && where !== undefined) note(where, fieldSubject(task.key, "assignee"), person(from).id, false)
    document(task, planned, (row) => (row.owner = planned.to))
  }

  const slip = (task: TaskPlan, planned: Change, index: number): void => {
    const before = index === 0 ? task.dueDay : (task.dues[index - 1]?.to ?? task.dueDay)
    const owner = ownerOn(task, planned.day)
    const date = calendar.date(planned.to)
    const later = planned.to - before
    const length = later === 7 ? "another week" : later === 14 ? "two more weeks" : undefined
    const byLength = planned.mode === "implied" && index === task.dues.length - 1 && length !== undefined && draw.chance(0.4)
    const ref = refTo(task, planned.medium === "meeting")
    const told = words(ref, { date: byLength ? length : dayInWords(date, draw), reason: draw.pick(RUNNING_LATE) })
    const pool = planned.mode === "said" ? DUE_SAID : byLength ? DUE_IMPLIED_BY_LENGTH : DUE_IMPLIED
    change(task, "dueDate", planned, date, owner, owner, sentence(draw.pick(pool)(told)), !byLength)
    document(task, planned, (row) => (row.due = planned.to))
  }

  const move = (task: TaskPlan, planned: Change): void => {
    const owner = ownerOn(task, planned.day)
    const told = words(refTo(task, false), { state: stateName(planned.to) })
    const pool = planned.mode === "said" ? STATE_SAID : (STATE_IMPLIED[planned.to - 1] ?? STATE_SAID)
    change(task, "status", planned, stateName(planned.to), owner, owner, sentence(draw.pick(pool)(told)), planned.mode === "said")
  }

  /** Notes that a topic is settled on a value, in the text that says so, and writes it into the document where the plan says so. */
  const decide = (topic: Topic, value: string, by: number, stated: { id: string; at: string }, day: number, write: boolean): void => {
    timeline.push({ type: "decision.made", at: stated.at, by: person(by).id, topic: topic.name, value, statedIn: stated.id })
    note(stated.id, topicSubject(topic), value)
    if (!write) return
    sections.set(topic.name, { topic, value })
    editDocument(day)
  }
  const lastPosted = (id: string): { id: string; at: string } => ({ id, at: timeline.at(-1)?.at ?? calendar.start })

  const settle = ({ topic, first, recorded }: DecisionPlan): void => {
    const asker = anyone(LEAD, AUTHOR)
    const settler = draw.pick([LEAD, AUTHOR])
    const text = draw.pick(SETTLED)({ statement: stated(topic, first.value), topic: topic.name, reason: "" })
    if (first.where === "meeting") {
      speak(first.day, asker, topic.ask)
      speak(first.day, anyone(asker, settler), draw.pick(WEIGHING))
      return decide(topic, first.value, settler, speak(first.day, settler, text), first.day, recorded)
    }
    const thread = post(first.day, asker, topic.ask)
    for (const weighing of draw.shuffled(WEIGHING).slice(0, draw.between(1, 2))) {
      post(first.day, anyone(asker, settler), weighing, { thread, soon: true })
    }
    decide(topic, first.value, settler, lastPosted(post(first.day, settler, text, { thread, soon: true })), first.day, recorded)
  }

  const replace = ({ topic, second }: DecisionPlan): void => {
    if (second === undefined) return
    const by = draw.pick([LEAD, AUTHOR])
    const text = draw.pick(REPLACED)({ statement: stated(topic, second.value), topic: topic.name, reason: draw.pick(SECOND_THOUGHTS) })
    const where = second.where === "meeting" ? speak(second.day, by, sentence(text)) : lastPosted(post(second.day, by, sentence(text)))
    decide(topic, second.value, by, where, second.day, second.documented)
  }

  /** A value that is put up for discussion and turned down, with what stands said again in the refusal. */
  const refuse = ({ topic, first, second, refused }: DecisionPlan): void => {
    if (refused === undefined) return
    const standing = second !== undefined && second.day < refused.day ? second.value : first.value
    const proposer = anyone(LEAD)
    const thread = post(
      refused.day,
      proposer,
      draw.pick(PROPOSED)({ statement: stated(topic, refused.value), topic: topic.name, reason: "" })
    )
    const refusal = draw.pick(TURNED_DOWN)({ statement: stated(topic, standing), topic: topic.name, reason: draw.pick(NOT_NOW) })
    note(post(refused.day, LEAD, refusal, { thread, soon: true }), topicSubject(topic), standing)
  }

  /** A proposal to hand a task to somebody who never owns it, and the refusal that names its owner of that day. */
  const keepOwner = (task: TaskPlan, day: number): void => {
    const owner = ownerOn(task, day)
    const other = anyone(LEAD, task.owner, ...task.owners.map((planned) => planned.to))
    const ref = refTo(task, false)
    const thread = post(day, anyone(LEAD, owner, other), sentence(draw.pick(OWNER_PROPOSED)(words(ref, { name: given(other) }))))
    const refusal = sentence(draw.pick(OWNER_KEPT)(words(ref, { name: given(owner), reason: draw.pick(NO_SWAP) })))
    note(post(day, LEAD, refusal, { thread, soon: true }), fieldSubject(task.key, "assignee"), person(owner).id)
  }

  const progress = (task: TaskPlan, day: number): void => {
    post(day, ownerOn(task, day), sentence(draw.pick(PROGRESS)(words(refTo(task, false)))))
  }

  const kickOff = (): void => {
    const first = tasks.filter((task) => task.createdDay === 0)
    timeline.push({
      type: "project.created",
      at: calendar.next(0, 1, 3),
      by: person(LEAD).id,
      id: cast.slug,
      trackerId: trackerId(301),
      name: cast.project,
      description: sentence(theme.blurb),
      status: "Started",
      statusCategory: "started"
    })
    first.forEach(make)
    const kickoff = post(0, LEAD, draw.pick(KICKED_OFF)({ project: inLowerCase(cast.project), prefix: cast.prefix, state: stateName(0) }))
    for (const task of first) note(kickoff, fieldSubject(task.key, "status"), stateName(0))
    first.forEach(introduce)
  }

  const writeDocument = (): void => {
    for (const task of tasks.filter((made) => made.createdDay === 0)) {
      rows.set(task.key, { title: task.idea.title, owner: task.owner, due: task.dueDay })
    }
    const settledThere = decisions.filter((decision) => decision.first.where === "document")
    for (const { topic, first } of settledThere) sections.set(topic.name, { topic, value: first.value })
    const at = calendar.next(1, 4, 18)
    const { id, title } = cast.document
    timeline.push({ type: "document.written", at, by: person(AUTHOR).id, id, title, sections: documentSections() })
    for (const { topic, first } of settledThere) {
      timeline.push({ type: "decision.made", at, by: person(AUTHOR).id, topic: topic.name, value: first.value, statedIn: id })
    }
    post(1, AUTHOR, draw.pick(DOCUMENT_ANNOUNCED).replace("{title}", title), { soon: true })
  }

  const addLater = (task: TaskPlan): void => {
    make(task)
    introduce(task)
    if (!draw.chance(0.7)) return
    rows.set(task.key, { title: task.idea.title, owner: task.owner, due: task.dueDay })
    editDocument(task.createdDay)
  }

  /** The lines that end each meeting, and the meeting itself as one thing that happened. */
  const closeMeetings = (): void => {
    for (const [day, meeting] of meetings) {
      const unsaid = MEETING_SMALL_TALK.filter((text) => !meeting.lines.some((line) => line.text === text))
      for (const text of draw.shuffled(unsaid).slice(0, draw.between(1, 2))) speak(day, anyone(LEAD), text)
      speak(day, LEAD, draw.pick(MEETING_CLOSED))
      const { id, title, lines } = meeting
      timeline.push({ type: "meeting.held", at: calendar.moment(day, startOf(day)), by: person(LEAD).id, id, title, lines })
    }
  }

  /** What the document states as it stands at the end. */
  const noteDocument = (): void => {
    for (const [key, { owner, due }] of rows) {
      note(cast.document.id, fieldSubject(key, "assignee"), person(owner).id)
      note(cast.document.id, fieldSubject(key, "dueDate"), calendar.date(due))
    }
    for (const { topic, value } of sections.values()) note(cast.document.id, topicSubject(topic), value)
  }

  // What happens after the kickoff, each with its day. A day begins with the tasks it makes, then come its changes of
  // owner, so that whoever speaks of a task later that day is its owner by then; the rest is in a drawn order.
  const scenes: { day: number; rank: number; play: () => void }[] = []
  const scene = (day: number, play: () => void, rank = LAST_RANK): void => void scenes.push({ day, rank, play })
  for (const task of tasks) {
    if (task.createdDay > 0) scene(task.createdDay, () => addLater(task), 0)
    task.owners.forEach((planned, index) => scene(planned.day, () => reassign(task, planned, index), 1))
    // What is told in a meeting is in the tracker before the meeting, so it is among the first things of its day too.
    task.dues.forEach((planned, index) =>
      scene(planned.day, () => slip(task, planned, index), planned.medium === "meeting" ? 1 : LAST_RANK)
    )
    for (const planned of task.states) scene(planned.day, () => move(task, planned))
  }
  for (const decision of decisions) {
    if (decision.first.where !== "document") scene(decision.first.day, () => settle(decision))
    if (decision.second !== undefined) scene(decision.second.day, () => replace(decision))
    if (decision.refused !== undefined) scene(decision.refused.day, () => refuse(decision))
  }
  const kept = draw.pick(tasks)
  const keptOn = draw.pick(quietDays(kept, kept.createdDay + 3, 78))
  scene(keptOn, () => keepOwner(kept, keptOn))
  // A remark on a task's progress is made while the tracker has it as begun and not yet finished.
  const begun = tasks.filter((task) => task.states.length > 0)
  for (let notes = draw.between(10, 14); notes > 0; notes--) {
    const task = draw.pick(begun)
    const finished = task.states.length === 3 ? (task.states[2]?.day ?? LAST_DAY) : LAST_DAY
    const day = draw.pick(quietDays(task, (task.states[0]?.day ?? task.createdDay) + 1, finished - 1))
    scene(day, () => progress(task, day))
  }
  for (const text of draw.shuffled(OFF_TOPIC).slice(0, draw.between(12, 16))) {
    const day = draw.pick(weekdaysIn(0, LAST_DAY))
    scene(day, () => void post(day, anyone(), text, { team: true }))
  }

  kickOff()
  writeDocument()
  // The sort is stable: tasks made on one day are made in the order of their keys, as they stand before the shuffled rest.
  const made = scenes.filter((one) => one.rank === 0)
  const rest = draw.shuffled(scenes.filter((one) => one.rank !== 0))
  const ordered = [...made, ...rest].sort((one, other) => one.day - other.day || one.rank - other.rank)
  for (const next of ordered) next.play()
  closeMeetings()
  noteDocument()
  // The sort is stable, so what shares a moment stays in the order it was told: a decision after the text that states it.
  timeline.sort((one, other) => (one.at === other.at ? 0 : one.at < other.at ? -1 : 1))
  return { timeline, said }
}

/** The weekdays from one day to another on which a task does not change hands. */
function quietDays(task: TaskPlan, from: number, until: number): number[] {
  return weekdaysIn(from, until).filter((day) => !task.owners.some((planned) => planned.day === day))
}

/** An id as the tracker hands them out, shaped like a random one and told from the others by its last digits. */
export function trackerId(number: number): string {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}
