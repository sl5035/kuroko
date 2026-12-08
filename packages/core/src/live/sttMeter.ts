import { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"
import type { Cancel, Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import type { Db } from "../store/database"
import type { MeetingChannel } from "../store/meetings"
import { insertSttUsage, updateSttUsage, type SttUsageCount } from "../store/sttUsage"
import { STT_PRICES, sttCostOf } from "./stt/prices"
import type { SttProviderName } from "./stt/types"

/** How often the row of a stream that is open is brought up to date: a core that dies loses at most this much of the count. */
export const STT_USAGE_SAVE_MS = 30_000

/** A stream as the meter is told of it when it has been opened. */
export interface MeteredStream {
  meetingId: string
  channel: MeetingChannel
  provider: SttProviderName
  /** Whether the stream was given key terms, which a provider can bill for. */
  keyterms: boolean
  /** How many samples the stream has been sent so far. */
  sentSamples(): number
}

/** The count the meter keeps of one stream. */
export interface SttTally {
  /**
   * The stream was given key terms after it was opened: its row says so from the next write on, for good, and is priced with
   * them for its whole length.
   */
  keytermsSent(): void
  /** Writes what the stream came to, and ends the count: for a stream that has closed or was cut off. Calling it again does nothing. */
  close(): void
}

export interface SttMeter {
  /**
   * Begins the row of a stream that was just opened. It never fails the stream it measures: a row that cannot be written is
   * logged instead.
   */
  open(stream: MeteredStream): SttTally
}

const SCOPE = "live"
const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000

/** The meter of a core's meeting session: every stream becomes one row that holds no content, with the cost the price table gives it. */
export function createSttMeter(deps: { db: Db; clock: Clock; random: Random; logger: Logger }): SttMeter {
  const { db, clock, random, logger } = deps
  return {
    open(stream) {
      const { meetingId, channel, provider } = stream
      let { keyterms } = stream
      const id = newId(clock, random)
      const openedAt = new Date(clock.now()).toISOString()
      const since = clock.monotonic()
      // Cancels the next write of the row; null once the count has ended.
      let cancel: Cancel | null = null

      const count = (closed: boolean): SttUsageCount => {
        // Both are rounded: the clock reads parts of a millisecond, and the table refuses a number that is not whole.
        const openMs = Math.round(clock.monotonic() - since)
        const audioMs = Math.round(stream.sentSamples() / SAMPLES_PER_MS)
        return { openMs, audioMs, keyterms, costUsd: sttCostOf(provider, { openedAt, openMs, audioMs, keyterms }), closed }
      }
      const contained = (write: () => void): void => {
        try {
          write()
        } catch (err) {
          // The isolation boundary: a stream goes on as it was, whether or not the row that counts it could be written.
          logger.error(SCOPE, "stt_usage_failed", { provider, channel, ...errorFields(err) })
        }
      }
      const save = (closed: boolean): void => contained(() => updateSttUsage(db, id, count(closed)))
      const scheduleSave = (): void => {
        cancel = clock.setTimeout(() => {
          save(false)
          scheduleSave()
        }, STT_USAGE_SAVE_MS)
      }

      contained(() =>
        insertSttUsage(db, { id, meetingId, channel, provider, model: STT_PRICES[provider].model, openedAt, ...count(false) })
      )
      scheduleSave()
      return {
        keytermsSent() {
          keyterms = true
        },
        close() {
          if (cancel === null) return
          cancel()
          cancel = null
          save(true)
        }
      }
    }
  }
}
