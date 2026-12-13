import type { Clock } from "@kuroko/core/clock"
import type { Client, MethodParams } from "@kuroko/protocol"

/** How many hits of a question's search every version is shown. */
export const TOP_HITS = 8
/** How many tracker items a question's histories are read of, at most. */
export const MOST_TRACKER_ITEMS = 5
/** Which tracker items have their history read, as the file beside the answers says it: answers made under two rules are not mixed. */
export const ITEMS_IN_PLAY = "among the hits, or mentioned by key in the question or a hit"
/** How often a question is searched for until search by meaning has taken part: its vector can come too late for one search. */
export const MOST_SEARCHES = 5

/** One hit of the search, opened. */
export interface Excerpt {
  /** The chunk it was opened from: what tells two hits apart, and what the core's pack names a hit by. */
  chunkId: string
  source: string
  title: string
  /** When its text was written or last changed, as the core dates it. */
  ts: string
  text: string
  /** The objects the text was cut from: one for an issue or a document, several for a stretch of a channel or a meeting. */
  objectIds: string[]
}

/** A value a field held, from the day it began to the day it ended; `until` is null for the value that holds today. */
export interface TrackerValue {
  text: string
  from: string
  until: string | null
}

export interface TrackerField {
  name: string
  /** Oldest first. */
  values: TrackerValue[]
}

/** An issue or a pull request with what the fact timeline holds of its fields. */
export interface TrackerItem {
  source: string
  objectId: string
  key: string
  type: string
  fields: TrackerField[]
}

/** The hits of one search, opened, with what the search answered of them. */
export interface Searched {
  excerpts: Excerpt[]
  /** Each hit's chunk and the legs that found it, and how each leg ended: what the core's pack is handed. */
  found: Pick<MethodParams<"dev.packEvidence">, "hits" | "legs">
  retrievalMs: number
  /** How often the question was searched for until every leg had taken part; the time is the last search's. */
  searches: number
}

/** What every version of a question draws on: one search, and the histories of the tracker items among its hits. */
export interface Evidence extends Searched {
  items: TrackerItem[]
  /** How long the histories took to read; a version that is shown them has it counted into its time. */
  factsMs: number
}

const DAY_LENGTH = "YYYY-MM-DD".length
const EVERY_LEG = ["exact", "keyword", "vector"] as const
// An issue's key or a pull request's number as people write one in a text: ENG-101, #214.
const WRITTEN_KEY = /(?<![\w#/-])(?:[A-Z][A-Z0-9]*-\d+|#\d+)(?![\w-])/g
// What a field shows while it holds no value, as an issue that nobody owns.
const NO_VALUE = "(none)"

/**
 * Searches for a question once and reads the histories of the tracker items in play: those among the hits, and those that the
 * question or the text of a hit mentions by key. Search puts what a question names by key first, so that one is among the hits.
 */
export async function gatherEvidence(client: Client, clock: Clock, question: string, withTracker: boolean): Promise<Evidence> {
  const found = await searchExcerpts(client, clock, { query: question, limit: TOP_HITS })
  const began = clock.monotonic()
  const items = withTracker ? await trackerItems(client, question, found.excerpts) : []
  return { ...found, items, factsMs: withTracker ? clock.monotonic() - began : 0 }
}

/**
 * The top hits of one search by every leg, fused by reciprocal rank, `limit` of them at most and, with `since`, of text dated then or
 * later, each opened; the time is that search's and their opening's.
 */
export async function searchExcerpts(
  client: Client,
  clock: Clock,
  search: { query: string; limit: number; since?: string }
): Promise<Searched> {
  for (let searches = 1; ; searches += 1) {
    const began = clock.monotonic()
    // Named, the legs are fused as the versions that search this way were measured with, not ranked as the product's answers are.
    const { hits, legs: ended } = await client.call("search.query", { ...search, legs: [...EVERY_LEG] })
    const legs = Object.entries(ended)
    if (legs.every(([, status]) => status === "ok")) {
      const excerpts: Excerpt[] = []
      for (const { chunkId } of hits) excerpts.push(await openExcerpt(client, chunkId))
      const found = { hits: hits.map(({ chunkId, legs: by }) => ({ chunkId, legs: by })), legs: ended }
      return { excerpts, found, retrievalMs: clock.monotonic() - began, searches }
    }
    // Answers that rest on keys and words alone would be compared as if they rested on the whole search.
    if (searches === MOST_SEARCHES) {
      const ended = legs.map(([leg, status]) => `${leg} ${status}`).join(", ")
      throw new Error(`a question was searched ${MOST_SEARCHES} times and never by every leg; the last search ended: ${ended}`)
    }
  }
}

/** A chunk opened as an excerpt. */
export async function openExcerpt(client: Client, chunkId: string): Promise<Excerpt> {
  const { source, title, ts, text, spans } = await client.call("search.open", { chunkId })
  return { chunkId, source, title, ts, text, objectIds: [...new Set(spans.map((span) => span.objectId))] }
}

/** A tracker item as its evidence names it, before its history is read. */
type Named = Pick<TrackerItem, "source" | "objectId" | "key">

/**
 * The tracker items a question's evidence names: the issues and pull requests among the hits' objects, in the order of the hits,
 * and the keys of others that the question, then each hit's title and text, names as people write one, each once.
 */
export function namedIn(question: string, excerpts: readonly Excerpt[]): { objects: Named[]; mentioned: string[] } {
  const objects = new Map<string, Named>()
  for (const { source, objectIds } of excerpts) {
    for (const objectId of objectIds) {
      const key = trackerKey(objectId)
      if (key !== undefined) objects.set(JSON.stringify([source, objectId]), { source, objectId, key })
    }
  }
  const own = new Set([...objects.values()].map(({ key }) => key.toLowerCase()))
  const written = [question, ...excerpts.flatMap(({ title, text }) => [title, text])].flatMap((text) => text.match(WRITTEN_KEY) ?? [])
  return { objects: [...objects.values()], mentioned: [...new Set(written)].filter((key) => !own.has(key.toLowerCase())) }
}

/**
 * The tracker items in play, with what the fact timeline holds of each: the hits' own objects first, then the items a key names,
 * until there are five. A key that names no item, or two, takes no place among them.
 */
async function trackerItems(client: Client, question: string, excerpts: readonly Excerpt[]): Promise<TrackerItem[]> {
  const { objects, mentioned } = namedIn(question, excerpts)
  const inPlay = objects.slice(0, MOST_TRACKER_ITEMS)
  for (const key of mentioned) {
    if (inPlay.length === MOST_TRACKER_ITEMS) break
    const item = await itemByKey(client, key)
    if (item !== undefined && !inPlay.some(({ source, objectId }) => source === item.source && objectId === item.objectId))
      inPlay.push(item)
  }
  const items: TrackerItem[] = []
  for (const item of inPlay) {
    const { subject, facts } = await client.call("facts.get", { key: item.key })
    // A key that two items share names neither, and one that names an item of another source names another item.
    if (subject === null || subject.source !== item.source) continue
    const fields = facts.map(({ predicate, history }) => ({
      name: predicate.replaceAll("_", " "),
      // Only an asserted stretch is a value the field had; the timeline lists the newest first.
      values: history
        .filter((fact) => fact.status === "asserted")
        .map((fact) => ({
          text: fact.text === "" ? NO_VALUE : fact.text,
          from: fact.validFrom.slice(0, DAY_LENGTH),
          until: fact.validTo === null ? null : fact.validTo.slice(0, DAY_LENGTH)
        }))
        .toReversed()
    }))
    const held = fields.filter((field) => field.values.length > 0)
    if (held.length > 0) items.push({ ...item, type: subject.type, fields: held })
  }
  return items
}

/** The one issue or pull request a key names, found as search finds what a question names by key; undefined when it names none or two. */
async function itemByKey(client: Client, key: string): Promise<Named | undefined> {
  const { hits } = await client.call("search.query", { query: key, limit: 2, legs: ["exact"] })
  const [hit] = hits
  if (hit === undefined || hits.length > 1) return undefined
  const { source, spans } = await client.call("search.open", { chunkId: hit.chunkId })
  const objectId = spans.map((span) => span.objectId).find((id) => trackerKey(id)?.toLowerCase() === key.toLowerCase())
  return objectId === undefined ? undefined : { source, objectId, key: trackerKey(objectId) ?? key }
}

/** The key the fact timeline knows an issue or a pull request by, read from its object's id; undefined for any other object. */
export function trackerKey(objectId: string): string | undefined {
  return /^issue:(.+)$/.exec(objectId)?.[1] ?? /^pull_request:.*(#\d+)$/.exec(objectId)?.[1]
}
