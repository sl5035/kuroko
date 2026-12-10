import type { SourceName } from "@kuroko/protocol"
import { foldName, resolveName } from "../store/aliases"
import { itemsInRepository, repositoryHoldsLiveItem } from "../store/brief"
import type { CalendarAttendeeRow, CalendarRow, StoredCalendarEvent } from "../store/calendar"
import type { Db } from "../store/database"
import { readEntity, type EntityType } from "../store/entities"
import { liveName, type ObjectRef } from "../store/events"
import { spokenName } from "../store/keyterms"
import { peopleWithAddress, readPrincipal } from "../store/people"

/** The most people a brief names; the rest are counted. */
export const MOST_BRIEF_PEOPLE = 20
/** The most things a brief links to. */
export const MOST_BRIEF_LINKS = 10
/** The most characters, counted as code points, of any one name, key or title a brief gives. */
export const LONGEST_BRIEF_TEXT = 120
/** How many words of an event's title, once folded, are looked up for the names of things. */
export const MOST_TITLE_WORDS = 30
/** The most words of a run of the title looked up as one name. */
export const LONGEST_TITLE_NAME = 4

/** A person invited to a meeting, as the brief names them. */
export interface BriefPerson {
  name: string
  /** Whether this is the user: the calendar says so, or the person is the one the user said is them. */
  self: boolean
}

/** A thing the invitation names, as the brief gives it. */
export interface BriefLink {
  type: "issue" | "pull_request" | "project" | "repository"
  /** An issue's or a pull request's key, a project's title, a repository's name with its owner. */
  label: string
  /** An issue's or a pull request's title in its newest version; null for a project or a repository. */
  title: string | null
}

/** What a meeting is about as code reads it from its calendar event: names and what the invitation names, and never a fact's value. */
export interface MeetingBrief {
  /** The event's title, on one line; "" when it has none. */
  title: string
  people: BriefPerson[]
  /** The people invited whom the brief does not name: no name is known, or past the most it names. */
  others: number
  links: BriefLink[]
  /** Its event's object, then the object each link was read from, in the links' order: an answer sent the brief goes with any of them. */
  objects: ObjectRef[]
}

// Every calendar Kuroko reads is a Google account's.
const CALENDAR_SOURCE = "google" satisfies SourceName
const LINKED_TYPES: readonly EntityType[] = ["issue", "pull_request", "project", "repository"]
const KEYED_TYPES: readonly EntityType[] = ["issue", "pull_request"]
// A tracker's key such as ENG-102, and GitHub's address of an issue or a pull request, bounded as GitHub bounds an owner and a name.
const KEY = /\b[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}\b/g
const GITHUB_ITEM = /\bhttps:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/(?:issues|pull)\/([0-9]{1,9})\b/g

/** The keys and the GitHub issues and pull requests a description names, each once, in the order they first come. */
export function descriptionNames(description: string): { keys: string[]; githubItems: { repository: string; key: string }[] } {
  const keys = new Set(Array.from(description.matchAll(KEY), ([key]) => key))
  // A map keeps an entry's first place when it is set again.
  const githubItems = new Map(
    Array.from(description.matchAll(GITHUB_ITEM), ([, owner = "", name = "", number = ""]) => {
      const item = { repository: `${owner}/${name}`, key: `#${number}` }
      return [`${item.repository}${item.key}`, item] as const
    })
  )
  return { keys: [...keys], githubItems: [...githubItems.values()] }
}

/** Builds a meeting's brief from its calendar event, reading nothing of the fact timeline. */
export function buildBrief(db: Db, event: StoredCalendarEvent): MeetingBrief {
  const { links, objects } = linksOf(db, event)
  // The event's own title and names are sent too: what a model wrote from them goes with the Google account they came from.
  const own = { accountId: event.accountId, source: CALENDAR_SOURCE, objectId: event.eventId }
  return { title: briefText(event.title), ...peopleOf(db, event.attendees), links, objects: [own, ...objects] }
}

function peopleOf(db: Db, attendees: readonly CalendarAttendeeRow[]): Pick<MeetingBrief, "people" | "others"> {
  const people: BriefPerson[] = []
  let others = 0
  for (const attendee of attendees) {
    if (attendee.response === "declined") continue
    const named = people.length < MOST_BRIEF_PEOPLE ? personOf(db, attendee) : undefined
    if (named === undefined) others += 1
    else people.push(named)
  }
  return { people, others }
}

// By the key terms' own rule, never a login alone, since these names reach the speech provider too; else as the invitation names them.
function personOf(db: Db, attendee: CalendarAttendeeRow): BriefPerson | undefined {
  const [principalId, ...more] = peopleWithAddress(db, attendee.email)
  const person = more.length === 0 ? principalId : undefined
  const spoken = person === undefined ? undefined : spokenName(db, person)
  const name = briefText(spoken ?? attendee.name ?? "")
  if (name === "") return undefined
  const self = attendee.self || (person !== undefined && readPrincipal(db, person)?.isSelf === true)
  return { name, self }
}

function linksOf(db: Db, event: CalendarRow): Pick<MeetingBrief, "links" | "objects"> {
  const seen = new Set<string>()
  const links: BriefLink[] = []
  const objects: ObjectRef[] = []
  for (const entityId of namedThings(db, event)) {
    if (links.length === MOST_BRIEF_LINKS) break
    if (seen.has(entityId)) continue
    seen.add(entityId)
    const linked = linkOf(db, entityId)
    if (linked === undefined) continue
    links.push(linked.link)
    objects.push(linked.object)
  }
  return { links, objects }
}

// Looked up one at a time, so that a long description's names are looked up no further than the links a brief holds.
function* namedThings(db: Db, event: CalendarRow): Generator<string> {
  for (const run of titleRuns(event.title)) yield* onlyThing(db, run, LINKED_TYPES)
  const { keys, githubItems } = descriptionNames(event.description)
  for (const key of keys) yield* onlyThing(db, key, KEYED_TYPES)
  for (const { repository, key } of githubItems) {
    const [item, ...more] = itemsInRepository(db, repository, key)
    if (item !== undefined && more.length === 0) yield item
  }
}

// By where a run starts and then by its length: so things come in the order the title first names them.
function titleRuns(title: string): string[] {
  const words = foldName(title)
    .split(" ")
    .filter((word) => word !== "")
    .slice(0, MOST_TITLE_WORDS)
  return words.flatMap((_word, start) => {
    const longest = words.slice(start, start + LONGEST_TITLE_NAME)
    return longest.map((_last, index) => longest.slice(0, index + 1).join(" "))
  })
}

// A name of two things links neither: which one the invitation meant is not known.
function onlyThing(db: Db, name: string, types: readonly EntityType[]): string[] {
  const [match, ...more] = resolveName(db, name)
  return match?.kind === "entity" && more.length === 0 && types.includes(match.type) ? [match.entityId] : []
}

// A repository's object, made from its name, is named by no deletion: an answer it was sent to still goes with its account.
function linkOf(db: Db, entityId: string): { link: BriefLink; object: ObjectRef } | undefined {
  const entity = readEntity(db, entityId)
  if (entity === undefined || !isLinkedType(entity.type)) return undefined
  const { type, accountId, source, objectId } = entity
  if (accountId === null || source === null || objectId === null) return undefined
  const label = briefText(entity.label)
  const object = { accountId, source, objectId }
  // No event is a repository's own: it is live while it holds a live item.
  if (type === "repository") return repositoryHoldsLiveItem(db, entity) ? { link: { type, label, title: null }, object } : undefined
  const named = liveName(db, object)
  if (named === undefined) return undefined
  return { link: { type, label, title: type === "project" || named.title === null ? null : briefText(named.title) }, object }
}

function isLinkedType(type: EntityType): type is BriefLink["type"] {
  return LINKED_TYPES.includes(type)
}

// One line, cut by code points so that no character is split in two.
function briefText(text: string): string {
  return Array.from(text.replace(/\s+/g, " ").trim()).slice(0, LONGEST_BRIEF_TEXT).join("")
}
