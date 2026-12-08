import type { MicrophonesMessage } from "../../shared/capture"
import type { MicrophoneAccess, MicrophonesReply } from "../../shared/types"
import type { Logger } from "../services/logger"
import type { CapturePort, CaptureRestartReason, CaptureWindow } from "./manager"
import { microphonesMessage } from "./messages"

/** How long a listing may take from the making of its window: its page loads and lists, and opens no device. */
export const LIST_UNANSWERED_MS = 10_000

export interface MicrophoneListerDeps<PagePort> {
  /** Makes the window, which loads the capture page and is never shown. */
  makeWindow(): CaptureWindow<PagePort>
  /** Makes a channel: one end for the shell to keep, the other for the page. */
  makeChannel(): { shell: CapturePort; page: PagePort }
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** What macOS says of the app's use of the microphone, read afresh for each listing. */
  access(): MicrophoneAccess
  logger: Pick<Logger, "info" | "warn">
}

const SCOPE = "capture"

/**
 * Lists the microphones in a capture window made for it and destroyed after: one listing at a time, whose answer every
 * caller meanwhile shares.
 */
export function microphoneLister<PagePort>(deps: MicrophoneListerDeps<PagePort>): () => Promise<MicrophonesReply> {
  let running: Promise<MicrophonesReply> | null = null
  return () => {
    running ??= listOnce(deps).finally(() => {
      running = null
    })
    return running
  }
}

function listOnce<PagePort>(deps: MicrophoneListerDeps<PagePort>): Promise<MicrophonesReply> {
  const macOS = deps.access()
  const window = deps.makeWindow()
  const { shell: port, page } = deps.makeChannel()
  return new Promise((resolve) => {
    let ended = false
    // Whichever comes first, a list or a reason there is none, ends the listing, and nothing after it does again.
    const end = (outcome: MicrophonesMessage | CaptureRestartReason): void => {
      if (ended) return
      ended = true
      cancelLimit()
      port.close()
      window.destroy()
      if (typeof outcome === "string") {
        deps.logger.warn(SCOPE, "microphones not listed", { reason: outcome })
        resolve({ ok: false, access: macOS })
      } else {
        deps.logger.info(SCOPE, "microphones listed", { count: outcome.microphones.length })
        resolve({ ok: true, access: macOS, ...outcome })
      }
    }
    const cancelLimit = deps.setTimer(() => end("not_answering"), LIST_UNANSWERED_MS)
    port.onMessage((data) => {
      const listed = microphonesMessage(data)
      if (listed !== null) end(listed)
    })
    window.onGone(end)
    window.deliver(page)
    // Whatever macOS says, nothing lets the page open a device. The command waits in the channel until the page has its end.
    port.postMessage({ type: "list" })
  })
}
