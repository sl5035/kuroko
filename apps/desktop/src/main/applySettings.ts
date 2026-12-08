import type { Settings, Shortcuts } from "../shared/types"
import type { ShortcutManager } from "./shortcuts"
import type { WindowManager } from "./windows/WindowManager"

export interface SettingsApplierDeps {
  windows: Pick<WindowManager, "setStealth">
  shortcuts: Pick<ShortcutManager, "register">
  /** The shortcuts the shell registers by itself as it starts: a call that finds these registers nothing. */
  registered: Shortcuts
}

/**
 * Puts the shell's settings into effect, at the start and at each change: hiding from capture at every call, the
 * shortcuts again only when they differ from those last registered. It asks macOS nothing of the login item.
 */
export function settingsApplier(deps: SettingsApplierDeps): (settings: Settings) => void {
  let lastShortcuts = JSON.stringify(deps.registered)
  return (settings) => {
    deps.windows.setStealth(settings.stealth)
    const shortcuts = JSON.stringify(settings.shortcuts)
    if (shortcuts === lastShortcuts) return
    lastShortcuts = shortcuts
    deps.shortcuts.register()
  }
}
