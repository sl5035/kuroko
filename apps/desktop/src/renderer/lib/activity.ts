import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { counted } from "./diagnostics"
import { dayInWords, timeOfDay } from "./meetings"
import { sourceKind } from "./sources"

/** One entry of what was read from the memory, as the core lists it: an answer's reads, or reads that served none. */
type Read = MethodResult<"audit.reads">["reads"][number]
type Excerpt = Read["excerpts"][number]

/** An excerpt that is still there, as its source and its title now. */
interface KeptExcerpt {
  source: string
  title: string
}

/** One entry of what was read from the memory, in words: a row of Activity, which opens to the excerpts it read. */
export interface ReadRow {
  /** When its first excerpt was read: the day, then the time of day. */
  when: string
  /** The part of Kuroko that read, in words, or by the name it records itself under where this window has no words for it. */
  who: string
  /** What it read for: the question of the answer it served, an answer since deleted, or no answer named. */
  why: string
  /** How many excerpts it read, and from where. */
  count: string
  /** Each excerpt once, in the order first read: its source and its title now, or that it was deleted since. */
  excerpts: string[]
}

// The parts of Kuroko that record what they read, by the name each records itself under: another is shown by that name.
const READER_WORDS: Readonly<Record<string, string>> = {
  answer: t("An answer"),
  "dev.checkLine": t("A line checked from the command line")
}

// The source the core names a meeting's lines by: Sources does not list it, and the meetings have a section of their own.
const MEETINGS_SOURCE = "meeting"

function isKept(excerpt: Excerpt): excerpt is KeptExcerpt {
  return excerpt.source !== null && excerpt.title !== null
}

/** A source as the Sources section names it, the meetings by their section's name, and any other as the core names it. */
function sourceInWords(source: string): string {
  if (source === MEETINGS_SOURCE) return t("Meetings")
  return sourceKind(source)?.name ?? source
}

function readerInWords(actor: string): string {
  return Object.hasOwn(READER_WORDS, actor) ? READER_WORDS[actor] : actor
}

function purposeInWords({ purposeRef, question }: Pick<Read, "purposeRef" | "question">): string {
  if (question !== null) return t("“{question}”", { question })
  return purposeRef === null ? t("No answer named") : t("An answer since deleted")
}

/**
 * How many excerpts an entry read and from where: by source in the order first read, then those deleted since, then
 * the reads of an excerpt read before, so that the parts add up to the reads.
 */
function countInWords({ reads, excerpts }: Pick<Read, "reads" | "excerpts">): string {
  const bySource = new Map<string, number>()
  for (const { source } of excerpts.filter(isKept)) bySource.set(source, (bySource.get(source) ?? 0) + 1)
  const gone = excerpts.filter((excerpt) => !isKept(excerpt)).length
  const again = reads - excerpts.length
  const parts = [
    ...[...bySource].map(([source, count]) => t("{count} from {source}", { count: counted(count), source: sourceInWords(source) })),
    ...(gone > 0 ? [t("{count} since deleted", { count: counted(gone) })] : []),
    ...(again > 0 ? [t("{count} read again", { count: counted(again) })] : [])
  ].join(", ")
  return reads === 1 ? t("1 excerpt: {parts}", { parts }) : t("{count} excerpts: {parts}", { count: counted(reads), parts })
}

function excerptInWords(excerpt: Excerpt): string {
  return isKept(excerpt) ? t("{source}: {title}", { source: sourceInWords(excerpt.source), title: excerpt.title }) : t("Deleted since")
}

/** A row for each entry, in the order the core lists them, newest first: each time by this Mac's clock, as seen from `now`. */
export function readRows(reads: MethodResult<"audit.reads">["reads"], now: Date): ReadRow[] {
  return reads.map((read) => ({
    when: t("{day}, {time}", { day: dayInWords(new Date(read.at), now), time: timeOfDay(read.at) }),
    who: readerInWords(read.actor),
    why: purposeInWords(read),
    count: countInWords(read),
    excerpts: read.excerpts.map(excerptInWords)
  }))
}
