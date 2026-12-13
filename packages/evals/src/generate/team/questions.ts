import type { Happening } from "../../world/timeline"
import type { Question, QuestionLabels } from "../../world/world"
import type { Calendar } from "../calendar"
import type { Draw } from "../draw"
import { LAST_DAY } from "../plan"
import { inLowerCase } from "../tell"
import { decisionsIn, heldEarlier } from "../truth"
import { type DecisionPlan, lastDay, type ProjectPlan } from "./plan"
import { lower } from "./pools"
import type { Note } from "./tell"

/** What the analysis asks of a question besides its kind. */
export type Asks =
  "value-now" | "value-before" | "changed-when" | "tracker-now" | "tracker-before" | "tracker-on-day" | "tracker-unchanged" | "unanswerable"

/** A project's questions about its tracker, as the one-project generator asks them, and its document's id. */
export interface ProjectAsked {
  plan: ProjectPlan
  documentId: string
  tracker: readonly Question[]
}

export interface TeamAsked {
  questions: Question[]
  /** The decision each question about one asks of, by the question's id. */
  subjects: ReadonlyMap<string, string>
}

const STATING = new Set(["first", "change"])
// The tracker's questions of a workspace in the one-project generator's kinds: what holds now, before, on a day, and what never changed.
const TRACKER_DECK = [
  "owner-now",
  "due-now",
  "state-now",
  "owner-now",
  "owner-before",
  "due-before",
  "owner-before",
  "owner-on",
  "owner-on",
  "owner-same",
  "due-same",
  "due-same"
]
const UNANSWERABLE_DECK = ["missing-key", "missing-key", "missing-title", "missing-title", "nowhere", "nowhere"]
const ASKS_OF: Readonly<Record<string, Asks>> = {
  "owner-now": "tracker-now",
  "due-now": "tracker-now",
  "state-now": "tracker-now",
  "owner-before": "tracker-before",
  "due-before": "tracker-before",
  "owner-on": "tracker-on-day",
  "owner-same": "tracker-unchanged",
  "due-same": "tracker-unchanged"
}
const BEFORE_PER_PROJECT = 2

const NOW: readonly ((project: string, question: string) => string)[] = [
  (project, question) => `In the ${project}, ${lower(question)}`,
  (project, question) => `For the ${project}: ${question}`,
  (project, question) => `${question.slice(0, -1)}, in the ${project}?`
]
const BEFORE: readonly ((project: string, topic: string) => string)[] = [
  (project, topic) => `In the ${project}, what was ${topic} before its last change?`,
  (project, topic) => `What was ${topic} for the ${project} right before the latest change?`,
  (project, topic) => `Before ${topic} of the ${project} last changed, what was it?`
]
const WHEN: readonly ((project: string, topic: string) => string)[] = [
  (project, topic) => `When did ${topic} of the ${project} last change?`,
  (project, topic) => `On which day did ${topic} in the ${project} change most recently?`,
  (project, topic) => `When was ${topic} for the ${project} last changed?`
]

/**
 * A team's questions: each decision now, some before their last change and when some last changed, a few of the tracker's and a
 * few nothing answers; each with the labels the analysis slices by, which the answerer never reads.
 */
export function askTeam(
  draw: Draw,
  calendar: Calendar,
  timeline: readonly Happening[],
  notes: readonly Note[],
  projects: readonly ProjectAsked[]
): TeamAsked {
  const decisions = decisionsIn(timeline)
  const subjects = new Map<string, string>()
  const trackerDeck = draw.shuffled(TRACKER_DECK)
  const unanswerableDeck = draw.shuffled(UNANSWERABLE_DECK)
  const questions = projects.flatMap(({ plan, documentId, tracker }, index) => {
    const project = inLowerCase(plan.name)
    const evidence = evidenceOf(notes, documentId)
    const labelled = (decision: DecisionPlan, asks: Asks): QuestionLabels => ({
      project: plan.name,
      asks,
      primary: asks === "value-now" && decision.changes.length > 0,
      changes: decision.changes.length,
      firstPlace: decision.first.place,
      lastChangePlace: decision.changes.at(-1)?.place ?? null,
      lastChangeWording: decision.changes.at(-1)?.wording ?? null,
      staleContainer: decision.stale,
      lookAlike: decision.lookAlike?.kind ?? null,
      daysSinceLastChange: decision.changes.length > 0 ? LAST_DAY - lastDay(decision) : null
    })
    const idOf = (decision: DecisionPlan, asks: string): string =>
      `${plan.slug}-${asks}-${decision.topic.name.replace(/^the /, "").replaceAll(/[^a-z0-9]+/gi, "-")}`
    const historyOf = (decision: DecisionPlan) => decisions.get(decision.key) ?? []

    const now = plan.decisions.map((decision): Question => {
      const history = historyOf(decision)
      const answer = history.at(-1)?.value ?? ""
      const id = idOf(decision, "now")
      subjects.set(id, decision.key)
      return {
        id,
        kind: history.length > 1 ? "changed" : "unchanged",
        basis: "conversation",
        question: draw.pick(NOW)(project, decision.topic.question),
        answer,
        previous: history.at(-2)?.value ?? null,
        earlier: heldEarlier(history.map((held) => held.value)),
        evidence: evidence.now(decision.key, answer),
        previousEvidence: evidence.againstNow(decision.key, answer),
        terms: [...decision.topic.terms],
        labels: labelled(decision, "value-now")
      }
    })
    const changed = plan.decisions.filter((decision) => decision.changes.length > 0)
    // A value before the last change is asked where a text that stays states it: a message, a line, or the document as it ends.
    const kept = changed.filter((decision) => evidence.staying(decision.key, historyOf(decision).at(-2)?.value ?? ""))
    const before = draw.shuffled(kept.length >= BEFORE_PER_PROJECT ? kept : changed).slice(0, BEFORE_PER_PROJECT)
    const beforeQuestions = before.map((decision): Question => {
      const previous = historyOf(decision).at(-2)?.value ?? ""
      const id = idOf(decision, "before")
      subjects.set(id, decision.key)
      return {
        id,
        kind: "history",
        basis: "conversation",
        question: draw.pick(BEFORE)(project, decision.topic.name),
        answer: previous,
        previous: null,
        earlier: [],
        evidence: evidence.ever(decision.key, previous),
        previousEvidence: [],
        terms: [...decision.topic.terms],
        labels: labelled(decision, "value-before")
      }
    })
    const when = draw.pick(changed.filter((decision) => !before.includes(decision)))
    const last = historyOf(when).at(-1)
    const whenId = idOf(when, "when")
    subjects.set(whenId, when.key)
    const whenQuestion: Question = {
      id: whenId,
      kind: "history",
      basis: "conversation",
      question: draw.pick(WHEN)(project, when.topic.name),
      answer: calendar.date(calendar.dayOf(last?.at ?? calendar.start)),
      previous: null,
      earlier: [],
      evidence: last === undefined ? [] : [last.statedIn],
      previousEvidence: [],
      terms: [...when.topic.terms],
      labels: labelled(when, "changed-when")
    }
    const ofTracker = (question: Question, asks: Asks): Question => ({
      ...question,
      id: `${plan.slug}-${question.id}`,
      labels: {
        project: plan.name,
        asks,
        primary: false,
        changes: null,
        firstPlace: null,
        lastChangePlace: null,
        lastChangeWording: null,
        staleContainer: null,
        lookAlike: null,
        daysSinceLastChange: null
      }
    })
    const used = new Set<Question>()
    const trackerPicked = trackerDeck.slice(index * 2, index * 2 + 2).flatMap((wanted) => {
      const found =
        tracker.find((question) => question.id.startsWith(`${wanted}-`) && !used.has(question)) ??
        tracker.find((question) => question.basis === "tracker" && !used.has(question))
      if (found === undefined) return []
      used.add(found)
      const prefix = Object.keys(ASKS_OF).find((name) => found.id.startsWith(`${name}-`)) ?? ""
      return [ofTracker(found, ASKS_OF[prefix] ?? "tracker-now")]
    })
    const nowhere = unanswerableDeck[index] ?? "nowhere"
    const unanswerable = tracker.filter((question) => question.kind === "unanswerable")
    const missing = unanswerable.find((question) => question.id.startsWith(nowhere)) ?? unanswerable[0]
    return [
      ...now,
      ...beforeQuestions,
      whenQuestion,
      ...trackerPicked,
      ...(missing === undefined ? [] : [ofTracker(missing, "unanswerable")])
    ]
  })
  return { questions, subjects }
}

/** Which texts state a value of a decision, read from the notes; the document counts by its newest version for what holds now. */
function evidenceOf(notes: readonly Note[], documentId: string) {
  const of = (subject: string) => notes.filter((note) => note.subject === subject)
  const spoken = (subject: string) => of(subject).filter((note) => note.where !== documentId)
  const inDocument = (subject: string) => of(subject).filter((note) => note.where === documentId)
  const newestInDocument = (subject: string): string | undefined =>
    inDocument(subject).reduce<Note | undefined>(
      (newest, note) => (newest === undefined || note.at >= newest.at ? note : newest),
      undefined
    )?.value
  const unique = (ids: readonly string[]): string[] => [...new Set(ids)]
  return {
    now(subject: string, value: string): string[] {
      const said = spoken(subject).filter((note) => STATING.has(note.role) && note.value === value)
      return unique([...said.map((note) => note.where), ...(newestInDocument(subject) === value ? [documentId] : [])])
    },
    againstNow(subject: string, value: string): string[] {
      const said = spoken(subject).filter((note) => (STATING.has(note.role) || note.role === "echo") && note.value !== value)
      const newest = newestInDocument(subject)
      return unique([...said.map((note) => note.where), ...(newest !== undefined && newest !== value ? [documentId] : [])])
    },
    ever(subject: string, value: string): string[] {
      const said = spoken(subject).filter((note) => STATING.has(note.role) && note.value === value)
      const written = inDocument(subject).some((note) => note.value === value && !["echo", "proposal", "narrower"].includes(note.role))
      return unique([...said.map((note) => note.where), ...(written ? [documentId] : [])])
    },
    staying(subject: string, value: string): boolean {
      return spoken(subject).some((note) => STATING.has(note.role) && note.value === value) || newestInDocument(subject) === value
    }
  }
}
