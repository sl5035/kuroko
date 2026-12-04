import type { App } from "electron"
import type { RecordingSession } from "./services/session"
import type { Supervisor } from "./supervisor/supervisor"

/**
 * Quitting mid-meeting saves the session as Stop does, and then the core is stopped. The app exits once both are
 * done, whether or not the session was saved.
 */
export function finishBeforeQuit(
  app: Pick<App, "on" | "quit">,
  session: Pick<RecordingSession, "finish" | "hasUnsavedSession">,
  core: Pick<Supervisor, "stop">
): void {
  let state: "waiting" | "finishing" | "finished" = "waiting"
  app.on("will-quit", (event) => {
    if (state === "finished") return
    event.preventDefault()
    if (state === "finishing") return
    state = "finishing"
    void saveSession(session)
      .then(() => core.stop())
      .finally(() => {
        state = "finished"
        // Electron ignores quit() until it has finished this will-quit, and a quick stop could end before that.
        setImmediate(() => app.quit())
      })
  })
}

async function saveSession(session: Pick<RecordingSession, "finish" | "hasUnsavedSession">): Promise<void> {
  if (!session.hasUnsavedSession()) return
  await session.finish().catch((err) => console.error("[session] could not save the session on quit:", (err as Error).message))
}
