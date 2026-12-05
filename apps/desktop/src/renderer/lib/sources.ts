import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { counted } from "./diagnostics"
import { dayInWords, timeOfDay } from "./meetings"

/** A connected source as the core lists it. */
export type Source = MethodResult<"sources.list">["accounts"][number]

// A line for each state the protocol has, which the compiler asks for: a window takes no list from the protocol's code.
const STATE_WORDS: Record<Source["status"], string> = {
  connected: t("Connected"),
  paused: t("Paused"),
  error: t("Failing")
}

/** A source's state, in a word. */
export function sourceStateInWords(status: Source["status"]): string {
  return STATE_WORDS[status]
}

const inEvents = (count: number): string => (count === 1 ? t("1 event") : t("{count} events", { count: counted(count) }))
const inChunks = (count: number): string => (count === 1 ? t("1 chunk") : t("{count} chunks", { count: counted(count) }))

/** What a source holds, in words: the events read from it, and the chunks of text cut from them. */
export function holdingsInWords({ events, chunks }: Pick<Source, "events" | "chunks">): string {
  return t("{events} · {chunks}", { events: inEvents(events), chunks: inChunks(chunks) })
}

/** How many items of a source could not be read, in words; null when every item was. */
export function failuresInWords(failures: number): string | null {
  if (failures === 0) return null
  return failures === 1 ? t("1 item could not be read") : t("{count} items could not be read", { count: counted(failures) })
}

/** When a run last read a stream through to its end, by this Mac's clock, or that none has yet. */
export function lastReadInWords(lastOkAt: string | null, now: Date): string {
  if (lastOkAt === null) return t("Not read through yet")
  return t("{day}, {time}", { day: dayInWords(new Date(lastOkAt), now), time: timeOfDay(lastOkAt) })
}

/** That a stream's last run failed, with the code the core gives for why; null when it did not fail. */
export function runFailureInWords(lastError: string | null): string | null {
  return lastError === null ? null : t("The last run failed ({code})", { code: lastError })
}
