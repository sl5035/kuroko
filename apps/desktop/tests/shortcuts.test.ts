import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  registered: [] as string[],
  pressed: new Map<string, () => void>(),
  // Whether handling is suspended, and each value it was set to, in order.
  suspended: false,
  suspensions: [] as boolean[],
  // The keys another app holds.
  taken: new Set<string>()
}))

vi.mock("electron", () => ({
  globalShortcut: {
    // As Electron's, it refuses every registration while handling is suspended, and keys another app holds.
    register: (accelerator: string, pressed: () => void) => {
      if (fake.suspended || fake.taken.has(accelerator)) return false
      fake.registered.push(accelerator)
      fake.pressed.set(accelerator, pressed)
      return true
    },
    unregisterAll: () => {
      fake.registered.length = 0
      fake.pressed.clear()
    },
    setSuspended: (suspended: boolean) => {
      fake.suspended = suspended
      fake.suspensions.push(suspended)
    }
  }
}))

import { ScreenReplies } from "../src/main/answers/screen"
import { ShortcutManager } from "../src/main/shortcuts"
import type { ScreenAskReply } from "../src/shared/ipc"
import { DEFAULT_SHORTCUTS, type ShortcutAction, type Shortcuts } from "../src/shared/types"

beforeEach(() => {
  fake.suspended = false
  fake.suspensions.length = 0
  fake.taken.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** A manager over settings that hold `shortcuts`, which the test may change, and keep the actions last listed as not bound. */
function shortcutManager(shortcuts: Shortcuts, deps: object = {}) {
  const settings = {
    shortcuts,
    conflicts: [] as ShortcutAction[],
    get: () => ({ shortcuts: settings.shortcuts }),
    setShortcutConflicts: (failed: ShortcutAction[]) => {
      settings.conflicts = failed
    }
  }
  const manager = new ShortcutManager({
    settings,
    windows: {},
    meeting: {},
    askAboutScreen: async () => ({ ok: false, message: "" }),
    screenReplies: { keep: () => {} },
    ...deps
  } as never)
  return { manager, settings }
}

function register(shortcuts: Shortcuts, deps: object = {}): string[] {
  shortcutManager(shortcuts, deps).manager.register()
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

  // General says so under the action's row: the shortcut does nothing while another app holds its keys.
  it("list an action whose keys another app holds among those that could not be bound, and bind the others", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    fake.taken.add("Control+Alt+T")
    const { manager, settings } = shortcutManager({ ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K", listen: "Control+Alt+T" })
    expect(manager.register()).toEqual(["listen"])
    expect(settings.conflicts).toEqual(["listen"])
    expect(fake.registered).toEqual(["Control+Alt+K"])
  })
})

describe("global shortcuts while the settings window records one", () => {
  // The keys pressed in a recording are the window's: a shortcut that took them would run its action instead.
  it("are held back once when a recording starts, and let go once when it ends", () => {
    const { manager } = shortcutManager({ ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K" })
    manager.recording(true)
    manager.recording(true)
    expect(fake.suspensions).toEqual([true])
    manager.recording(false)
    manager.recording(false)
    expect(fake.suspensions).toEqual([true, false])
    expect(fake.suspended).toBe(false)
  })

  // A Clear on another row reaches the store while a row records, and Electron refuses every registration while suspended.
  it("are registered again during a recording, which still holds them back once they are", () => {
    const { manager, settings } = shortcutManager(DEFAULT_SHORTCUTS)
    manager.recording(true)
    settings.shortcuts = { ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K" }
    expect(manager.register()).toEqual([])
    expect(fake.registered).toEqual(["Control+Alt+K"])
    expect(fake.suspensions).toEqual([true, false, true])
    expect(fake.suspended).toBe(true)
  })

  it("are registered with nothing held back or let go when no recording runs", () => {
    const { manager } = shortcutManager({ ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K" })
    manager.register()
    expect(fake.registered).toEqual(["Control+Alt+K"])
    expect(fake.suspensions).toEqual([])
  })
})

describe("the shortcut that asks about the screen", () => {
  /**
   * The shortcut bound and pressed, over a screen question that comes to `reply`. The press is what makes the panel's
   * window here, as the first one of a run does: its page is not there yet, and hears nothing it is told.
   */
  async function pressed(reply: ScreenAskReply) {
    const windows = { showPanel: vi.fn() }
    const told = vi.fn()
    const screenReplies = new ScreenReplies({ tellPanel: told })
    const askAboutScreen = vi.fn(async (_question: string) => reply)
    register({ ...DEFAULT_SHORTCUTS, screenshot: "CommandOrControl+Shift+S" }, { windows, askAboutScreen, screenReplies })
    fake.pressed.get("CommandOrControl+Shift+S")?.()
    // The question is answered at once here, so what follows the answer has run by the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    return { windows, askAboutScreen, screenReplies, told }
  }

  // No window put the question, so the shell says that something came of it: the panel follows the answer by its id.
  it("shows the Answers tab, asks what is on the screen, and keeps for the panel which answer to follow", async () => {
    const { windows, askAboutScreen, screenReplies, told } = await pressed({ ok: true, answerId: "a1" })

    expect(windows.showPanel).toHaveBeenCalledExactlyOnceWith("answers")
    expect(askAboutScreen).toHaveBeenCalledExactlyOnceWith("What is on my screen?")
    expect(told).toHaveBeenCalledOnce()
    expect(screenReplies.take()).toEqual([{ ok: true, answerId: "a1" }])
  })

  it("keeps the words for the panel when the screen could not be captured, though the panel's page heard nothing of it", async () => {
    const refused: ScreenAskReply = { ok: false, message: "Kuroko could not capture your screen." }

    const { screenReplies } = await pressed(refused)

    expect(screenReplies.take()).toEqual([refused])
  })
})
