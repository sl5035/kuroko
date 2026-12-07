import { VISIBILITIES, type EventKind, type PayloadOf, type Visibility } from "../connectors/contract"
import { KurokoError } from "../platform/errors"
import { BARE_COMMENT_TITLE } from "../store/vectors"

const WINDOW_MINUTES = 15
const LINES_PER_WINDOW = 8
const TITLE_EXCERPT_CHARS = 80

const SIMPLE_KEY = /^(thread|object|doc):(.+)$/s
const WINDOW_KEY = /^window:(.+):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/s
const MEETING_KEY = /^meeting:(.+):(\d+)$/s

/** What decides the unit an object belongs to. */
export interface UnitObject {
  kind: string
  objectId: string
  parentId: string | null
  /** The channel or repository the object is in; for a transcript line, its meeting. */
  containerId: string | null
  createdAt: string | null
  /** Whether a live message names this object as its parent. */
  hasReplies: boolean
  /** A transcript line's place in its meeting; null for every other kind. */
  seq: number | null
}

/** What a unit key says about the objects in its unit. */
export type UnitSelector =
  | { type: "thread"; rootId: string }
  | { type: "window"; containerId: string; from: string; before: string }
  | { type: "object" | "doc"; objectId: string }
  | { type: "meeting"; meetingId: string; fromSeq: number; beforeSeq: number }

interface Version {
  objectId: string
  eventId: string
  eventSeq: number
  occurredAt: string
  visibility: Visibility
}

/** The kinds whose objects are cut into chunks. A person is stored and never cut. */
type CutKind = Exclude<EventKind, "person">

/** A live object as its unit sees it: the newest version, with its content. */
export type Member = { [K in CutKind]: Version & { kind: K; payload: PayloadOf<K> } }[CutKind]

type MemberOf<K extends CutKind> = Extract<Member, { kind: K }>

/** What the object a comment was made on is called. */
export interface ParentName {
  key: string | null
  title: string | null
}

export type UnitKind = "thread" | "window" | "issue" | "pull_request" | "comment" | "document" | "meeting"

/** One member's text inside a unit, written from the version the event at `eventSeq` holds. */
export interface UnitPart {
  objectId: string
  eventSeq: number
  text: string
}

/** The thing worth searching as a whole: a thread, a stretch of a channel, an issue, a document, a stretch of a meeting. */
export interface Unit {
  key: string
  kind: UnitKind
  source: string
  title: string
  /**
   * The object the title holds words of, where that is not a member in every chunk: a thread's first message, or the reply
   * that stands in for it, and what a comment was made on while its title names it. Null for every other unit.
   */
  titleObjectId: string | null
  url: string | null
  /** The most private of its members'. */
  visibility: Visibility
  /** When the newest version among its members happened. */
  ts: string
  parts: UnitPart[]
}

export interface UnitInput {
  key: string
  source: string
  /** The live objects whose unit key is `key`. */
  members: readonly Member[]
  /** For a comment's unit: what the comment was made on, when that is live. */
  parent?: ParentName
}

interface Shape {
  kind: UnitKind
  title: string
  titleObjectId: string | null
  /** In the order their parts appear. */
  members: Member[]
}

/** Whether objects of a kind belong to a unit. A person does not: it is stored, and never cut into a chunk. */
export function hasUnit(kind: string): boolean {
  return kind !== "person"
}

/** The key of the unit an object belongs to; every live object whose kind has units is in exactly one. */
export function unitKeyOf(object: UnitObject): string {
  switch (object.kind) {
    case "message":
      if (object.parentId !== null) return `thread:${object.parentId}`
      if (object.hasReplies) return `thread:${object.objectId}`
      return `window:${placed(object.containerId, object, "container")}:${windowStart(placed(object.createdAt, object, "creation time"))}`
    case "issue":
    case "pull_request":
    case "comment":
      return `object:${object.objectId}`
    case "document":
      return `doc:${object.objectId}`
    case "transcript_segment": {
      const window = Math.floor(placed(object.seq, object, "sequence number") / LINES_PER_WINDOW)
      return `meeting:${placed(object.containerId, object, "meeting")}:${window}`
    }
    default:
      throw new KurokoError(`an object of kind ${object.kind} belongs to no unit`)
  }
}

/** Whether a key is that of a thread or of a stretch of a channel: the units whose members arrive in bursts. */
export function isMessageUnitKey(key: string): boolean {
  return key.startsWith("thread:") || key.startsWith("window:")
}

/** Reads a unit key back into what it selects. An id may itself hold colons. */
export function parseUnitKey(key: string): UnitSelector {
  const selector = simpleSelector(key) ?? windowSelector(key) ?? meetingSelector(key)
  // The key is not repeated: an id inside it can be a file's path.
  if (selector === undefined) throw new KurokoError("a unit key has none of the known forms")
  return selector
}

function simpleSelector(key: string): UnitSelector | undefined {
  const [, type, id] = SIMPLE_KEY.exec(key) ?? []
  if (id === undefined) return undefined
  if (type === "thread") return { type, rootId: id }
  return type === "object" || type === "doc" ? { type, objectId: id } : undefined
}

function windowSelector(key: string): UnitSelector | undefined {
  const [, containerId, from] = WINDOW_KEY.exec(key) ?? []
  if (containerId === undefined || from === undefined) return undefined
  const fromMs = Date.parse(from)
  if (Number.isNaN(fromMs)) return undefined
  return { type: "window", containerId, from, before: new Date(fromMs + WINDOW_MINUTES * 60_000).toISOString() }
}

function meetingSelector(key: string): UnitSelector | undefined {
  const [, meetingId, window] = MEETING_KEY.exec(key) ?? []
  if (meetingId === undefined || window === undefined) return undefined
  const fromSeq = Number(window) * LINES_PER_WINDOW
  return { type: "meeting", meetingId, fromSeq, beforeSeq: fromSeq + LINES_PER_WINDOW }
}

/** How a comment's title names what it was made on: an issue or pull request by key and title, a document by title. */
export function parentLabel(parent: ParentName | undefined): string | null {
  if (parent === undefined || parent.title === null) return null
  return parent.key === null ? parent.title : `${parent.key} ${parent.title}`
}

/** Builds a unit from its live members, or returns undefined when it has none: such a unit does not exist. */
export function buildUnit({ key, source, members, parent }: UnitInput): Unit | undefined {
  const shape = shapeOf(parseUnitKey(key), members, parent)
  if (shape === undefined) return undefined
  return {
    key,
    kind: shape.kind,
    source,
    title: shape.title,
    titleObjectId: shape.titleObjectId,
    url: shape.members.find((member) => member.payload.url !== null)?.payload.url ?? null,
    visibility: mostPrivate(shape.members),
    ts: shape.members.reduce((newest, member) => (member.occurredAt > newest ? member.occurredAt : newest), ""),
    parts: shape.members.map((member) => ({ objectId: member.objectId, eventSeq: member.eventSeq, text: partText(member) }))
  }
}

function shapeOf(selector: UnitSelector, members: readonly Member[], parent: ParentName | undefined): Shape | undefined {
  switch (selector.type) {
    case "thread":
      return threadShape(selector.rootId, ofKind(members, "message"))
    case "window":
      return windowShape(selector, ofKind(members, "message"))
    case "meeting":
      return meetingShape(ofKind(members, "transcript_segment"))
    case "doc":
      return documentShape(ofKind(members, "document")[0])
    case "object":
      return objectShape(ofKind(members, "issue", "pull_request", "comment")[0], parent)
  }
}

function threadShape(rootId: string, messages: MemberOf<"message">[]): Shape | undefined {
  const members = messages.toSorted(byCreation)
  // A reply can arrive before the message it answers, or without it: then the oldest reply stands in for the root.
  const root = members.find((message) => message.objectId === rootId) ?? members[0]
  if (root === undefined) return undefined
  const title = `#${channelName(members, root.payload.containerId)}: ${excerpt(root.payload.text)}`
  return { kind: "thread", title, titleObjectId: root.objectId, members }
}

function windowShape(selector: { containerId: string; from: string }, messages: MemberOf<"message">[]): Shape | undefined {
  if (messages.length === 0) return undefined
  const members = messages.toSorted(byCreation)
  return { kind: "window", title: `#${channelName(members, selector.containerId)}, ${minute(selector.from)}`, titleObjectId: null, members }
}

function meetingShape(lines: MemberOf<"transcript_segment">[]): Shape | undefined {
  const members = lines.toSorted((a, b) => a.payload.seq - b.payload.seq || compare(a.objectId, b.objectId))
  const [first] = members
  if (first === undefined) return undefined
  const meetingTitle = members.find((line) => line.payload.meetingTitle !== null)?.payload.meetingTitle ?? "Meeting"
  return { kind: "meeting", title: `${meetingTitle}, ${first.payload.createdAt.slice(0, 10)}`, titleObjectId: null, members }
}

function documentShape(document: MemberOf<"document"> | undefined): Shape | undefined {
  return document === undefined ? undefined : { kind: "document", title: document.payload.title, titleObjectId: null, members: [document] }
}

function objectShape(
  member: MemberOf<"issue" | "pull_request" | "comment"> | undefined,
  parent: ParentName | undefined
): Shape | undefined {
  if (member === undefined) return undefined
  if (member.kind !== "comment")
    return { kind: member.kind, title: `${member.payload.key} ${member.payload.title}`.trim(), titleObjectId: null, members: [member] }
  const label = parentLabel(parent)
  if (label === null) return { kind: "comment", title: BARE_COMMENT_TITLE, titleObjectId: null, members: [member] }
  return { kind: "comment", title: `Comment on ${label}`, titleObjectId: member.payload.parentId, members: [member] }
}

function partText(member: Member): string {
  switch (member.kind) {
    case "message":
    case "comment":
      return `${member.payload.authorName ?? "Someone"} (${minute(member.payload.createdAt)}): ${member.payload.text}`
    case "issue":
    case "pull_request":
      return issueText(member.payload)
    case "document":
      return documentText(member.payload)
    case "transcript_segment":
      // The channel is the speaker: the microphone is the user, system audio is everyone else.
      return `${member.payload.channel === "microphone" ? "You" : "Them"} (${elapsed(member.payload.startMs)}): ${member.payload.text}`
  }
}

/** A document as text: what it says, and one line of its fields when it has any. */
function documentText(document: PayloadOf<"document">): string {
  return [document.text, fieldsLine(document.fields ?? {})].filter((line) => line !== "").join("\n")
}

/** An issue as text: its title, its description, one line of its fields, and what the source recorded of its history. */
function issueText(issue: PayloadOf<"issue" | "pull_request">): string {
  const fields = fieldsLine(issue.fields)
  const changes = issue.changes
    .toSorted((a, b) => compare(a.at, b.at))
    .map((change) => `${change.at.slice(0, 10)}: ${readable(change.field).toLowerCase()} ${change.from ?? "none"} → ${change.to ?? "none"}`)
  const history = changes.length === 0 ? [] : ["History:", ...changes]
  return [issue.title, issue.text, fields, ...history].filter((line) => line !== "").join("\n")
}

/** Fields as one line, each by its readable name: "Status: Todo · Due date: 2026-11-14". */
function fieldsLine(fields: PayloadOf<"issue">["fields"]): string {
  return Object.entries(fields)
    .map(([name, value]) => `${readable(name)}: ${shown(value)}`)
    .join(" · ")
}

function ofKind<K extends CutKind>(members: readonly Member[], ...kinds: K[]): MemberOf<K>[] {
  return members.filter((member): member is MemberOf<K> => kinds.some((kind) => kind === member.kind))
}

// The newest name wins: a channel can be renamed, and each message carries the name it was read under.
function channelName(messages: MemberOf<"message">[], containerId: string): string {
  return messages.findLast((message) => message.payload.containerName !== null)?.payload.containerName ?? containerId
}

// VISIBILITIES runs from the most open to the most private.
function mostPrivate(members: readonly Member[]): Visibility {
  return members.reduce<Visibility>(
    (most, member) => (VISIBILITIES.indexOf(member.visibility) > VISIBILITIES.indexOf(most) ? member.visibility : most),
    "public"
  )
}

function placed<T>(value: T | null, object: UnitObject, what: string): T {
  if (value === null) throw new KurokoError(`a live ${object.kind} has no ${what}, so it cannot be placed in a unit`)
  return value
}

// Works on the text of the time, so a time that is no real instant still gets a key instead of failing its whole batch.
function windowStart(createdAt: string): string {
  const minutes = Number(createdAt.slice(14, 16))
  return `${createdAt.slice(0, 14)}${String(minutes - (minutes % WINDOW_MINUTES)).padStart(2, "0")}:00.000Z`
}

function byCreation(a: MemberOf<"message">, b: MemberOf<"message">): number {
  return compare(a.payload.createdAt, b.payload.createdAt) || compare(a.objectId, b.objectId)
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** "status" as "Status", "dueDate" and "due_date" as "Due date". */
function readable(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

function shown(value: string | number | boolean | null): string {
  if (value === null) return "none"
  if (typeof value === "boolean") return value ? "yes" : "no"
  return String(value)
}

/** "2026-10-10T09:15:00.000Z" as "2026-10-10 09:15". */
function minute(time: string): string {
  return `${time.slice(0, 10)} ${time.slice(11, 16)}`
}

/** Milliseconds into a meeting as minutes and seconds, such as "12:05". */
function elapsed(ms: number): string {
  return `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`
}

function excerpt(text: string): string {
  const cut = text.replace(/\s+/g, " ").trim().slice(0, TITLE_EXCERPT_CHARS).trimEnd()
  // A cut through a character that takes two code units would leave half of it.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}
