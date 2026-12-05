import type { App } from "electron"
import type { MeetingController } from "./meeting/controller"
import type { Logger } from "./services/logger"
import type { Supervisor } from "./supervisor/supervisor"

export interface QuitDeps {
  meeting: Pick<MeetingController, "finish">
  capture: { stop(): void }
  core: Pick<Supervisor, "stop">
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "error">
}

/** How long a quit waits for the meeting to be finished. The core itself gives the last words two and a half seconds. */
const FINISH_WAIT_MS = 5_000

/**
 * Quitting finishes a meeting first, as Stop does, then stops the capture, then the core, and exits once the core has
 * gone. All of it is done before Electron closes a window: the capture's going would be taken for a window that died.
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

async function shutDown({ meeting, capture, core, setTimer }: QuitDeps): Promise<void> {
  try {
    await settledWithin(meeting.finish(), FINISH_WAIT_MS, setTimer)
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
