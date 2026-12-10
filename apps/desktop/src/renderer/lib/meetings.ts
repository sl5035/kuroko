import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { uptimeInWords } from "./diagnostics"

/** A meeting as the core lists it. */
export type Meeting = MethodResult<"meetings.list">["meetings"][number]

/** The meetings of one day, newest first. */
export interface MeetingDay {
  /** The day in words: today and yesterday by name, an earlier day by its date. */
  label: string
  meetings: Meeting[]
}

const DAY_MS = 86_400_000

/** The meetings that are over. The one in session is the panel's to show, and is discarded there, not deleted. */
export function pastMeetings(meetings: Meeting[]): Meeting[] {
  return meetings.filter(({ status }) => status === "finished" || status === "interrupted")
}

/** How long a meeting ran, in words; null for one that was cut off, whose end nobody recorded. */
export function lengthInWords({ startedAt, endedAt }: Pick<Meeting, "startedAt" | "endedAt">): string | null {
  return endedAt === null ? null : uptimeInWords(Date.parse(endedAt) - Date.parse(startedAt))
}

/** How many lines a meeting holds, in words. */
export function linesInWords(count: number): string {
  if (count === 0) return t("No lines")
  return count === 1 ? t("1 line") : t("{count} lines", { count })
}

/**
 * What is asked before a meeting is deleted. The core erases it from the database it has open, and the backups made before
 * keep its lines until the core replaces them, so the words say when that is.
 */
export function deletionInWords(): string {
  return t(
    "Delete this meeting? Its lines are erased from Kuroko's database and from search. Kuroko's backups made before now still hold them until it replaces those backups: within the hour while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it."
  )
}

function startOfDay(moment: Date): number {
  return new Date(moment.getFullYear(), moment.getMonth(), moment.getDate()).getTime()
}

/** The day a moment lies on, by this Mac's clock, as seen from `now`. A day of another year is given with its year. */
export function dayInWords(moment: Date, now: Date): string {
  // Rounded: a day on which the clocks change is an hour shorter or longer.
  const daysAgo = Math.round((startOfDay(now) - startOfDay(moment)) / DAY_MS)
  if (daysAgo === 0) return t("Today")
  if (daysAgo === 1) return t("Yesterday")
  const year = moment.getFullYear() === now.getFullYear() ? {} : ({ year: "numeric" } as const)
  return moment.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", ...year })
}

/** The time of day a meeting began at, by this Mac's clock. */
export function timeOfDay(startedAt: string): string {
  return new Date(startedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
}

/** Groups meetings, which come newest first, by the day each began on. */
export function byDay(meetings: Meeting[], now: Date): MeetingDay[] {
  const days: MeetingDay[] = []
  for (const meeting of meetings) {
    const label = dayInWords(new Date(meeting.startedAt), now)
    const last = days.at(-1)
    if (last?.label === label) last.meetings.push(meeting)
    else days.push({ label, meetings: [meeting] })
  }
  return days
}
