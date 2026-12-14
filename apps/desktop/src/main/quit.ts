import type { App } from "electron"
import type { CoreRelay } from "./bridge/core"
import type { MeetingController } from "./meeting/controller"
import type { Logger } from "./services/logger"
import type { Supervisor } from "./supervisor/supervisor"
import type { WindowManager } from "./windows/WindowManager"

export interface QuitDeps {
  /** The settings window, whose page sends what was typed in it and is not saved as the window closes. */
  windows: Pick<WindowManager, "closeSettings">
  /** The bridge to the core, for the calls of windows that the core has still to answer. */
  relay: Pick<CoreRelay, "settled">
  meeting: Pick<MeetingController, "finish">
  /** The setup guide's sound check, whose capture runs in a window of its own. */
  soundCheck: { stop(): void }
  capture: { stop(): void }
  core: Pick<Supervisor, "stop">
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "error">
}

/** How long a quit waits for the meeting to be finished. The core itself gives the last words two and a half seconds. */
const FINISH_WAIT_MS = 5_000

/** How long a quit waits for the settings window to close, and for the core to answer what its page sent as it went. */
const LAST_SAVE_WAIT_MS = 2_000

/**
 * Quitting finishes a meeting first, as Stop does, closes the settings window, whose page saves as it goes, stops a sound check
 * and the capture, then the core, and exits once that has gone. All before Electron closes a window: a capture's would be taken
 * for one that died.
 */
export function finishBeforeQuit(app: Pick<App, "on" | "quit">, deps: QuitDeps): void {
  let state: "waiting" | "finishing" | "finished" = "waiting"
  app.on("before-quit", (event) => {
    if (state === "finished") return
    event.preventDefault()
    if (state === "finishing") return
    state = "finishing"
    void shutDown(deps)
      .catch((err: unknown) => deps.logger.error("app", "quit went wrong", { error: err instanceof Error ? err.name : typeof err }))
      .finally(() => {
        state = "finished"
        // Electron ignores quit() until it has finished this before-quit, and a quick stop could end before that.
        setImmediate(() => app.quit())
      })
  })
}

async function shutDown({ windows, relay, meeting, soundCheck, capture, core, setTimer }: QuitDeps): Promise<void> {
  try {
    await settledWithin(meeting.finish(), FINISH_WAIT_MS, setTimer)
    // Only a core that still runs can take what the settings page sends as it goes.
    await settledWithin(
      windows.closeSettings().then(() => relay.settled()),
      LAST_SAVE_WAIT_MS,
      setTimer
    )
    soundCheck.stop()
    capture.stop()
  } finally {
    // Whatever went wrong before it, the core is asked to stop: left alone it would not close what it holds.
    await core.stop()
  }
}

/** Resolves once `work` has settled, either way, or `ms` milliseconds have passed. */
function settledWithin(work: Promise<unknown>, ms: number, setTimer: QuitDeps["setTimer"]): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      cancel()
      resolve()
    }
    const cancel = setTimer(resolve, ms)
    work.then(done, done)
  })
}
