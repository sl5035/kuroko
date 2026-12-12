import type { Excerpt } from "./evidence"
import { VERSIONS } from "./line"
import { showEvidence, type Shown } from "./prompt"
import type { WorkspaceVersion } from "./workspace"

/** For each document of a workspace, by its source and id, the day each of its lines was first written, by the line's words. */
export type LineDays = ReadonlyMap<string, ReadonlyMap<string, string>>

/** How many hits the wider search takes before the search of what is dated after them. */
export const WIDE_HITS = 24

const DAY_LENGTH = "YYYY-MM-DD".length

/**
 * The day each line of each document first appeared in a stored version, found by comparing the versions' lines with no model:
 * a line is its words with its blanks made one space, and a version holds it when one of its lines is the same.
 */
export function firstWrittenDays(versions: readonly WorkspaceVersion[]): LineDays {
  const documents = new Map<string, Map<string, string>>()
  const saves = versions.flatMap((version) => (version.kind === "document" ? [version] : []))
  for (const { source, objectId, occurredAt, payload } of saves.toSorted((one, other) => compare(one.occurredAt, other.occurredAt))) {
    const key = documentKey(source, objectId)
    const lines = documents.get(key) ?? new Map<string, string>()
    documents.set(key, lines)
    for (const line of payload.text.split("\n").map(wordsOf)) {
      if (line !== "" && !lines.has(line)) lines.set(line, occurredAt.slice(0, DAY_LENGTH))
    }
  }
  return documents
}

/** The day a line of an excerpt was first written in its document; undefined for a line of no document, or one no version held. */
export function firstWrittenDay(days: LineDays, { source, objectIds }: Excerpt, line: string): string | undefined {
  const [objectId] = objectIds
  return objectIds.length === 1 && objectId !== undefined ? days.get(documentKey(source, objectId))?.get(wordsOf(line)) : undefined
}

/** The excerpts with each line of a document's opened with the day it was first written, where a version held it. */
export function withLineDays(excerpts: readonly Excerpt[], days: LineDays): Excerpt[] {
  return excerpts.map((excerpt) => {
    const text = excerpt.text
      .split("\n")
      .map((line) => {
        const day = firstWrittenDay(days, excerpt, line)
        return day === undefined ? line : `[first written ${day}] ${line}`
      })
      .join("\n")
    return { ...excerpt, text }
  })
}

/** What rag-history is shown of the hits, with each line of a document opened with the day it was first written. */
export function showLineDays(excerpts: readonly Excerpt[], days: LineDays): Shown {
  return showEvidence(withLineDays(excerpts, days), [], VERSIONS["rag-history"])
}

/**
 * The hits of the wider search shown as `showLineDays` shows them: the first search's, then those of the search of what is dated
 * from the newest of them on that are not among them already.
 */
export function showWide(first: readonly Excerpt[], later: readonly Excerpt[], days: LineDays): Shown {
  return showLineDays(wideHits(first, later), days)
}

/** The hits of the wider search: the first search's, then those of the later search that are not among them already. */
export function wideHits(first: readonly Excerpt[], later: readonly Excerpt[]): Excerpt[] {
  const taken = new Set(first.map(({ chunkId }) => chunkId))
  return [...first, ...later.filter(({ chunkId }) => !taken.has(chunkId))]
}

/** The date of the newest of the hits, from which the wider search's second search asks; undefined for no hit. */
export function newestDate(excerpts: readonly Excerpt[]): string | undefined {
  return excerpts
    .map(({ ts }) => ts)
    .reduce<string | undefined>((newest, ts) => (newest === undefined || ts > newest ? ts : newest), undefined)
}

function documentKey(source: string, objectId: string): string {
  return JSON.stringify([source, objectId])
}

function wordsOf(line: string): string {
  return line.replace(/\s+/g, " ").trim()
}

function compare(one: string, other: string): number {
  return one < other ? -1 : one > other ? 1 : 0
}
