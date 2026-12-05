import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import type { CoreStatus } from "@shared/types"

/**
 * What a section says of what it asked the core for and does not have, or no longer has for sure: that it is being
 * read, that the core is not running, or what went wrong with the call.
 */
export interface Unread {
  kind: "loading" | "away" | "failed"
  words: string
}

/** What went wrong with a call to the core, in words for the user: by the error's code, never by a developer's message. */
export function failureInWords(error: CoreFailure): string {
  switch (error.code) {
    case "unavailable":
      return t("Kuroko's core is not running right now. Try again in a moment.")
    case "invalid_params":
      return t("Kuroko can't use that value. Check what you entered, then try again.")
    default:
      return t("Kuroko couldn't do that ({code}). Try again in a moment.", { code: error.code })
  }
}

/** That the core is not running, and what brings it back; null while it runs, and until the shell has said how it is doing. */
function coreAwayInWords(status: CoreStatus | null): string | null {
  switch (status?.state) {
    case undefined:
    case "ready":
      return null
    case "starting":
      return t("Kuroko's core is starting. What it holds shows here once it runs.")
    case "restarting":
      return t("Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs.")
    case "failed":
    case "stopped":
      return t("Kuroko's core is not running, and Kuroko no longer starts it. Quit Kuroko and start it again. Diagnostics says more.")
  }
}

/**
 * What there is to say of a call a section made, or null when its answer is there and the core runs. A core that is
 * not running comes first: whatever the call then says only follows from that, and the call is made again by itself.
 */
export function unreadOf(status: CoreStatus | null, answer: { data: unknown; error: CoreFailure | null }): Unread | null {
  const away = coreAwayInWords(status)
  if (away !== null) return { kind: "away", words: away }
  if (answer.error !== null) return { kind: "failed", words: failureInWords(answer.error) }
  return answer.data === null ? { kind: "loading", words: t("Loading…") } : null
}
