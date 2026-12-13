import type { DocumentEdited, DocumentWritten } from "../../world/timeline"
import { tasksIn } from "../truth"
import { type DecisionPlan, lastDay } from "./plan"
import { headingOf, type Note, type NoteRole } from "./tell"
import type { TeamWorkspace } from "./workspace"

/** One thing the audit found wrong, by the check that found it; `detail` names ids and values and is for a practice workspace only. */
export interface Problem {
  check: string
  detail: string
}

interface Text {
  text: string
  at: string
  /** The channel of a message, the id of a meeting, or the document. */
  home: string
}

const STATING: ReadonlySet<NoteRole> = new Set(["first", "change", "restated", "stale"])
const DECIDING: ReadonlySet<NoteRole> = new Set(["first", "change"])
const NOT_DECIDING: ReadonlySet<NoteRole> = new Set(["echo", "proposal", "narrower", "stale"])

const MONTH =
  "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"

/** Whether a text states a value as written: a whole value, not a piece of a longer number, a time, a day of a month or a word. */
export function statesValue(text: string, value: string): boolean {
  return valuePattern(value).test(text)
}

function valuePattern(value: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9.,:])(?<!\\b${MONTH} )${literal(value)}(?![A-Za-z0-9]|[.,:]\\d| ${MONTH}\\b)`, "i")
}

function wordsPattern(phrase: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${literal(phrase)}(?![A-Za-z0-9])`, "i")
}

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** The audit asks the same few hundred patterns of thousands of texts, so each is made once for one audit. */
function patterns(): { states: (text: string, value: string) => boolean; holds: (text: string, phrase: string) => boolean } {
  const made = new Map<string, RegExp>()
  const of = (key: string, make: () => RegExp): RegExp => {
    const known = made.get(key) ?? make()
    made.set(key, known)
    return known
  }
  return {
    states: (text, value) => of(`value ${value}`, () => valuePattern(value)).test(text),
    holds: (text, phrase) => of(`words ${phrase}`, () => wordsPattern(phrase)).test(text)
  }
}

/**
 * Checks a team workspace against its own truth: each answer stands in a text noted as stating it, nothing after a last change
 * decides otherwise, the document is stale exactly where planned, and chatter states no value; no problem means it may be written.
 */
export function auditTeam(team: TeamWorkspace): Problem[] {
  const { states, holds } = patterns()
  const problems: Problem[] = []
  const fail = (check: string, detail: string): void => void problems.push({ check, detail })
  const { world, notes } = team
  const messages = new Map<string, Text>()
  const lines = new Map<string, Text>()
  const versions = new Map<string, (DocumentWritten | DocumentEdited)[]>()
  const tracker: string[] = []
  for (const happening of world.timeline) {
    if (happening.type === "message.posted") messages.set(happening.id, { text: happening.text, at: happening.at, home: happening.channel })
    if (happening.type === "meeting.held") {
      for (const [index, line] of happening.lines.entries()) {
        lines.set(`${happening.id}/${index}`, {
          text: line.text,
          at: new Date(Date.parse(happening.at) + line.endMs).toISOString(),
          home: happening.id
        })
      }
    }
    if (happening.type === "document.written") versions.set(happening.id, [happening])
    if (happening.type === "document.edited") versions.get(happening.document)?.push(happening)
    if (happening.type === "task.created") tracker.push(happening.title, happening.description)
    if (happening.type === "project.created") tracker.push(happening.name, happening.description)
  }
  const versionAt = (document: string, at: string) => versions.get(document)?.find((version) => version.at === at)
  /** The text a note points at: a message, a line, or the version of the document it was noted on. */
  const textOf = (note: Pick<Note, "where" | "at">): string | undefined => {
    const version = versionAt(note.where, note.at)
    if (version !== undefined) return version.sections.map((section) => `${section.heading}\n${section.text}`).join("\n")
    return messages.get(note.where)?.text ?? lines.get(note.where)?.text
  }
  const notesOf = (subject: string): Note[] => notes.filter((note) => note.subject === subject)
  // What each noted text is about; a text noted about none is checked against every decision whose words it uses.
  const aboutOther = new Map<string, Set<string>>()
  for (const note of notes) aboutOther.set(note.where, new Set([...(aboutOther.get(note.where) ?? []), note.subject]))
  const decisions = new Map(team.plans.flatMap((plan) => plan.decisions.map((decision) => [decision.key, { plan, decision }])))

  // Every answer stands in a text noted as stating it.
  for (const question of world.questions) {
    if (question.answer === null) continue
    const subject = team.subjects.get(question.id)
    if (subject !== undefined) {
      const asks = question.labels?.asks
      if (asks === "changed-when") {
        const changed = question.evidence.flatMap((where) =>
          notesOf(subject).filter((note) => note.where === where && note.role === "change" && note.at.slice(0, 10) === question.answer)
        )
        if (changed.length === 0) fail("answer-stated", `${question.id}: no change noted on ${question.answer}`)
        continue
      }
      const stated = question.evidence.some((where) =>
        notesOf(subject).some(
          (note) =>
            note.where === where && note.value === question.answer && STATING.has(note.role) && states(textOf(note) ?? "", note.value)
        )
      )
      if (!stated) fail("answer-stated", `${question.id}: no evidence states ${question.answer}`)
      continue
    }
    const key = question.evidence[0] ?? ""
    const task = tasksIn(world.timeline).find((made) => made.key === key)
    if (task === undefined) {
      fail("answer-stated", `${question.id}: the tracker has no ${key}`)
      continue
    }
    const field = question.id.includes("-owner-") ? "assignee" : question.id.includes("-due-") ? "dueDate" : "status"
    const shown = task[field].map((held) =>
      field === "assignee" ? (world.people.find((one) => one.id === held.value)?.name ?? held.value) : held.value
    )
    const asks = question.labels?.asks
    const expected = asks === "tracker-before" ? shown.at(-2) : asks === "tracker-on-day" ? undefined : shown.at(-1)
    if (expected === undefined ? !shown.includes(question.answer) : expected !== question.answer) {
      fail("answer-stated", `${question.id}: the tracker does not hold ${question.answer}`)
    }
  }

  for (const { plan, decision } of decisions.values()) {
    const subject = decision.key
    const made = world.timeline.flatMap((happening) =>
      happening.type === "decision.made" && happening.topic === subject ? [happening] : []
    )
    const last = made.at(-1)
    if (last === undefined || made.length !== decision.changes.length + 1) {
      fail("decisions", `${subject}: ${made.length} decisions, planned ${decision.changes.length + 1}`)
      continue
    }
    const own = notesOf(subject)
    for (const one of made) {
      if (!own.some((note) => DECIDING.has(note.role) && note.where === one.statedIn && note.value === one.value && note.at === one.at)) {
        fail("decisions", `${subject}: the decision on ${one.value} has no note`)
      }
    }
    for (const note of own.filter((one) => DECIDING.has(one.role))) {
      if (!made.some((one) => one.statedIn === note.where && one.value === note.value))
        fail("decisions", `${subject}: ${note.where} is noted as deciding`)
    }
    // Nothing after the last change states another value as a decision of the topic.
    for (const note of own.filter((one) => one.at > last.at)) {
      if (DECIDING.has(note.role)) fail("after-last", `${subject}: ${note.where} decides after the last change`)
      if (note.role === "restated" && note.value !== last.value) fail("after-last", `${subject}: ${note.where} restates ${note.value}`)
      if (note.role === "stale" && note.value === last.value)
        fail("after-last", `${subject}: ${note.where} is stale with the value that holds`)
    }
    const later = decision.lookAlike
    const lookAlikes = own.filter((note) => note.role === "echo" || note.role === "proposal" || note.role === "narrower")
    if (
      later === undefined
        ? lookAlikes.length > 0
        : lookAlikes.length !== 1 || lookAlikes[0]?.role !== later.kind || (lookAlikes[0]?.at ?? "") <= last.at
    ) {
      fail("look-alike", `${subject}: its later lines are ${lookAlikes.map((note) => note.role).join(", ") || "none"}`)
    }
    const place = team.places.get(plan.slug)
    if (place === undefined) continue
    const others = decision.topic.values.filter((value) => value !== last.value)
    const namesTopic = (text: string): boolean =>
      holds(text, decision.topic.name.replace(/^the /, "")) || decision.topic.terms.every((term) => holds(text, term))
    const spoken = [...messages.entries(), ...lines.entries()].filter(
      ([, text]) =>
        text.at > last.at && (text.home === place.channel || text.home === team.teamChannel || text.home.startsWith(place.meetings))
    )
    for (const [where, { text }] of spoken) {
      // A text noted as being about another decision, which happens to share this one's words, is that decision's.
      if (aboutOther.get(where)?.has(subject) === false) continue
      if (!namesTopic(text) || !others.some((value) => states(text, value))) continue
      if (!own.some((note) => note.where === where && NOT_DECIDING.has(note.role)))
        fail("after-last", `${subject}: ${where} states another value`)
    }
    staleness(decision, last.at, last.value, versions.get(place.document) ?? [], own, place.document, fail)
  }

  const values = team.plans.flatMap((plan) => plan.decisions.flatMap((decision) => decision.topic.values))
  for (const id of team.chatter) {
    const text = messages.get(id)?.text ?? ""
    if (/\d/.test(text) || values.some((value) => states(text, value))) fail("chatter", `${id} states a value`)
  }

  const everything = [
    ...[...messages.values(), ...lines.values()].map((text) => text.text),
    ...[...versions.values()].flat().flatMap((version) => version.sections.map((section) => `${section.heading} ${section.text}`)),
    ...tracker
  ]
  for (const question of world.questions.filter((asked) => asked.kind === "unanswerable")) {
    for (const term of question.terms) {
      if (everything.some((text) => holds(text, term))) fail("unanswerable", `${question.id}: a text holds ${term}`)
    }
  }
  return problems
}

/**
 * The document after a decision's last change: saved again with the old value and noted as stale where the plan says so,
 * never saved again where the plan says it is not, and otherwise holding no value but the one that holds.
 */
function staleness(
  decision: DecisionPlan,
  lastAt: string,
  standing: string,
  versions: readonly (DocumentWritten | DocumentEdited)[],
  own: readonly Note[],
  document: string,
  fail: (check: string, detail: string) => void
): void {
  const after = versions.filter((version) => version.at > lastAt)
  const heading = headingOf(decision.topic.name)
  const stale = after.filter((version) => {
    const section = version.sections.find((one) => one.heading === heading)
    return section !== undefined && !statesValue(section.text, standing)
  })
  const notedStale = stale.every((version) =>
    own.some((note) => note.where === document && note.at === version.at && note.role === "stale")
  )
  if (!notedStale) fail("stale", `${decision.key}: a stale version is not noted as stale`)
  if (decision.stale === true && stale.length === 0) fail("stale", `${decision.key}: the document is not saved again with the old value`)
  if (decision.stale === false && after.length > 0)
    fail("stale", `${decision.key}: the document is saved after the last change, day ${lastDay(decision)}`)
  if (decision.stale === null && stale.length > 0)
    fail("stale", `${decision.key}: the document holds an old value it was not planned to hold`)
}
