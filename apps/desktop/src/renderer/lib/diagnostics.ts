import type { CaptureChannelCounts, CaptureStage } from "@shared/capture"
import { t } from "@shared/i18n"
import type { CoreStateReason, CoreStatus } from "@shared/types"

/** The core's state as a person reads it. */
export interface StateWords {
  /** The state itself, in a word or two. */
  title: string
  /** Why the core is in that state or what to do about it, when there is something to say. */
  detail: string | null
}

/** Why the core is being started again. A reason that does not belong to a restart claims no cause. */
function restartInWords(reason: CoreStateReason | null): string {
  switch (reason) {
    case "process_exited":
      return t("The core stopped unexpectedly. Kuroko is starting it again.")
    case "start_timed_out":
      return t("The core took too long to start. Kuroko stopped it and is starting it again.")
    case "spawn_failed":
      return t("The core could not be started. Kuroko is trying again.")
    default:
      return t("Kuroko is starting the core again.")
  }
}

/** How the core is doing, in words: with the reason while it is restarting, and with what to do once it has stopped. */
export function coreStateInWords({ state, reason }: CoreStatus): StateWords {
  switch (state) {
    case "starting":
      return { title: t("Starting…"), detail: null }
    case "ready":
      return { title: t("Running"), detail: null }
    case "restarting":
      return { title: t("Restarting"), detail: restartInWords(reason) }
    case "failed":
      return {
        title: t("Stopped"),
        detail: t(
          "The core kept stopping, so Kuroko no longer starts it again. Open the logs to see why, then quit Kuroko and start it again."
        )
      }
    case "stopped":
      return { title: t("Stopped"), detail: t("Kuroko has stopped the core. Quit Kuroko and start it again to bring the core back.") }
  }
}

const inSeconds = (count: number): string => (count === 1 ? t("1 second") : t("{count} seconds", { count }))
const inMinutes = (count: number): string => (count === 1 ? t("1 minute") : t("{count} minutes", { count }))
const inHours = (count: number): string => (count === 1 ? t("1 hour") : t("{count} hours", { count }))
const inDays = (count: number): string => (count === 1 ? t("1 day") : t("{count} days", { count }))

/**
 * How long something has run, in words: seconds under a minute and minutes under an hour, then hours with minutes,
 * then days with hours. A smaller unit that comes to nothing is left out.
 */
export function uptimeInWords(uptimeMs: number): string {
  const seconds = Math.max(0, Math.floor(uptimeMs / 1_000))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return hours % 24 > 0 ? `${inDays(days)} ${inHours(hours % 24)}` : inDays(days)
  if (hours > 0) return minutes % 60 > 0 ? `${inHours(hours)} ${inMinutes(minutes % 60)}` : inHours(hours)
  return minutes > 0 ? inMinutes(minutes) : inSeconds(seconds)
}

/** Where a capture that is under way stands, in a word. */
export function captureStageInWords(stage: Exclude<CaptureStage, "idle">): string {
  switch (stage) {
    case "starting":
      return t("Starting…")
    case "running":
      return t("Running")
    case "restarting":
      return t("Restarting")
  }
}

/** A count as a person reads it, with its thousands set apart. */
export const counted = (count: number): string => count.toLocaleString("en-US")

/** What one channel of the capture has passed on, in words: how many frames, up to which sample, and with how many gaps. */
export function channelCountsInWords({ frames, lastSample, gaps }: CaptureChannelCounts): string {
  if (lastSample === null) return t("No frames yet")
  return t("Frames {frames}, last sample {lastSample}, gaps {gaps}", {
    frames: counted(frames),
    lastSample: counted(lastSample),
    gaps: counted(gaps)
  })
}
