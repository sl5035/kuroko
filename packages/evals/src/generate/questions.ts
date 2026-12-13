import type { Happening } from "../world/timeline"
import type { Person, Question } from "../world/world"
import { type Calendar, dayWithYear } from "./calendar"
import type { Draw } from "./draw"
import { type Field, fieldSubject, inLowerCase, type Said, TASK_NOUNS, titleInWords, topicSubject } from "./tell"
import type { Topic } from "./themes"
import { decisionsIn, type Held, heldEarlier, tasksIn, type TaskTruth } from "./truth"
import { ASKED, NOWHERE, type Words } from "./wording"

/** What the questions of a world are made from: what happened, what each text states, and what the world does not hold. */
export interface Asking {
  draw: Draw
  calendar: Calendar
  people: readonly Person[]
  project: string
  timeline: readonly Happening[]
  said: readonly Said[]
  topics: readonly Topic[]
  /** The key and the title of tasks that do not exist. */
  missing: { key: string; title: string }
}

// The tracker's own word for each field, which a search for the field should find beside the task.
const FIELD_WORDS: Record<Field, string> = { assignee: "assignee", dueDate: "dueDate", status: "status" }
const TITLE_FILLERS = ["a", "and", "by", "from", "in", "of", "per", "the", "with"]
const FIELD_IDS: Record<Field, string> = { assignee: "owner", dueDate: "due", status: "state" }
// A day that is asked about lies at least so many days from both ends of an owner's time.
const WELL_INSIDE = 3

/** The words of a title that say what it is about: all but the small words between them. */
export function significantWords(title: string): string[] {
  return title.split(" ").filter((word) => !TITLE_FILLERS.includes(word.toLowerCase()))
}

/**
 * Makes the questions of a world from its own truth: every answer is what the timeline leaves or left, and every piece
 * of evidence a text that was noted to state that value.
 */
export function ask({ draw, calendar, people, project, timeline, said, topics, missing }: Asking): Question[] {
  const tasks = tasksIn(timeline)
  const decisions = decisionsIn(timeline)
  let asked = 0

  const fullName = (id: string): string => people.find((person) => person.id === id)?.name ?? id
  const shown = (field: Field, value: string): string => (field === "assignee" ? fullName(value) : value)
  const saying = (subject: string, value: string): string[] => [
    ...new Set(said.filter((one) => one.subject === subject && one.value === value).map((one) => one.where))
  ]
  /** The texts that state of a subject only values other than this one. */
  const sayingOnlyOthers = (subject: string, value: string): string[] => {
    const current = saying(subject, value)
    return [...new Set(said.filter((one) => one.subject === subject && !current.includes(one.where)).map((one) => one.where))]
  }
  const saidPlainly = (subject: string, value: string): boolean =>
    said.some((one) => one.subject === subject && one.value === value && one.plain)
  const last = (held: readonly Held[]): Held => held.at(-1) ?? { value: "", from: "" }
  const before = (held: readonly Held[]): Held => held.at(-2) ?? { value: "", from: "" }

  /** How a question names a task, by its key in one and by its title in the next, with the words a search should find. */
  const named = (task: TaskTruth, field: Field): { ref: string; terms: string[] } => {
    asked += 1
    if (asked % 2 === 1) return { ref: task.key, terms: [task.key, FIELD_WORDS[field]] }
    return { ref: titleInWords(task.title, draw.pick(TASK_NOUNS)), terms: [...significantWords(task.title), FIELD_WORDS[field]] }
  }
  const worded = (pool: readonly ((words: Words) => string)[], ref: string, more: Partial<Words> = {}): string =>
    draw.pick(pool)({ ref, name: "", date: "", state: "", reason: "", ...more })

  const now = (kind: "changed" | "unchanged", task: TaskTruth, field: Field, pool: readonly ((words: Words) => string)[]): Question => {
    const subject = fieldSubject(task.key, field)
    const { ref, terms } = named(task, field)
    const answer = last(task[field]).value
    return {
      id: `${FIELD_IDS[field]}-${kind === "changed" ? "now" : "same"}-${task.key}`,
      kind,
      basis: "tracker",
      question: worded(pool, ref),
      answer: shown(field, answer),
      previous: kind === "changed" ? shown(field, before(task[field]).value) : null,
      earlier: heldEarlier(task[field].map((held) => shown(field, held.value))),
      evidence: [task.key, ...saying(subject, answer)],
      previousEvidence: kind === "changed" ? sayingOnlyOthers(subject, answer) : [],
      terms
    }
  }

  /** A question whose answer is a value that held earlier: the tracker item and what states that value are its evidence. */
  const heldBefore = (id: string, task: TaskTruth, field: Field, held: Held, question: (ref: string) => string): Question => {
    const { ref, terms } = named(task, field)
    return {
      id: `${id}-${task.key}`,
      kind: "history",
      basis: "tracker",
      question: question(ref),
      answer: shown(field, held.value),
      previous: null,
      earlier: [],
      evidence: [task.key, ...saying(fieldSubject(task.key, field), held.value)],
      previousEvidence: [],
      terms
    }
  }

  /** A day well inside the time of an owner who is no longer the owner, with that owner; none where no such time is long enough. */
  const ownedOn = (task: TaskTruth): { held: Held; date: string }[] =>
    task.assignee.slice(0, -1).flatMap((held, index) => {
      const [from, until] = [
        calendar.dayOf(held.from) + WELL_INSIDE,
        calendar.dayOf(task.assignee[index + 1]?.from ?? held.from) - WELL_INSIDE
      ]
      return until < from ? [] : [{ held, date: calendar.date(draw.between(from, until)) }]
    })

  const settled = (topic: Topic): Question[] => {
    const history = decisions.get(topic.name) ?? []
    const standing = history.at(-1)
    if (standing === undefined) return []
    const subject = topicSubject(topic)
    const replaced = history.length > 1
    return [
      {
        id: `decision-${topic.name.replace(/^the /, "").replaceAll(" ", "-")}`,
        kind: replaced ? "changed" : "unchanged",
        basis: "conversation",
        question: topic.question,
        answer: standing.value,
        previous: history.at(-2)?.value ?? null,
        earlier: heldEarlier(history.map((decision) => decision.value)),
        evidence: saying(subject, standing.value),
        previousEvidence: sayingOnlyOthers(subject, standing.value),
        terms: [...topic.terms]
      }
    ]
  }

  const nowhere = (id: string, question: string, terms: readonly string[]): Question => ({
    id,
    kind: "unanswerable",
    basis: null,
    question,
    answer: null,
    previous: null,
    earlier: [],
    evidence: [],
    previousEvidence: [],
    terms: [...terms]
  })

  const stays = (task: TaskTruth, field: Field): boolean =>
    task[field].length > 1 && saidPlainly(fieldSubject(task.key, field), before(task[field]).value)
  const reassigned = draw.shuffled(tasks.filter((task) => stays(task, "assignee")))
  const slipped = draw.shuffled(tasks.filter((task) => stays(task, "dueDate")))
  const moved = draw.shuffled(tasks.filter((task) => stays(task, "status")))
  const neverReassigned = draw.shuffled(tasks.filter((task) => task.assignee.length === 1))
  const neverSlipped = draw.shuffled(tasks.filter((task) => task.dueDate.length === 1))
  const onADay = draw.shuffled(
    tasks.flatMap((task) => {
      const times = ownedOn(task)
      return times.length === 0 ? [] : [{ task, ...draw.pick(times) }]
    })
  )
  const projectInWords = `the ${inLowerCase(project)}`
  const missingTask = titleInWords(missing.title, draw.pick(TASK_NOUNS))
  return [
    ...reassigned.slice(0, 4).map((task) => now("changed", task, "assignee", ASKED.ownerNow)),
    ...slipped.slice(0, 3).map((task) => now("changed", task, "dueDate", ASKED.dueNow)),
    ...moved.slice(0, 3).map((task) => now("changed", task, "status", ASKED.stateNow)),
    ...topics.flatMap(settled).filter((question) => question.kind === "changed"),
    ...reassigned
      .toReversed()
      .slice(0, 2)
      .map((task) =>
        heldBefore("owner-before", task, "assignee", before(task.assignee), (ref) =>
          worded(ASKED.ownerBefore, ref, { name: fullName(last(task.assignee).value) })
        )
      ),
    ...slipped
      .toReversed()
      .slice(0, 2)
      .map((task) => heldBefore("due-before", task, "dueDate", before(task.dueDate), (ref) => worded(ASKED.dueBefore, ref))),
    ...onADay
      .slice(0, 2)
      .map(({ task, held, date }) =>
        heldBefore("owner-on", task, "assignee", held, (ref) =>
          worded(ASKED.ownerOn, ref, { date: draw.chance(0.5) ? dayWithYear(date) : date })
        )
      ),
    ...neverReassigned.slice(0, 2).map((task) => now("unchanged", task, "assignee", ASKED.ownerNow)),
    ...neverSlipped.slice(0, 2).map((task) => now("unchanged", task, "dueDate", ASKED.dueNow)),
    ...topics.flatMap(settled).filter((question) => question.kind === "unchanged"),
    nowhere(
      "missing-key",
      draw.pick([`Who owns ${missing.key}?`, `When is ${missing.key} due?`, `What is the status of ${missing.key}?`]),
      [missing.key]
    ),
    nowhere("missing-title", draw.pick([`Who owns ${missingTask}?`, `When is ${missingTask} due?`]), [missing.title]),
    ...draw
      .shuffled(NOWHERE)
      .slice(0, 3)
      .map(({ id, question, terms }) => nowhere(`nowhere-${id}`, question.replace("the {project}", projectInWords), terms))
  ]
}
