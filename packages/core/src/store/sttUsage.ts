import { KurokoError } from "../platform/errors"
import type { Db } from "./database"
import type { MeetingChannel } from "./meetings"

/**
 * One speech-to-text stream as it is kept for its cost: how long it was open and how much audio it was sent, and nothing
 * of what was said.
 */
export interface SttUsage {
  id: string
  /** The meeting the stream was opened for; null once that meeting has been erased. */
  meetingId: string | null
  channel: MeetingChannel
  provider: string
  model: string
  /** When the stream was asked for. */
  openedAt: string
  /** How long the stream has been open, in whole milliseconds. */
  openMs: number
  /** How much audio the stream has been sent, in whole milliseconds. */
  audioMs: number
  /** Whether the stream was given key terms, which a provider can bill for. */
  keyterms: boolean
  /** In US dollars; null when no price is known for the stream. */
  costUsd: number | null
  /** False while the stream is open: its row is then brought up to date as it goes. */
  closed: boolean
}

/** What a stream's row says anew each time it is brought up to date. */
export type SttUsageCount = Pick<SttUsage, "openMs" | "audioMs" | "keyterms" | "costUsd" | "closed">

/** What the streams opened at one provider on one day came to. */
export interface SttUsageRow {
  /** The day in UTC, as YYYY-MM-DD. */
  day: string
  provider: string
  streams: number
  openMs: number
  audioMs: number
  /** The cost of the streams whose price is known, in US dollars; null when none of them has one. */
  costUsd: number | null
}

export function insertSttUsage(db: Db, usage: SttUsage): void {
  db.run(
    `INSERT INTO stt_usage (id, meeting_id, channel, provider, model, opened_at, open_ms, audio_ms, keyterms, cost_usd, closed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    usage.id,
    usage.meetingId,
    usage.channel,
    usage.provider,
    usage.model,
    usage.openedAt,
    usage.openMs,
    usage.audioMs,
    usage.keyterms ? 1 : 0,
    usage.costUsd,
    usage.closed ? 1 : 0
  )
}

/** Brings a stream's row up to date. The meeting it names is left as it is: erased meanwhile, it stays unnamed. */
export function updateSttUsage(db: Db, id: string, count: SttUsageCount): void {
  db.run(
    "UPDATE stt_usage SET open_ms = ?, audio_ms = ?, keyterms = ?, cost_usd = ?, closed = ? WHERE id = ?",
    count.openMs,
    count.audioMs,
    count.keyterms ? 1 : 0,
    count.costUsd,
    count.closed ? 1 : 0,
    id
  )
}

/** Marks every row still open as closed, as it stands, and returns how many there were. For a start: no stream outlives its process. */
export function closeSttUsageLeftOpen(db: Db): number {
  return db.run("UPDATE stt_usage SET closed = 1 WHERE closed = 0").changes
}

/** Totals the streams opened at `since` or later by day and by provider, open or closed; the earliest day comes first. */
export function sttUsageSummary(db: Db, { since }: { since: string }): SttUsageRow[] {
  return db.all<SttUsageRow>(
    `SELECT substr(opened_at, 1, 10) AS day, provider, count(*) AS streams, sum(open_ms) AS openMs, sum(audio_ms) AS audioMs,
       sum(cost_usd) AS costUsd
     FROM stt_usage WHERE opened_at >= ? GROUP BY day, provider ORDER BY day, provider`,
    since
  )
}

/** What the streams opened after `since`, and not at it, came to in US dollars, of those whose cost is known; 0 when none. */
export function sttSpendSince(db: Db, since: string): number {
  const spend = db.get<{ costUsd: number }>("SELECT coalesce(sum(cost_usd), 0) AS costUsd FROM stt_usage WHERE opened_at > ?", since)
  if (spend === undefined) throw new KurokoError("totalling the cost of the streams returned no row")
  return spend.costUsd
}
