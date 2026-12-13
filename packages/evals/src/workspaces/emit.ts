import {
  type EventKind,
  type PayloadOf,
  personRef,
  type SourceEvent,
  sourceEventSchema,
  type StatusCategory,
  type Visibility
} from "@kuroko/core/events"
import type {
  DocumentEdited,
  DocumentWritten,
  Happening,
  MeetingHeld,
  MessageDeleted,
  MessageEdited,
  MessagePosted,
  PersonRenamed,
  ProjectCreated,
  PullRequestCommented,
  PullRequestMerged,
  PullRequestOpened,
  PullRequestReviewed,
  TaskChanged,
  TaskCreated
} from "../world/timeline"
import { type Channel, PEOPLE_SOURCES, type PeopleSource, type Person, type Question, type TaskState, type World } from "../world/world"

export const SOURCES = ["slack", "linear", "github", "gdrive", "meeting"] as const
export type Source = (typeof SOURCES)[number]

/** The file that holds each source's events, one event to a line. */
export const STREAM_FILES: Readonly<Record<Source, string>> = {
  slack: "slack.jsonl",
  linear: "linear.jsonl",
  github: "github.jsonl",
  gdrive: "docs.jsonl",
  meeting: "meetings.jsonl"
}

/** The file that holds the people: one stream for every source that knows people. */
export const PEOPLE_FILE = "people.jsonl"

/** An object in one source's stream of events. */
export interface ObjectRef {
  source: Source
  objectId: string
}

/** A question as questions.json holds it: its evidence names objects in the event streams. */
export interface EmittedQuestion extends Omit<Question, "evidence" | "previousEvidence"> {
  evidence: ObjectRef[]
  previousEvidence: ObjectRef[]
}

/** A world as its sources would report it. */
export interface EmittedWorkspace {
  /** What happened in each source, in the order the source would deliver it; no person is among these. */
  events: Record<Source, SourceEvent[]>
  /** Every person as each source knows them, a new handle as a later version, in the order they would be delivered. */
  people: SourceEvent[]
  /** Where each thing in the world went, by the id the world knows it by. */
  objects: ReadonlyMap<string, ObjectRef>
  workspace: Pick<World, "name" | "description" | "start" | "end" | "people">
  questions: EmittedQuestion[]
}

type Envelope = Pick<SourceEvent, "source" | "objectId" | "sourceVersion" | "via" | "occurredAt" | "actorRef" | "visibility">
type FieldChange = PayloadOf<"issue">["changes"][number]

/** A task as the tracker holds it now, and every change the tracker recorded. */
interface Task {
  created: TaskCreated
  status: TaskState
  /** A person's id. */
  assignee: string
  dueDate: string
  changes: FieldChange[]
}

/** GitHub's names for the states a pull request of the world is in, with the category each counts as; they have no ids. */
const PULL_REQUEST_CATEGORIES = { open: "started", merged: "done" } as const satisfies Record<string, StatusCategory>

interface PullRequest {
  opened: PullRequestOpened
  status: keyof typeof PULL_REQUEST_CATEGORIES
  changes: FieldChange[]
}

interface Message {
  objectId: string
  visibility: Visibility
  payload: PayloadOf<"message">
}

/** What the timeline has built so far: each later entry changes what an earlier one left here. */
interface State {
  people: ReadonlyMap<string, Person>
  channels: ReadonlyMap<string, Channel>
  /** The tracker's states, by name. */
  states: ReadonlyMap<string, TaskState>
  /** The world's first moment, from which every source knows its people. */
  start: string
  objects: Map<string, ObjectRef>
  /** The id of the thing that went to each object, by the object's source and id. */
  taken: Map<string, string>
  tasks: Map<string, Task>
  pullRequests: Map<number, PullRequest>
  documents: Map<string, DocumentWritten>
  messages: Map<string, Message>
}

/**
 * Turns a world into the events its sources would deliver and the questions asked of them; throws when the world refers to
 * something it does not have by then, yields an event the event schema refuses, or tells two things a source could not tell apart.
 */
export function emitWorkspace(world: World): EmittedWorkspace {
  const state: State = {
    people: new Map(world.people.map((person) => [person.id, person])),
    channels: new Map(world.channels.map((channel) => [channel.id, channel])),
    states: new Map(world.states.map((taskState) => [taskState.name, taskState])),
    start: world.start,
    objects: new Map(),
    taken: new Map(),
    tasks: new Map(),
    pullRequests: new Map(),
    documents: new Map(),
    messages: new Map()
  }
  const everyone = world.people.flatMap((person) => sourcesOf(person).map((source) => personVersion(state, person, source)))
  const all = [...everyone, ...world.timeline.flatMap((happening) => eventsOf(state, happening))]
  all.forEach(assertFitsSchema)
  assertDistinctVersions(all)
  const [people, things] = [all.filter((event) => event.kind === "person"), all.filter((event) => event.kind !== "person")]
  // The sort is stable, so events of the same moment stay in the order they happened.
  const delivered = (source: Source): SourceEvent[] => things.filter((event) => event.source === source).sort(byOccurredAt)
  return {
    events: {
      slack: delivered("slack"),
      linear: delivered("linear"),
      github: delivered("github"),
      gdrive: delivered("gdrive"),
      meeting: delivered("meeting")
    },
    people: people.sort(byOccurredAt),
    objects: state.objects,
    workspace: {
      name: world.name,
      description: world.description,
      start: world.start,
      end: world.end,
      people: world.people.map(({ id, name, aliases, handle, login, email, ids }) => ({
        id,
        name,
        aliases,
        handle,
        ...(login === undefined ? {} : { login }),
        email,
        ids
      }))
    },
    questions: world.questions.map((question) => emittedQuestion(state, question))
  }
}

/** The files a workspace is kept in, by name, each as the exact text to write. */
export function workspaceFiles(world: World): Record<string, string> {
  const { events, people, workspace, questions } = emitWorkspace(world)
  const files: Record<string, string> = {}
  for (const source of SOURCES) files[STREAM_FILES[source]] = linesOf(events[source])
  files[PEOPLE_FILE] = linesOf(people)
  files["workspace.json"] = `${formatJson(workspace)}\n`
  files["questions.json"] = `${formatJson(questions)}\n`
  return files
}

/** Events as a stream's file holds them: one to a line. */
function linesOf(events: SourceEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("")
}

function eventsOf(state: State, happening: Happening): SourceEvent[] {
  switch (happening.type) {
    case "person.renamed":
      return [personVersion(state, known(state.people, happening.by, "person"), happening.source, happening)]
    case "project.created":
      return projectCreated(state, happening)
    case "task.created":
      return taskCreated(state, happening)
    case "task.changed":
      return taskChanged(state, happening)
    case "pull_request.opened":
      return pullRequestOpened(state, happening)
    case "pull_request.reviewed":
    case "pull_request.commented":
      return pullRequestComment(state, happening)
    case "pull_request.merged":
      return pullRequestMerged(state, happening)
    case "document.written":
      return documentWritten(state, happening)
    case "document.edited":
      return documentEdited(state, happening)
    case "message.posted":
      return messagePosted(state, happening)
    case "message.edited":
      return messageEdited(state, happening)
    case "message.deleted":
      return messageDeleted(state, happening)
    case "meeting.held":
      return meetingHeld(state, happening)
    // A decision is what the world knows was settled; a source records only the text that says so.
    case "decision.made":
      return []
  }
}

/** A person as one source knows them: from the world's first moment on or, once that source renamed them, from then on. */
function personVersion(state: State, person: Person, source: PeopleSource, renamed?: PersonRenamed): SourceEvent {
  const at = renamed?.at ?? state.start
  // GitHub shows a login inside an item and nothing more of the person: the login is the only name it gives them, and it
  // gives no address it vouches for and no day they joined.
  const loginOnly = source === "github"
  const handle = renamed?.handle ?? (loginOnly ? (person.login ?? person.handle) : person.handle)
  return {
    source,
    objectId: refOf(state, source, person.id),
    sourceVersion: at,
    via: "backfill",
    occurredAt: at,
    actorRef: null,
    visibility: "public",
    kind: "person",
    op: "upsert",
    payload: {
      url: null,
      createdAt: loginOnly ? null : state.start,
      displayName: loginOnly ? handle : person.name,
      handle,
      email: loginOnly ? null : person.email,
      bot: false
    }
  }
}

/** The project as the tracker reports it: a document whose one field is its state, under an id that begins "project:". */
function projectCreated(state: State, happening: ProjectCreated): SourceEvent[] {
  const objectId = `project:${happening.trackerId}`
  place(state, happening.id, { source: "linear", objectId })
  return [
    upsert(envelope(state, "linear", objectId, happening, "public"), "document", {
      url: `https://linear.example/project/${happening.id}`,
      createdAt: happening.at,
      authorName: nameOf(state, happening.by),
      title: happening.name,
      text: happening.description,
      containerId: null,
      fields: { status: happening.status },
      statusCategory: happening.statusCategory
    })
  ]
}

function taskCreated(state: State, happening: TaskCreated): SourceEvent[] {
  const { assignee, dueDate } = happening
  const task: Task = { created: happening, status: known(state.states, happening.status, "state"), assignee, dueDate, changes: [] }
  place(state, happening.task, { source: "linear", objectId: issueId(happening.task) })
  state.tasks.set(happening.task, task)
  return [issueVersion(state, task, happening)]
}

function taskChanged(state: State, happening: TaskChanged): SourceEvent[] {
  const before = known(state.tasks, happening.task, "task")
  const task: Task = { ...before, ...changed(state, before, happening) }
  state.tasks.set(happening.task, task)
  return [issueVersion(state, task, happening)]
}

/** What a change leaves of a task: the field's new value, and the change as the tracker records it, ids and categories beside the names. */
function changed(state: State, before: Task, happening: TaskChanged): Partial<Task> {
  const recorded = { at: happening.at, actorRef: refOf(state, "linear", happening.by) }
  const after = (change: FieldChange): FieldChange[] => [...before.changes, change]
  switch (happening.field) {
    case "assignee": {
      const [from, to] = [before.assignee, happening.to]
      const refs = { fromRef: refOf(state, "linear", from), toRef: refOf(state, "linear", to) }
      return { assignee: to, changes: after({ field: "assignee", from: nameOf(state, from), to: nameOf(state, to), ...recorded, ...refs }) }
    }
    case "status": {
      const [from, to] = [before.status, known(state.states, happening.to, "state")]
      const sides = { fromRef: from.id, toRef: to.id, fromCategory: from.category, toCategory: to.category }
      return { status: to, changes: after({ field: "status", from: from.name, to: to.name, ...recorded, ...sides }) }
    }
    case "dueDate":
      return { dueDate: happening.to, changes: after({ field: "dueDate", from: before.dueDate, to: happening.to, ...recorded }) }
  }
}

/** The task as the tracker reports it after `cause`: every version carries the whole record of changes so far. */
function issueVersion(state: State, task: Task, cause: TaskCreated | TaskChanged): SourceEvent {
  const { created, status, assignee, dueDate, changes } = task
  return upsert(envelope(state, "linear", issueId(created.task), cause, "public"), "issue", {
    url: `https://linear.example/issue/${created.task}`,
    createdAt: created.at,
    authorName: nameOf(state, created.by),
    key: created.task,
    title: created.title,
    text: created.description,
    containerId: null,
    fields: { status: status.name, assignee: nameOf(state, assignee), dueDate },
    changes,
    refs: { assignee: [refOf(state, "linear", assignee)], status: status.id },
    statusCategory: status.category
  })
}

function pullRequestOpened(state: State, happening: PullRequestOpened): SourceEvent[] {
  const pullRequest: PullRequest = { opened: happening, status: "open", changes: [] }
  place(state, `#${happening.number}`, { source: "github", objectId: pullRequestId(happening) })
  state.pullRequests.set(happening.number, pullRequest)
  return [pullRequestVersion(state, pullRequest, happening)]
}

function pullRequestMerged(state: State, happening: PullRequestMerged): SourceEvent[] {
  const before = known(state.pullRequests, happening.number, "pull request")
  const actorRef = refOf(state, "github", happening.by)
  const categories = { fromCategory: PULL_REQUEST_CATEGORIES[before.status], toCategory: PULL_REQUEST_CATEGORIES.merged }
  const change = { field: "status", from: before.status, to: "merged", at: happening.at, actorRef, ...categories }
  const pullRequest: PullRequest = { ...before, status: "merged", changes: [...before.changes, change] }
  state.pullRequests.set(happening.number, pullRequest)
  return [pullRequestVersion(state, pullRequest, happening)]
}

function pullRequestVersion(state: State, pullRequest: PullRequest, cause: PullRequestOpened | PullRequestMerged): SourceEvent {
  const { opened, status } = pullRequest
  return upsert(envelope(state, "github", pullRequestId(opened), cause, "public"), "pull_request", {
    url: pullRequestUrl(opened),
    createdAt: opened.at,
    authorName: nameOf(state, opened.by),
    key: `#${opened.number}`,
    title: opened.title,
    text: opened.description,
    containerId: opened.repository,
    fields: { status, reviewer: nameOf(state, opened.reviewer) },
    changes: pullRequest.changes,
    statusCategory: PULL_REQUEST_CATEGORIES[status]
  })
}

function pullRequestComment(state: State, happening: PullRequestReviewed | PullRequestCommented): SourceEvent[] {
  const { opened } = known(state.pullRequests, happening.number, "pull request")
  const objectId = `comment:${happening.id}`
  place(state, happening.id, { source: "github", objectId })
  return [
    upsert(envelope(state, "github", objectId, happening, "public"), "comment", {
      url: `${pullRequestUrl(opened)}#${happening.id}`,
      createdAt: happening.at,
      authorName: nameOf(state, happening.by),
      parentId: pullRequestId(opened),
      text: happening.text
    })
  ]
}

function documentWritten(state: State, happening: DocumentWritten): SourceEvent[] {
  place(state, happening.id, { source: "gdrive", objectId: documentId(happening) })
  state.documents.set(happening.id, happening)
  return [documentVersion(state, happening, happening)]
}

function documentEdited(state: State, happening: DocumentEdited): SourceEvent[] {
  return [documentVersion(state, known(state.documents, happening.document, "document"), happening)]
}

/** The document as it reads after `cause`: its author on the first line, then each section under its heading. */
function documentVersion(state: State, written: DocumentWritten, cause: DocumentWritten | DocumentEdited): SourceEvent {
  const author = nameOf(state, written.by)
  const sections = cause.sections.map((section) => `## ${section.heading}\n\n${section.text}`)
  return upsert(envelope(state, "gdrive", documentId(written), cause, "public"), "document", {
    url: `https://gdrive.example/document/${written.id}`,
    createdAt: written.at,
    authorName: author,
    title: written.title,
    text: [`Author: ${author}`, ...sections].join("\n\n"),
    containerId: null
  })
}

function messagePosted(state: State, happening: MessagePosted): SourceEvent[] {
  const channel = known(state.channels, happening.channel, "channel")
  const time = slackTime(happening.at)
  const message: Message = {
    objectId: `message:${channel.id}/${time}`,
    visibility: channel.visibility,
    payload: {
      url: `https://slack.example/archives/${channel.id}/p${time.replace(".", "")}`,
      createdAt: happening.at,
      authorName: nameOf(state, happening.by),
      containerId: channel.id,
      containerName: channel.name,
      parentId: happening.thread === undefined ? null : known(state.messages, happening.thread, "message").objectId,
      text: happening.text
    }
  }
  place(state, happening.id, { source: "slack", objectId: message.objectId })
  state.messages.set(happening.id, message)
  return [upsert(envelope(state, "slack", message.objectId, happening, message.visibility), "message", message.payload)]
}

function messageEdited(state: State, happening: MessageEdited): SourceEvent[] {
  const before = known(state.messages, happening.message, "message")
  const message: Message = { ...before, payload: { ...before.payload, text: happening.text } }
  state.messages.set(happening.message, message)
  return [upsert(envelope(state, "slack", message.objectId, happening, message.visibility), "message", message.payload)]
}

function messageDeleted(state: State, happening: MessageDeleted): SourceEvent[] {
  const { objectId, visibility } = known(state.messages, happening.message, "message")
  return [{ ...envelope(state, "slack", objectId, happening, visibility), kind: "message", op: "tombstone", payload: null }]
}

function meetingHeld(state: State, happening: MeetingHeld): SourceEvent[] {
  return happening.lines.map((line, seq) => {
    const objectId = `transcript_segment:${happening.id}/${seq}`
    // A line exists from the moment it is final, which is when its last word has been said.
    const spoken = { at: new Date(Date.parse(happening.at) + line.endMs).toISOString(), by: line.speaker }
    place(state, `${happening.id}/${seq}`, { source: "meeting", objectId })
    return upsert(envelope(state, "meeting", objectId, spoken, "private"), "transcript_segment", {
      url: null,
      createdAt: spoken.at,
      authorName: nameOf(state, line.speaker),
      meetingId: happening.id,
      meetingTitle: happening.title,
      seq,
      channel: line.speaker === happening.by ? "microphone" : "system",
      startMs: line.startMs,
      endMs: line.endMs,
      text: line.text
    })
  })
}

/**
 * What every event says of the version it reports: the time it happened names the version, so later ones sort after earlier
 * ones, and whoever did it is named by the id the source has for them; a meeting names nobody: its channel is the speaker.
 */
function envelope(state: State, source: Source, objectId: string, cause: { at: string; by: string }, visibility: Visibility): Envelope {
  const actorRef = source === "meeting" ? null : refOf(state, source, cause.by)
  return { source, objectId, sourceVersion: cause.at, via: "backfill", occurredAt: cause.at, actorRef, visibility }
}

function upsert<K extends EventKind>(common: Envelope, kind: K, payload: PayloadOf<K>): SourceEvent {
  return { ...common, kind, op: "upsert", payload }
}

function issueId(key: string): string {
  return `issue:${key}`
}

function pullRequestId(opened: PullRequestOpened): string {
  return `pull_request:${opened.repository}#${opened.number}`
}

function pullRequestUrl(opened: PullRequestOpened): string {
  return `https://github.example/${opened.repository}/pull/${opened.number}`
}

function documentId(written: DocumentWritten): string {
  return `document:${written.id}`
}

/** A time as Slack writes it, which is also how Slack names a message: seconds since 1970, a dot, six digits of microseconds. */
function slackTime(at: string): string {
  const milliseconds = Date.parse(at)
  return `${Math.floor(milliseconds / 1000)}.${String((milliseconds % 1000) * 1000).padStart(6, "0")}`
}

function nameOf(state: State, personId: string): string {
  return known(state.people, personId, "person").name
}

/** The sources that know a person, in the order the people's stream lists them. */
function sourcesOf(person: Person): PeopleSource[] {
  return PEOPLE_SOURCES.filter((source) => person.ids[source] !== undefined)
}

/** A person as a source names them, in the one form every event uses; throws for a person the source has no id for. */
function refOf(state: State, source: PeopleSource, personId: string): string {
  const id = known(state.people, personId, "person").ids[source]
  if (id === undefined) throw new Error(`the world refers to the person ${JSON.stringify(personId)} in ${source}, which has no id for them`)
  return personRef(source, id)
}

/**
 * Notes which object a thing of the world went to. Throws for a second thing under one id, and for two things that would be
 * one object: a source tells its objects apart by their ids, and ingest would take the second thing for the first.
 */
function place(state: State, id: string, ref: ObjectRef): void {
  const object = `${ref.source} ${ref.objectId}`
  const other = state.taken.get(object)
  if (state.objects.has(id)) throw new Error(`the world has two things called ${JSON.stringify(id)}`)
  if (other !== undefined) {
    throw new Error(`the things ${JSON.stringify(other)} and ${JSON.stringify(id)} of the world would be one object, ${object}`)
  }
  state.objects.set(id, ref)
  state.taken.set(object, id)
}

/** What the world calls by `id`, or an error saying the world has no such thing where it refers to it. */
function known<K extends string | number, T>(things: ReadonlyMap<K, T>, id: K, what: string): T {
  const thing = things.get(id)
  if (thing === undefined) throw new Error(`the world refers to the ${what} ${JSON.stringify(id)}, which does not exist at that point`)
  return thing
}

function emittedQuestion(state: State, question: Question): EmittedQuestion {
  return {
    id: question.id,
    kind: question.kind,
    basis: question.basis,
    question: question.question,
    answer: question.answer,
    previous: question.previous,
    earlier: question.earlier,
    evidence: question.evidence.map((id) => known(state.objects, id, "evidence")),
    previousEvidence: question.previousEvidence.map((id) => known(state.objects, id, "evidence")),
    terms: question.terms,
    ...(question.labels === undefined ? {} : { labels: question.labels })
  }
}

// TypeScript cannot check a time's form or tie a payload to its kind, so every event meets the schema before it is written.
function assertFitsSchema(event: SourceEvent): void {
  const parsed = sourceEventSchema.safeParse(event)
  if (!parsed.success) {
    throw new Error(`the ${event.kind} event of ${event.source} ${event.objectId} at ${event.occurredAt} does not fit the event schema`, {
      cause: parsed.error
    })
  }
}

/**
 * Throws when two events are the same version of one object, as two things that happen to it at one moment are: a
 * version is named after its time, and ingest keeps the first event of a name and drops the other without a word.
 */
function assertDistinctVersions(events: SourceEvent[]): void {
  const seen = new Set<string>()
  for (const { source, kind, objectId, sourceVersion } of events) {
    const version = JSON.stringify([source, kind, objectId, sourceVersion])
    if (seen.has(version)) throw new Error(`two events of the world are both the version ${sourceVersion} of ${source} ${objectId}`)
    seen.add(version)
  }
}

function byOccurredAt(first: SourceEvent, second: SourceEvent): number {
  if (first.occurredAt === second.occurredAt) return 0
  return first.occurredAt < second.occurredAt ? -1 : 1
}

/**
 * The workspace or its questions as JSON, laid out as the repository's formatter lays it out so that formatting the fixtures
 * changes nothing: two spaces a level, and a list of plain values on one line.
 */
function formatJson(value: unknown, indent = ""): string {
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    const items: unknown[] = value
    if (items.every((item) => typeof item !== "object" || item === null)) return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`
    return `[\n${items.map((item) => `${inner}${formatJson(item, inner)}`).join(",\n")}\n${indent}]`
  }
  if (typeof value !== "object" || value === null) return JSON.stringify(value)
  const members = Object.entries(value).map(
    ([key, member]: [string, unknown]) => `${inner}${JSON.stringify(key)}: ${formatJson(member, inner)}`
  )
  return `{\n${members.join(",\n")}\n${indent}}`
}
