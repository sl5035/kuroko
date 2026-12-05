import { globalShortcut } from "electron"
import type { ShortcutAction } from "../shared/types"
import type { MeetingController } from "./meeting/controller"
import type { ChatService } from "./services/chat"
import type { SettingsStore } from "./services/settings"
import type { WindowManager } from "./windows/WindowManager"
import { copyFocusedSelection } from "./copy"
import { isCopyChord } from "./copy-menu"

interface Deps {
  settings: SettingsStore
  windows: WindowManager
  meeting: Pick<MeetingController, "standing" | "start" | "pause" | "resume">
  chat: ChatService
}

/**
 * Global shortcuts, read from settings and re-registered whenever they change. A key that another app already
 * owns is recorded on the settings store, so that the panel can say so.
 */
export class ShortcutManager {
  private readonly actions: Record<ShortcutAction, () => void>

  constructor(private readonly deps: Deps) {
    const { windows, meeting, chat } = deps
    this.actions = {
      showToolbar: () => windows.centerMain(),
      toggleAll: () => windows.toggleAll(),
      // The one shortcut that means "I want to type": it focuses the answer box.
      chat: () => windows.togglePanel("answers", { focusInput: true }),
      screenshot: () => {
        windows.showPanel("answers")
        void chat.screenshot().catch(() => {})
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

  /** (Re)register everything from the current settings. Returns the actions that failed. */
  register(): ShortcutAction[] {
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
    this.deps.settings.setShortcutConflicts(failed)
    return failed
  }

  unregister(): void {
    globalShortcut.unregisterAll()
  }
}
