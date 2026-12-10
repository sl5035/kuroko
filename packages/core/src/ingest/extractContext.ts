import { isPersonRef } from "../connectors/contract"
import { identityIdOf } from "../ledger/ids"
import { localDay } from "../platform/clock"
import type { UnitRef } from "../store/chunks"
import type { Db } from "../store/database"
import { versionActors, type ObjectRef } from "../store/events"
import { unitMembers, unitParent } from "./derive"
import { buildUnit, type Member, type Unit, type UnitKind } from "./units"

/** The kinds of unit whose text is read for claims: what people write, and what a kept meeting said. An item's own record is read by code. */
export const EXTRACTED_UNIT_KINDS = ["thread", "window", "comment", "document", "meeting"] as const satisfies readonly UnitKind[]
export type ExtractedUnitKind = (typeof EXTRACTED_UNIT_KINDS)[number]

/** The most characters of lines one reading sends; a unit with more is left unread. */
export const MAX_UNIT_CHARS = 16_000
export const MAX_PEOPLE = 30
export const MAX_ITEMS = 12
export const MAX_FACTS = 24

/** One line of a unit as the extraction model reads it. */
export interface ExtractLine {
  /** Its number in the unit, from 1; 0 for a line said before the unit, which is sent and never quoted. */
  n: number
  /** The object it is the text of, and the stored version that holds the text. */
  objectId: string
  eventSeq: number
  /** Where the line's text begins in that version's text: a paragraph of a document is one line of it. */
  offset: number
  text: string
  /** When the version was written or said: what the line states holds from then. */
  at: string
  /** The day of `at` on the Mac's calendar, YYYY-MM-DD: what the line's relative dates count from. */
  day: string
  /** Who the model is told wrote or said it: a person's name, "You" or "Them" in a meeting, or "Someone". */
  by: string
  /** The identity of whoever wrote it; null for a line of a meeting or a document, and for a writer who is no person the log knows. */
  authorIdentityId: string | null
  spoken: boolean
}

/** A person the model is told of, with every name the person goes by in the accounts in use. */
export interface PersonEntry {
  /** "P1", "P2", … */
  id: string
  principalId: string
  name: string
  names: string[]
}

/** An issue or a pull request the model is told of: one that is live, brought up to date before its facts were read. */
export interface ItemEntry {
  /** "S1", "S2", … */
  id: string
  entityId: string
  type: "issue" | "pull_request"
  /** What people name it by: its key. */
  key: string
  title: string | null
  object: ObjectRef
}

/** A value an item's own record holds now. */
export interface FactEntry {
  /** "F1", "F2", … */
  id: string
  /** The `id` of its item. */
  item: string
  predicate: "owner" | "status" | "due_date"
  text: string
  /** The day it holds from, YYYY-MM-DD. */
  since: string
}

/** What a unit gives the extraction model. */
export interface ExtractContext {
  unit: UnitRef
  kind: ExtractedUnitKind
  /** What the unit is called: a thread's channel and opening, a document's title. */
  title: string
  /** The ids of the stored versions of its members, which name the reading with the rules, the instructions and the model. */
  memberEventIds: string[]
  lines: ExtractLine[]
  /** For a stretch of a meeting, the stretch before it: sent, numbered 0, never quoted. */
  before: ExtractLine[]
  people: PersonEntry[]
  items: ItemEntry[]
  facts: FactEntry[]
  /**
   * Every object whose words the call holds, each once: the lines', the lines' before, the one the title was taken from, the items',
   * and the people's, of those told of and of every owner an open fact names.
   */
  sent: ObjectRef[]
}

/** Why a unit is not put to the model. */
export type Unread = "gone" | "not_read" | "direct_message" | "too_long"

/** What reading a unit for the extraction model is handed. */
export interface ContextSeams {
  db: Db
  /** The Mac's time zone, whose calendar dates each line. */
  timeZone: string
  /** Brings an item's facts up to date before they are read: a version or an absence stored a moment ago is read first. */
  bringUpToDate(subjectId: string): void
}

// A paragraph runs from its first character that is no space to the last before a blank line, a line of spaces alone.
const PARAGRAPH = /\S(?:[^\n]|\n(?!\s*\n))*/g
// A meeting's stretches are numbered in the order they were said: "meeting:<id>:<n>" follows "meeting:<id>:<n - 1>".
const MEETING_STRETCH = /^(meeting:.+:)(\d+)$/s

/** What a unit gives the extraction model, or why it gives nothing. */
export function extractContext(seams: ContextSeams, ref: UnitRef): ExtractContext | { unread: Unread; memberEventIds: string[] } {
  const { db, timeZone } = seams
  const members = unitMembers(db, ref)
  const memberEventIds = members.map((member) => member.eventId).toSorted()
  const unit = buildUnit({ key: ref.unitKey, source: ref.source, members, parent: unitParent(db, ref, members) })
  if (unit === undefined) return { unread: "gone", memberEventIds }
  const kind = EXTRACTED_UNIT_KINDS.find((extracted) => extracted === unit.kind)
  if (kind === undefined) return { unread: "not_read", memberEventIds }
  if (unit.visibility === "dm") return { unread: "direct_message", memberEventIds }
  const lines = linesIn(db, ref, timeZone, unit, members).map((line, index) => ({ n: index + 1, ...line }))
  const before = kind === "meeting" ? stretchBefore(db, ref, timeZone).map((line) => ({ n: 0, ...line })) : []
  const said = [...lines, ...before]
  if (said.reduce((chars, line) => chars + line.text.length, 0) > MAX_UNIT_CHARS) return { unread: "too_long", memberEventIds }
  const sentIds = new Set([...said.map((line) => line.objectId), ...(unit.titleObjectId === null ? [] : [unit.titleObjectId])])
  const sent = [...sentIds].map((objectId) => ({ accountId: ref.accountId, source: ref.source, objectId }))
  return { unit: ref, kind, title: unit.title, memberEventIds, lines, before, people: [], items: [], facts: [], sent }
}

/** A document's text as the lines the extraction model numbers: one a paragraph, split at blank lines, trimmed, empty ones left out. */
export function paragraphsOf(text: string): { offset: number; text: string }[] {
  return Array.from(text.matchAll(PARAGRAPH), (paragraph) => ({ offset: paragraph.index, text: paragraph[0].trimEnd() }))
}

/** A unit's lines in the order of its parts, not yet numbered. */
function linesIn(db: Db, ref: UnitRef, timeZone: string, unit: Unit, members: readonly Member[]): Omit<ExtractLine, "n">[] {
  const byObject = new Map(members.map((member) => [member.objectId, member]))
  const ordered = unit.parts.flatMap((part) => byObject.get(part.objectId) ?? [])
  const actors = versionActors(
    db,
    ordered.map((member) => member.eventSeq)
  )
  return ordered.flatMap((member) => linesOf(member, ref, timeZone, actors.get(member.eventSeq) ?? null))
}

/** The live lines of the stretch said before a meeting's stretch; none for the first, and none of a stretch that holds a direct message. */
function stretchBefore(db: Db, ref: UnitRef, timeZone: string): Omit<ExtractLine, "n">[] {
  const [, meeting, n] = MEETING_STRETCH.exec(ref.unitKey) ?? []
  if (meeting === undefined || n === undefined || Number(n) === 0) return []
  const earlier = { ...ref, unitKey: `${meeting}${Number(n) - 1}` }
  const members = unitMembers(db, earlier)
  const unit = buildUnit({ key: earlier.unitKey, source: ref.source, members })
  if (unit === undefined || unit.visibility === "dm") return []
  return linesIn(db, ref, timeZone, unit, members)
}

/** A member's lines as written or said: a message, a comment or a line of a meeting is one, a document one for each paragraph. */
function linesOf(member: Member, { accountId, source }: UnitRef, timeZone: string, actorRef: string | null): Omit<ExtractLine, "n">[] {
  const { objectId, eventSeq, occurredAt: at } = member
  const version = { objectId, eventSeq, at, day: localDay(Date.parse(at), timeZone), spoken: false }
  switch (member.kind) {
    case "message":
    case "comment": {
      const by = member.payload.authorName ?? "Someone"
      const authorIdentityId = actorRef !== null && isPersonRef(source, actorRef) ? identityIdOf(accountId, source, actorRef) : null
      return [{ ...version, offset: 0, text: member.payload.text, by, authorIdentityId }]
    }
    case "document": {
      const by = member.payload.authorName ?? "Someone"
      return paragraphsOf(member.payload.text).map(({ offset, text }) => ({ ...version, offset, text, by, authorIdentityId: null }))
    }
    case "transcript_segment": {
      // The channel is the speaker: the microphone is the user, system audio is everyone else.
      const by = member.payload.channel === "microphone" ? "You" : "Them"
      return [{ ...version, offset: 0, text: member.payload.text, by, authorIdentityId: null, spoken: true }]
    }
    case "issue":
    case "pull_request":
      return []
  }
}
