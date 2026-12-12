import { globalShortcut } from "electron"
import { screenQuestion } from "../shared/answers"
import type { ScreenAskReply } from "../shared/ipc"
import type { ShortcutAction } from "../shared/types"
import type { ScreenReplies } from "./answers/screen"
import type { MeetingController } from "./meeting/controller"
import type { SettingsStore } from "./services/settings"
import type { WindowManager } from "./windows/WindowManager"
import { copyFocusedSelection } from "./copy"
import { isCopyChord } from "./copy-menu"

interface Deps {
  settings: SettingsStore
  windows: WindowManager
  meeting: Pick<MeetingController, "standing" | "start" | "pause" | "resume">
  /** Captures the screen and asks the core a question about it. */
  askAboutScreen(question: string): Promise<ScreenAskReply>
  /** What came of the questions the shell asks by itself, kept for the panel to take. */
  screenReplies: Pick<ScreenReplies, "keep">
}

/**
 * Global shortcuts, read from settings and re-registered whenever they change. A key that another app already
 * owns is recorded on the settings store, so that the panel can say so.
 */
export class ShortcutManager {
  private readonly actions: Record<ShortcutAction, () => void>
  /** Whether every global shortcut is held back, as it is while the settings window records one. */
  private held = false

  constructor(private readonly deps: Deps) {
    const { windows, meeting, askAboutScreen, screenReplies } = deps
    this.actions = {
      showToolbar: () => windows.centerMain(),
      toggleAll: () => windows.toggleAll(),
      // The one shortcut that means "I want to type": it focuses the answer box.
      chat: () => windows.togglePanel("answers", { focusInput: true }),
      // No window asked, so what came of it is kept for the panel: the answer to follow, or why there is none. The
      // panel takes it once its page is there, which it may not be yet when this press is what made its window.
      screenshot: () => {
        windows.showPanel("answers")
        void askAboutScreen(screenQuestion()).then((reply) => screenReplies.keep(reply))
      },
      // A control that is refused answers with why, which a shortcut has nowhere to show: the toolbar's own controls do.
      listen: () => {
        const standing = meeting.standing
        if (standing === "idle") {
          windows.showPanel("transcript")
          void meeting.start({ keep: true })
        } else if (standing === "live") void meeting.pause()
        else if (standing === "paused") void meeting.resume()
      },
      moveLeft: () => windows.moveMain(-1, 0),
      moveRight: () => windows.moveMain(1, 0),
      moveUp: () => windows.moveMain(0, -1),
      moveDown: () => windows.moveMain(0, 1)
    }
  }

  /** Holds every global shortcut back while the settings window or the setup guide records one, so the keys pressed reach that window alone. */
  recording(on: boolean): void {
    if (on === this.held) return
    this.held = on
    globalShortcut.setSuspended(on)
  }

  /** (Re)register everything from the current settings. Returns the actions that failed. */
  register(): ShortcutAction[] {
    // Electron refuses every registration while handling is suspended. The hold is back before this turn of the main
    // process ends, so no key pressed meanwhile is handled.
    if (this.held) globalShortcut.setSuspended(false)
    globalShortcut.unregisterAll()
    const shortcuts = this.deps.settings.get().shortcuts
    const failed: ShortcutAction[] = []
    for (const action of Object.keys(this.actions) as ShortcutAction[]) {
      const accelerator = shortcuts[action]?.trim()
      if (!accelerator) continue
      let ok: boolean
      try {
        const run = this.actions[action]
        // Bound to the copy chord: selected text in a Kuroko window is copied instead (the key goes to
        // the shortcut, never to the window).
        const handler = isCopyChord(accelerator) ? () => void copyFocusedSelection().then((copied) => copied || run()) : run
        ok = globalShortcut.register(accelerator, handler)
      } catch {
        ok = false
      }
      if (!ok) {
        failed.push(action)
        console.warn(`[shortcuts] could not register ${action} = ${accelerator}`)
      }
    }
    if (this.held) globalShortcut.setSuspended(true)
    this.deps.settings.setShortcutConflicts(failed)
    return failed
  }

  unregister(): void {
    globalShortcut.unregisterAll()
  }
}
