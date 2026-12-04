import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({ registered: [] as string[] }))

vi.mock("electron", () => ({
  globalShortcut: {
    register: (accelerator: string) => {
      fake.registered.push(accelerator)
      return true
    },
    unregisterAll: () => {
      fake.registered.length = 0
    }
  }
}))

import { ShortcutManager } from "../electron/shortcuts"
import { DEFAULT_SHORTCUTS, type Shortcuts } from "../shared/types"

function register(shortcuts: Shortcuts): string[] {
  const settings = { get: () => ({ shortcuts }), setShortcutConflicts: () => {} }
  new ShortcutManager({ settings, windows: {}, session: {}, chat: {}, openWeb: () => {} } as never).register()
  return [...fake.registered]
}

describe("global shortcuts", () => {
  // A global shortcut takes its key from every other app while Kuroko runs.
  it("take no keys with the defaults", () => {
    expect(register(DEFAULT_SHORTCUTS)).toEqual([])
  })

  it("bind the keys a user picked", () => {
    expect(register({ ...DEFAULT_SHORTCUTS, toggleAll: "CommandOrControl+B" })).toEqual(["CommandOrControl+B"])
  })
})
