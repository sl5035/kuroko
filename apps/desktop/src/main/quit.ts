import type { App } from "electron"
import type { RecordingSession } from "./services/session"

/** Quitting mid-meeting saves the session as Stop does; the app exits once that is done, saved or not. */
export function saveSessionOnQuit(app: Pick<App, "on" | "quit">, session: Pick<RecordingSession, "finish" | "hasUnsavedSession">): void {
  let state: "waiting" | "saving" | "saved" = "waiting"
  app.on("will-quit", (event) => {
    if (state === "saved" || (state === "waiting" && !session.hasUnsavedSession())) return
    event.preventDefault()
    if (state === "saving") return
    state = "saving"
    void session
      .finish()
      .catch((err) => console.error("[session] could not save the session on quit:", (err as Error).message))
      .finally(() => {
        state = "saved"
        // Electron ignores quit() until it has finished this will-quit, and a quick save could end before that.
        setImmediate(() => app.quit())
      })
  })
}
