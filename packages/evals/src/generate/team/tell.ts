import type { DocumentEdited, DocumentWritten, Happening, MeetingHeld, Section, TranscriptLine } from "../../world/timeline"
import type { Person } from "../../world/world"
import type { Calendar } from "../calendar"
import type { Draw } from "../draw"
import { MEETING_CLOSED, MEETING_OPENED, MEETING_SMALL_TALK } from "../wording"
import type { ChangePlan, DecisionPlan, ProjectPlan, Wording } from "./plan"
import { type LineWords, placesOf, POOLS, type PoolName, type TeamSet, upper } from "./pools"

/** What a text does with a value: decides it, says it again, holds it stale, or says it in a later line that decides nothing. */
export type NoteRole = "first" | "change" | "restated" | "stale" | "echo" | "proposal" | "narrower"

/** One value of a decision that a text holds, and why: the evidence of a question and the audit are read from these. */
export interface Note {
  /** The id the world knows the text by: a message, a transcript line, or the document. */
  where: string
  /** When the text was written or said; for the document, the moment of the version that holds the value. */
  at: string
  subject: string
  value: string
  role: NoteRole
}

/** A piece of text made from one hand-written form, with the words it was given, so that a test can make it again. */
export interface Rendered {
  where: string
  pool: PoolName
  place: number
  words: LineWords
  text: string
}

/** A project as the tracker's story left it, into which its decisions are told. */
export interface ProjectStory {
  plan: ProjectPlan
  /** The project's people, in the order of its plan: the lead, the author of the document, then the others. */
  people: Person[]
  channel: string
  document: { id: string; title: string }
  /** What the tracker's story already holds: its messages, meetings and the versions of the document. */
  timeline: Happening[]
}

export interface TeamTold {
  timeline: Happening[]
  notes: Note[]
  rendered: Rendered[]
}

/** Where a message goes: as a reply in a thread, soon after the message before it, or late in the day. */
interface PostOptions {
  thread?: string
  soon?: boolean
  late?: boolean
}

/** A line made from a form, which `keep` records under the id the text is given. */
interface Made {
  text: string
  keep: (where: string) => void
}

interface Line {
  speaker: string
  text: string
  /** Called once the line has its place in the meeting, with its id and the moment its last word was said. */
  placed?: (where: string, at: string) => void
}

/** A meeting of a project's day: the lines the tracker's story gave it, and those the decisions add before its closing lines. */
interface Draft {
  id: string
  title: string
  at: string
  by: string
  head: TranscriptLine[]
  added: Line[]
  tail: Line[]
  /** What the tracker's story held of the meeting, which the finished one replaces. */
  original?: MeetingHeld
}

interface SectionChange {
  key: string
  heading: string
  text: string
  value: string
}

/** An edit of the document the decisions make: a section's new text, or a note that touches no decision. */
interface DocumentChange {
  at: string
  section?: SectionChange
  note?: string
}

const MEETING_STARTS = 14 * 60
const CLOSING = new Set<string>([...MEETING_CLOSED, ...MEETING_SMALL_TALK])
const EMPTY_WORDS: LineWords = { topic: "", statement: "", restatement: "", value: "", old: "", narrower: "", name: "" }

/** A topic's sentence with its value in place. */
export function stated(sentence: string, value: string): string {
  return sentence.replace("{value}", value)
}

/** A topic's name as a document's heading: without its article, and with a capital. */
export function headingOf(name: string): string {
  return upper(name.replace(/^the /, ""))
}

/**
 * Tells every project's decisions as its plan has them: threads and replies in its channel, lines of its meetings and
 * edits of its document, each noted with what it does with a value, and the moment each decision is made.
 */
export function tellDecisions(draw: Draw, calendar: Calendar, set: TeamSet, stories: readonly ProjectStory[]): TeamTold {
  const notes: Note[] = []
  const rendered: Rendered[] = []
  const tellers = stories.map((story) => projectTeller(draw, calendar, set, story, notes, rendered))
  // Scenes of one day are played in a drawn order; the sort is stable.
  const scenes = draw.shuffled(tellers.flatMap((teller) => teller.scenes)).sort((one, other) => one.day - other.day)
  for (const scene of scenes) scene.play()
  // Every meeting is finished before any document, so that a document knows which of its values were replaced by then.
  for (const teller of tellers) teller.finishMeetings()
  const timeline = tellers.flatMap((teller) => teller.finish())
  timeline.sort((one, other) => (one.at === other.at ? 0 : one.at < other.at ? -1 : 1))
  return { timeline, notes, rendered }
}

interface Teller {
  scenes: { day: number; play: () => void }[]
  finishMeetings(): void
  /** The project's whole timeline: the tracker's story with its meetings and document replaced by the finished ones. */
  finish(): Happening[]
}

function projectTeller(draw: Draw, calendar: Calendar, set: TeamSet, story: ProjectStory, notes: Note[], rendered: Rendered[]): Teller {
  const { plan, people } = story
  const [lead, author] = [person(people, 0), person(people, 1)]
  const added: Happening[] = []
  const drafts = new Map<number, Draft>()
  const changes: DocumentChange[] = []
  const firstSections: SectionChange[] = []
  // The values each decision has had, with the moment each began to hold, oldest first.
  const histories = new Map<string, { at: string; value: string }[]>()
  let posted = 0

  for (const happening of story.timeline) {
    if (happening.type !== "meeting.held") continue
    const day = calendar.dayOf(happening.at)
    let closing = happening.lines.length
    while (closing > 1 && CLOSING.has(happening.lines[closing - 1]?.text ?? "")) closing -= 1
    drafts.set(day, {
      id: happening.id,
      title: happening.title,
      at: happening.at,
      by: happening.by,
      head: happening.lines.slice(0, closing),
      added: [],
      tail: happening.lines.slice(closing).map(({ speaker, text }) => ({ speaker, text })),
      original: happening
    })
  }
  const written = story.timeline.find((happening): happening is DocumentWritten => happening.type === "document.written")
  if (written === undefined) throw new Error(`the story of ${plan.slug} has no document`)

  const anyone = (...except: Person[]): Person => draw.pick(people.filter((one) => !except.includes(one)))
  const given = (one: Person): string => one.aliases[0] ?? one.name
  const words = (decision: DecisionPlan, value: string, more: Partial<LineWords> = {}): LineWords => ({
    ...EMPTY_WORDS,
    topic: decision.topic.name,
    statement: stated(decision.topic.statement, value),
    restatement: stated(decision.topic.restatement, value),
    value,
    narrower: decision.topic.narrower,
    name: given(anyone()),
    ...more
  })
  /** Makes a line from a form of the set's half of a pool; `keep` records it once the text has its id. */
  const formed = (pool: PoolName, place: number, slots: Partial<LineWords>): Made => {
    const full = { ...EMPTY_WORDS, ...slots }
    const form = POOLS[pool][place]
    if (form === undefined) throw new Error(`the pool ${pool} has no form ${place}`)
    const text = form(full)
    return { text, keep: (where) => void rendered.push({ where, pool, place, words: full, text }) }
  }
  const line = (pool: PoolName, slots: Partial<LineWords> = {}): Made => formed(pool, draw.pick(placesOf(pool, set)), slots)
  /** A line between a question and its answer, by someone other than who asked and who answers, naming a third. */
  const weigh = (asker: Person, decider: Person): { by: Person; place: number; made: Made } => {
    const by = anyone(asker, decider)
    const place = draw.pick(placesOf("weighing", set))
    return { by, place, made: formed("weighing", place, { name: given(anyone(asker, by)) }) }
  }
  const note = (where: string, at: string, subject: string, value: string, role: NoteRole): void =>
    void notes.push({ where, at, subject, value, role })

  const post = (day: number, by: Person, text: string, options: PostOptions = {}): { id: string; at: string } => {
    posted += 1
    const id = `${plan.slug}-talk-${posted}`
    const at =
      options.late === true ? calendar.late(day, 2, 12) : options.soon === true ? calendar.next(day, 1, 5) : calendar.next(day, 4, 18)
    added.push({
      type: "message.posted",
      at,
      by: by.id,
      channel: story.channel,
      id,
      ...(options.thread === undefined ? {} : { thread: options.thread }),
      text
    })
    return { id, at }
  }
  /** Posts a line made from a pool and records it. */
  const postLine = (day: number, by: Person, made: Made, options: PostOptions = {}): { id: string; at: string } => {
    const done = post(day, by, made.text, options)
    made.keep(done.id)
    return done
  }

  const meetingOn = (day: number): Draft => {
    const held = drafts.get(day)
    if (held !== undefined) return held
    const date = calendar.date(day)
    const opened: Line[] = [{ speaker: lead.id, text: draw.pick(MEETING_OPENED) }]
    // One draw of the small talk for the whole meeting, so that nothing is said twice.
    const talk = draw.shuffled(MEETING_SMALL_TALK)
    if (draw.chance(0.5)) opened.push({ speaker: anyone(lead).id, text: talk.pop() ?? "" })
    const draft: Draft = {
      id: `${plan.slug}-sync-${date}`,
      title: `${plan.name} sync`,
      at: calendar.moment(day, MEETING_STARTS),
      by: lead.id,
      head: [],
      added: opened,
      tail: [
        ...talk.slice(0, draw.between(1, 2)).map((text) => ({ speaker: anyone(lead).id, text })),
        { speaker: lead.id, text: draw.pick(MEETING_CLOSED) }
      ]
    }
    drafts.set(day, draft)
    return draft
  }
  const say = (day: number, by: Person, text: string, placed?: Line["placed"]): void => {
    meetingOn(day).added.push({ speaker: by.id, text, ...(placed === undefined ? {} : { placed }) })
  }
  const sayLine = (day: number, by: Person, made: Made, placed?: Line["placed"]): void =>
    say(day, by, made.text, (where, at) => {
      made.keep(where)
      placed?.(where, at)
    })

  const decide = (decision: DecisionPlan, value: string, by: Person, where: string, at: string, role: "first" | "change"): void => {
    added.push({ type: "decision.made", at, by: by.id, topic: decision.key, value, statedIn: where })
    histories.set(decision.key, [...(histories.get(decision.key) ?? []), { at, value }])
    note(where, at, decision.key, value, role)
  }
  const documentText = (decision: DecisionPlan, wording: Wording, value: string): Made => {
    const sentence = stated(wording === "other" ? decision.topic.restatement : decision.topic.statement, value)
    if (draw.chance(0.5)) return { text: `${upper(sentence)}.`, keep: () => undefined }
    const reason = line("documentReason")
    return { text: `${upper(sentence)}. ${reason.text}`, keep: reason.keep }
  }
  const editDocument = (day: number, change: Omit<DocumentChange, "at">): string => {
    const at = calendar.late(day, 10, 40)
    changes.push({ at, ...change })
    return at
  }

  const settle = (decision: DecisionPlan): void => {
    const { day, place, value } = decision.first
    const decider = draw.pick([lead, author])
    const asker = anyone(lead, author)
    const settled = line("first", words(decision, value))
    if (place === "meeting") {
      say(day, asker, decision.topic.ask)
      const weighed = weigh(asker, decider)
      sayLine(day, weighed.by, weighed.made)
      sayLine(day, decider, settled, (where, at) => decide(decision, value, decider, where, at, "first"))
      return
    }
    const thread = post(day, asker, decision.topic.ask).id
    const first = weigh(asker, decider)
    postLine(day, first.by, first.made, { thread, soon: true })
    if (draw.chance(0.5)) {
      // A second view in the thread, in other words than the first.
      const by = anyone(asker, decider, first.by)
      const place = draw.pick(placesOf("weighing", set).filter((one) => one !== first.place))
      postLine(day, by, formed("weighing", place, { name: given(anyone(asker, by)) }), { thread, soon: true })
    }
    const done = postLine(day, decider, settled, { thread, soon: true })
    decide(decision, value, decider, done.id, done.at, "first")
  }

  const change = (decision: DecisionPlan, planned: ChangePlan): void => {
    const { day, place, wording, value } = planned
    const decider = draw.pick([lead, author])
    if (place === "document") {
      const made = documentText(decision, wording, value)
      const at = editDocument(day, { section: { key: decision.key, heading: headingOf(decision.topic.name), text: made.text, value } })
      made.keep(story.document.id)
      decide(decision, value, author, story.document.id, at, "change")
      if (draw.chance(0.5)) postLine(day, author, line("documentUpdated", words(decision, value)), { late: true })
      return
    }
    const pool: PoolName = wording === "same" ? "changeSame" : wording === "other" ? "changeOther" : "byReference"
    const made = line(pool, words(decision, value))
    const opener = wording === "reference" ? line("referenceOpened", words(decision, value)) : undefined
    const raiser = anyone(decider)
    const acknowledged = draw.chance(0.5)
    if (place === "meeting") {
      if (opener !== undefined) {
        sayLine(day, raiser, opener)
        if (draw.chance(0.5)) {
          const weighed = weigh(raiser, decider)
          sayLine(day, weighed.by, weighed.made)
        }
      }
      sayLine(day, decider, made, (where, at) => decide(decision, value, decider, where, at, "change"))
      if (acknowledged) sayLine(day, anyone(decider), line("acknowledged"))
      return
    }
    const thread = opener === undefined ? undefined : postLine(day, raiser, opener).id
    if (thread !== undefined && draw.chance(0.5)) {
      const weighed = weigh(raiser, decider)
      postLine(day, weighed.by, weighed.made, { thread, soon: true })
    }
    const done = postLine(day, decider, made, thread === undefined ? {} : { thread, soon: true })
    decide(decision, value, decider, done.id, done.at, "change")
    if (acknowledged) postLine(day, anyone(decider), line("acknowledged"), { thread: thread ?? done.id, soon: true })
  }

  /** A line after the last change that decides nothing, and the reply that leaves it so. */
  const lookAlike = (decision: DecisionPlan): void => {
    const later = decision.lookAlike
    if (later === undefined) return
    const { kind, day, place, value } = later
    const speaker = kind === "narrower" ? draw.pick([lead, author]) : anyone(lead)
    const made = line(kind, words(decision, value, { old: value }))
    const repliers = draw.shuffled(people.filter((one) => one !== speaker))
    const replies: Made[] =
      kind === "echo"
        ? [line("echoAnswered", { name: given(anyone(speaker, ...repliers.slice(0, 1))) })]
        : kind === "proposal"
          ? draw
              .shuffled(placesOf("declined", set))
              .slice(0, draw.between(1, 2))
              .map((place) => formed("declined", place, {}))
          : []
    const noted = (where: string, at: string): void => note(where, at, decision.key, value, kind)
    if (place === "meeting") {
      sayLine(day, speaker, made, noted)
      for (const [index, reply] of replies.entries()) sayLine(day, repliers[index] ?? anyone(speaker), reply)
      return
    }
    const done = postLine(day, speaker, made)
    noted(done.id, done.at)
    for (const [index, reply] of replies.entries())
      postLine(day, repliers[index] ?? anyone(speaker), reply, { thread: done.id, soon: true })
  }

  const addNote = (day: number): void => {
    const made = line("documentNote")
    editDocument(day, { note: made.text })
    made.keep(story.document.id)
  }

  const scenes: Teller["scenes"] = []
  for (const decision of plan.decisions) {
    if (decision.first.place === "document") {
      const made = documentText(decision, "same", decision.first.value)
      made.keep(story.document.id)
      firstSections.push({ key: decision.key, heading: headingOf(decision.topic.name), text: made.text, value: decision.first.value })
      decide(decision, decision.first.value, author, story.document.id, written.at, "first")
    } else {
      scenes.push({ day: decision.first.day, play: () => settle(decision) })
    }
    for (const planned of decision.changes) scenes.push({ day: planned.day, play: () => change(decision, planned) })
    if (decision.lookAlike !== undefined) scenes.push({ day: decision.lookAlike.day, play: () => lookAlike(decision) })
    const resaved = decision.resaved
    if (resaved !== undefined) scenes.push({ day: resaved, play: () => addNote(resaved) })
  }
  for (const day of plan.noteDays) scenes.push({ day, play: () => addNote(day) })

  const finishedMeetings: MeetingHeld[] = []
  const replaced = new Set<MeetingHeld>()
  const finishMeetings = (): void => {
    for (const [day, draft] of drafts) {
      if (draft.added.length === 0) continue
      const lines: TranscriptLine[] = [...draft.head]
      for (const next of [...draft.added, ...draft.tail]) {
        const before = lines.at(-1)
        const startMs = before === undefined ? 0 : before.endMs + draw.between(4, 9) * 100
        const endMs = startMs + Math.max(1_800, next.text.length * 70)
        lines.push({ speaker: next.speaker, startMs, endMs, text: next.text })
        next.placed?.(`${draft.id}/${lines.length - 1}`, new Date(Date.parse(draft.at) + endMs).toISOString())
      }
      if (calendar.dayOf(draft.at) !== day) throw new Error(`the meeting ${draft.id} is not on day ${day}`)
      if (draft.original !== undefined) replaced.add(draft.original)
      finishedMeetings.push({ type: "meeting.held", at: draft.at, by: draft.by, id: draft.id, title: draft.title, lines })
    }
  }

  /** Every version of the document: the tracker's story's sections first, then a section for each decision it holds, then the notes. */
  const finishDocument = (): (DocumentWritten | DocumentEdited)[] => {
    const versions = story.timeline.filter(
      (happening): happening is DocumentWritten | DocumentEdited =>
        happening.type === "document.written" || happening.type === "document.edited"
    )
    const steps = [...versions.map((version) => ({ at: version.at, version })), ...changes.map((change) => ({ at: change.at, change }))]
    steps.sort((one, other) => (one.at < other.at ? -1 : one.at > other.at ? 1 : 0))
    const sections = new Map<string, SectionChange>(firstSections.map((section) => [section.key, section]))
    // A meeting's decisions are noted when it is finished, after the chat's: each history is put in order of time first.
    for (const history of histories.values()) history.sort((one, other) => (one.at < other.at ? -1 : one.at > other.at ? 1 : 0))
    const kept: string[] = []
    let base: Section[] = written.sections
    const finished: (DocumentWritten | DocumentEdited)[] = []
    for (const step of steps) {
      const touched = "change" in step ? step.change.section?.key : undefined
      if ("version" in step) base = step.version.sections
      else if (step.change.section !== undefined) sections.set(step.change.section.key, step.change.section)
      else if (step.change.note !== undefined) kept.push(step.change.note)
      const all: Section[] = [
        ...base,
        ...[...sections.values()].map(({ heading, text }) => ({ heading, text })),
        ...(kept.length === 0 ? [] : [{ heading: "Notes", text: kept.map((one) => `- ${one}`).join("\n") }])
      ]
      const first = "version" in step && step.version.type === "document.written"
      finished.push(
        first
          ? { ...written, sections: all }
          : { type: "document.edited", at: step.at, by: author.id, document: story.document.id, sections: all }
      )
      for (const section of sections.values()) {
        // The version whose edit wrote the section was noted as deciding it; the first version's sections were too.
        if (section.key === touched || (first && firstSections.some((made) => made.key === section.key))) continue
        const standing = histories.get(section.key)?.findLast((held) => held.at <= step.at)?.value
        note(story.document.id, step.at, section.key, section.value, section.value === standing ? "restated" : "stale")
      }
    }
    return finished
  }

  return {
    scenes,
    finishMeetings,
    finish: () => {
      const documents = finishDocument()
      const kept = story.timeline.filter(
        (happening) =>
          happening.type !== "document.written" &&
          happening.type !== "document.edited" &&
          !(happening.type === "meeting.held" && replaced.has(happening))
      )
      return [...kept, ...finishedMeetings, ...documents, ...added]
    }
  }
}

function person(people: readonly Person[], place: number): Person {
  const found = people[place]
  if (found === undefined) throw new Error(`the project has no person ${place}`)
  return found
}
