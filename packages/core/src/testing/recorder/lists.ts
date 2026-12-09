import type { Connector, ItemRef, SourceEvent } from "../../connectors/contract"
import { sortsAfter } from "../../store/index"
import type { RecordedObject, RecordedVersion } from "../connectorSuite"

/** An event a read yielded, with the stream it was read in. */
export interface Seen {
  stream: string
  event: SourceEvent
}

/** The lists of a recorded source that say what its feed shows, as one whole read of the feed gives them. */
export interface FeedLists {
  /** Every version the read yielded, each once. */
  holds: RecordedVersion[]
  /** Each object the read left live and showed live in more than one version, by its newest. */
  edited: RecordedVersion[]
  /** Each object whose newest version is a deletion. */
  deleted: RecordedObject[]
  /** Each object whose newest version says it went out of sight. */
  missing: RecordedObject[]
}

/** What asking a source by id shows of the objects its feed left live. */
export interface AskedLists {
  /** Those that are still there, each by the version the feed showed last. */
  live: RecordedVersion[]
  deleted: RecordedObject[]
  hidden: RecordedObject[]
}

// Enough of what an object says to know it by: whoever staged the scenario checks a list by it, and no more is said.
const TITLE_CHARACTERS = 60

/** Every event one read of every stream yields, from no cursor to a window that ends at `end`. */
export async function readWhole(connector: Connector, end: string, signal: AbortSignal): Promise<Seen[]> {
  const seen: Seen[] = []
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, null, { end }, signal)) {
      for (const event of batch.events) seen.push({ stream, event })
    }
  }
  return seen
}

/** The newest version of each object among the events, as the log orders versions, the objects in the order they were first seen. */
export function newestOf(seen: readonly Seen[]): Seen[] {
  const newest = new Map<string, Seen>()
  for (const one of seen) {
    const object = objectKey(one.event)
    const held = newest.get(object)
    if (held === undefined || isNewer(one.event, held.event)) newest.set(object, one)
  }
  return [...newest.values()]
}

/** What a feed's events come to as the suite's lists: every version once, and each object by what its newest version does. */
export function feedLists(seen: readonly Seen[]): FeedLists {
  const holds = new Map<string, RecordedVersion>()
  const liveIn = new Map<string, Set<string>>()
  for (const { event } of seen) {
    const version = versionOf(event)
    // A version that came twice, as when a page is read again, is held once.
    holds.set(JSON.stringify(version), version)
    if (event.op === "upsert") liveIn.set(objectKey(event), (liveIn.get(objectKey(event)) ?? new Set()).add(event.sourceVersion))
  }
  const newest = newestOf(seen).map(({ event }) => event)
  return {
    holds: [...holds.values()],
    // An edit is a second version an object is live in: one that was changed and then removed is a removal, and no edit.
    edited: newest.filter((event) => event.op === "upsert" && (liveIn.get(objectKey(event))?.size ?? 0) > 1).map(versionOf),
    deleted: newest.filter(({ op }) => op === "tombstone").map(objectOf),
    missing: newest.filter(({ op }) => op === "absent").map(objectOf)
  }
}

/** The objects a feed left live whose kind is among `listed`, by the stream each was last read in: those a source is asked for by id. */
export function liveByStream(seen: readonly Seen[], listed: readonly string[]): Map<string, Seen[]> {
  const byStream = new Map<string, Seen[]>()
  for (const one of newestOf(seen)) {
    if (one.event.op !== "upsert" || !listed.includes(one.event.kind)) continue
    byStream.set(one.stream, [...(byStream.get(one.stream) ?? []), one])
  }
  return byStream
}

export function refOf({ objectId, kind }: SourceEvent): ItemRef {
  return { objectId, kind }
}

export function versionOf({ source, objectId, sourceVersion }: SourceEvent): RecordedVersion {
  return { source, objectId, sourceVersion }
}

/**
 * What an event says of itself in a few words: a title, a name or a text, cut at 60 characters, and nothing for a removal.
 * It is content, for whoever checks a list against the scenario to read: no log record and no error's message may hold it.
 */
export function titleOf(event: SourceEvent): string {
  if (event.op !== "upsert") return ""
  const { payload } = event
  const words = "title" in payload ? payload.title : "displayName" in payload ? payload.displayName : payload.text
  // Counted and cut by code points, so that a character of two units is one, and is never left as half of itself.
  const characters = [...words]
  return characters.length > TITLE_CHARACTERS ? `${characters.slice(0, TITLE_CHARACTERS - 1).join("")}…` : words
}

function objectOf({ source, objectId }: SourceEvent): RecordedObject {
  return { source, objectId }
}

/** What tells an event's object from every other: the log holds one newest version for a source and an id. */
function objectKey({ source, objectId }: SourceEvent): string {
  return JSON.stringify([source, objectId])
}

/** As the log has it: the later time, and among versions of one time the name the log sorts last. */
function isNewer(event: SourceEvent, than: SourceEvent): boolean {
  if (event.occurredAt !== than.occurredAt) return event.occurredAt > than.occurredAt
  return sortsAfter(event.sourceVersion, than.sourceVersion)
}
