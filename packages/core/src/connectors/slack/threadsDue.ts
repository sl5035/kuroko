import type { Remembered, Walk } from "./cursor"
import { timeTs } from "./mapping"
import type { SlackMessage } from "./schemas"

// A reply's edit moves nothing history shows of its thread: a look-back reads again each thread with a reply this recent.
const ACTIVE_MS = 259_200_000

/**
 * Whether a walk reads the thread of a first message of its page of history: a backfill reads every thread with a reply; a
 * later walk, each whose count or last reply moved since memory took them, or whose last read was not whole; and a look-back
 * also each whose last reply lies 72 hours or less before its window's end. A message memory does not hold has no reply.
 */
export function threadDue(message: SlackMessage, memory: Remembered | null, kind: Walk["kind"], windowEnd: string): boolean {
  // A reply also sent to the channel shows in history with its thread's ts, and its thread is its first message's.
  if (message.thread_ts !== undefined && message.thread_ts !== message.ts) return false
  if (kind === "backfill") return (message.reply_count ?? 0) > 0
  const moved =
    memory?.reread === true ||
    (message.reply_count ?? 0) !== (memory?.replies ?? 0) ||
    (message.latest_reply ?? null) !== (memory?.latestReply ?? null)
  if (moved) return true
  const active = timeTs(new Date(Date.parse(windowEnd) - ACTIVE_MS).toISOString())
  return kind === "lookBack" && message.latest_reply !== undefined && message.latest_reply >= active
}
