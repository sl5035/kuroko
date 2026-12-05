import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({ registered: [] as string[], pressed: new Map<string, () => void>() }))

vi.mock("electron", () => ({
  globalShortcut: {
    register: (accelerator: string, pressed: () => void) => {
      fake.registered.push(accelerator)
      fake.pressed.set(accelerator, pressed)
      return true
    },
    unregisterAll: () => {
      fake.registered.length = 0
      fake.pressed.clear()
    }
  }
}))

import { ShortcutManager } from "../src/main/shortcuts"
import type { ScreenAskReply } from "../src/shared/ipc"
import { DEFAULT_SHORTCUTS, type Shortcuts } from "../src/shared/types"

function register(shortcuts: Shortcuts, deps: object = {}): string[] {
  const settings = { get: () => ({ shortcuts }), setShortcutConflicts: () => {} }
  new ShortcutManager({
    settings,
    windows: {},
    meeting: {},
    askAboutScreen: async () => ({ ok: false, message: "" }),
    ...deps
  } as never).register()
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

describe("the shortcut that asks about the screen", () => {
  /** The shortcut bound and pressed, over a screen question that comes to `reply`. */
  async function pressed(reply: ScreenAskReply) {
    const windows = { showPanel: vi.fn(), send: vi.fn() }
    const askAboutScreen = vi.fn(async (_question: string) => reply)
    register({ ...DEFAULT_SHORTCUTS, screenshot: "CommandOrControl+Shift+S" }, { windows, askAboutScreen })
    fake.pressed.get("CommandOrControl+Shift+S")?.()
    // The question is answered at once here, so what follows the answer has run by the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    return { windows, askAboutScreen }
  }

  // No window put the question, so the shell says what came of it: the panel follows the answer by its id.
  it("shows the Answers tab, asks what is on the screen, and tells the panel alone which answer to follow", async () => {
    const { windows, askAboutScreen } = await pressed({ ok: true, answerId: "a1" })

    expect(windows.showPanel).toHaveBeenCalledExactlyOnceWith("answers")
    expect(askAboutScreen).toHaveBeenCalledExactlyOnceWith("What is on my screen?")
    expect(windows.send).toHaveBeenCalledExactlyOnceWith("chat", "answers:screen", { ok: true, answerId: "a1" })
  })

  it("tells the panel in words when the screen could not be captured", async () => {
    const refused: ScreenAskReply = { ok: false, message: "Kuroko could not capture your screen." }

    const { windows } = await pressed(refused)

    expect(windows.send).toHaveBeenCalledExactlyOnceWith("chat", "answers:screen", refused)
  })
})
