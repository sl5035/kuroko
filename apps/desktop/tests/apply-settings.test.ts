import { describe, expect, it, vi } from "vitest"
import { settingsApplier } from "../src/main/applySettings"
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, type Settings, type ShortcutAction, type Shortcuts } from "../src/shared/types"

/** The applier over stand-ins of the window manager and the shortcut manager, which keep what they were asked. */
function applier(registered: Shortcuts = DEFAULT_SHORTCUTS) {
  const windows = { setStealth: vi.fn((_enabled: boolean): void => {}) }
  const shortcuts = { register: vi.fn((): ShortcutAction[] => []) }
  return { apply: settingsApplier({ windows, shortcuts, registered }), windows, shortcuts }
}

const settingsWith = (changes: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, ...changes })

describe("putting the shell's settings into effect", () => {
  // The switch in General changes what the store holds, and this is what takes it from there to every window.
  it("asks for the windows to be left out of screen captures or not at every call, the first included", () => {
    const { apply, windows } = applier()
    apply(settingsWith({ stealth: false }))
    apply(settingsWith({ stealth: true }))
    expect(windows.setStealth.mock.calls).toEqual([[false], [true]])
  })

  // The shell registers its shortcuts by itself as it starts, after the first call.
  it("registers no shortcut at a first call that finds those the shell registers by itself", () => {
    const registered = { ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K" }
    const { apply, shortcuts } = applier(registered)
    apply(settingsWith({ shortcuts: { ...registered } }))
    expect(shortcuts.register).not.toHaveBeenCalled()
  })

  it("registers the shortcuts again only when they differ from those last registered", () => {
    const { apply, shortcuts } = applier()
    const changed = { ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K" }
    apply(settingsWith({ shortcuts: changed }))
    expect(shortcuts.register).toHaveBeenCalledOnce()
    apply(settingsWith({ shortcuts: { ...changed } }))
    expect(shortcuts.register).toHaveBeenCalledOnce()
    apply(settingsWith({ shortcuts: { ...changed, listen: "Control+Alt+L" } }))
    expect(shortcuts.register).toHaveBeenCalledTimes(2)
  })

  it("registers nothing for a change of what to listen to alone", () => {
    const { apply, shortcuts } = applier()
    apply(settingsWith({ audioSource: "system" }))
    expect(shortcuts.register).not.toHaveBeenCalled()
  })
})
