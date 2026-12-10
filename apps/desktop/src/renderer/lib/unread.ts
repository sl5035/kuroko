import type { MODELS_NOT_LISTED, NO_QUESTION_HEARD } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import type { CoreStatus } from "@shared/types"

/** The keys the protocol exports for what the core refused. A test fails for one it exports that has no words here. */
type MessageKey = typeof NO_QUESTION_HEARD | typeof MODELS_NOT_LISTED

/** What is said under each key: what happened and what to do next, which the key tells and the error's code does not. */
const KEYED_WORDS: Record<MessageKey, () => string> = {
  "answer.noQuestionHeard": () =>
    t("Kuroko heard nothing from the other side in the last two minutes, so there is no question to answer. Type your question instead."),
  "models.notListedForKey": () =>
    t(
      "The provider would not list its models for this key. The key may lack that permission, which says nothing of whether it answers. You can still type a model's name."
    )
}

function hasWords(key: string | undefined): key is MessageKey {
  return key !== undefined && Object.hasOwn(KEYED_WORDS, key)
}

/**
 * What a section says of what it asked the core for and does not have, or no longer has for sure: that it is being
 * read, that the core is not running, or what went wrong with the call.
 */
export interface Unread {
  kind: "loading" | "away" | "failed"
  words: string
}

/**
 * What went wrong with a call to the core, in words for the user: under the key the core gave, where the app has
 * words for it, and by the error's code otherwise. Never a developer's message, and never a key as it is.
 */
export function failureInWords(error: CoreFailure): string {
  if (hasWords(error.messageKey)) return KEYED_WORDS[error.messageKey]()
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
