import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  menus: [] as Array<Array<{ label?: string; enabled?: boolean; click?: () => void }>>,
  /** How often a menu was put on the tray. */
  menusSet: 0,
  tooltips: [] as string[],
  icons: [] as string[],
  quit: vi.fn()
}))

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/app", quit: fake.quit },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; enabled?: boolean; click?: () => void }>) => {
      fake.menus.push(template)
      return template
    }
  },
  nativeImage: {
    createFromPath: (file: string) => {
      fake.icons.push(file)
      return { isEmpty: () => true }
    },
    createEmpty: () => ({ resize: () => ({}) })
  },
  Tray: class {
    setToolTip(text: string) {
      fake.tooltips.push(text)
    }
    setContextMenu() {
      fake.menusSet += 1
    }
    on() {}
  }
}))

import type { Supervisor } from "../src/main/supervisor/supervisor"
import { createTray } from "../src/main/tray"
import type { CoreState } from "../src/shared/types"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

type StateListener = Parameters<Supervisor["onChange"]>[0]

/** The core's supervisor, reduced to a state the test sets. */
function core(state: CoreState = "ready") {
  const listeners: StateListener[] = []
  const supervisor = { state, onChange: (listener: StateListener) => void listeners.push(listener) }
  const become = (next: CoreState): void => {
    supervisor.state = next
    for (const listener of listeners) listener(next, "connected")
  }
  return { supervisor, become }
}

function openTray(
  supervisor = core().supervisor,
  openLogs: () => void = () => {},
  showSettings: () => void = () => {},
  showSetup: () => void = () => {}
): void {
  createTray({ showMain: () => {}, toggleAll: () => {}, showPanel: () => {}, showSettings, showSetup } as never, supervisor, {
    openLogs
  })
}

const labels = (): Array<string | undefined> => (fake.menus.at(-1) ?? []).map((item) => item.label)

describe("tray menu", () => {
  // The toolbar has no Quit button, so the tray is where Kuroko is quit from.
  it("quits the app", () => {
    openTray()
    const quit = fake.menus.at(-1)?.find((item) => item.label?.startsWith("Quit"))
    expect(quit).toBeDefined()
    quit?.click?.()
    expect(fake.quit).toHaveBeenCalledOnce()
  })

  it("opens the settings window", () => {
    const showSettings = vi.fn()
    openTray(core().supervisor, () => {}, showSettings)
    fake.menus
      .at(-1)
      ?.find((item) => item.label === "Settings…")
      ?.click?.()
    expect(showSettings).toHaveBeenCalledOnce()
  })

  // Where the guide is found again once it was finished or skipped: it opens by itself no more.
  it("opens the setup guide, as it is and on no step", () => {
    const showSetup = vi.fn()
    openTray(
      core().supervisor,
      () => {},
      () => {},
      showSetup
    )
    fake.menus
      .at(-1)
      ?.find((item) => item.label === "Set up Kuroko…")
      ?.click?.()
    expect(showSetup).toHaveBeenCalledExactlyOnceWith()
  })

  it("has a tooltip naming Kuroko, with no shortcut hint", () => {
    openTray()
    expect(fake.tooltips.at(-1)).toBe("Kuroko")
  })
})

describe("the tray's line about the core", () => {
  it.each<[CoreState, string]>([
    ["starting", "Core: starting…"],
    ["ready", "Core: running"],
    ["restarting", "Core: stopped, starting again…"],
    ["failed", "Core: stopped after failing repeatedly"],
    ["stopped", "Core: stopped"]
  ])("says in words that the core is %s, and is not something to click", (state, words) => {
    openTray(core(state).supervisor)
    expect(fake.menus.at(-1)?.filter((item) => item.label?.startsWith("Core:"))).toEqual([{ label: words, enabled: false }])
  })

  it("is followed by a way to the logs when the core has failed, and only then", () => {
    const openLogs = vi.fn()
    const { supervisor, become } = core("starting")
    openTray(supervisor, openLogs)
    expect(labels()).not.toContain("Open the logs to see why")

    become("failed")

    expect(labels().slice(labels().indexOf("Core: stopped after failing repeatedly"))[1]).toBe("Open the logs to see why")
    fake.menus
      .at(-1)
      ?.find((item) => item.label === "Open the logs to see why")
      ?.click?.()
    expect(openLogs).toHaveBeenCalledOnce()
  })

  it("changes when the core's state does: the tray is given a new menu", () => {
    const { supervisor, become } = core("starting")
    openTray(supervisor)
    const before = fake.menusSet

    become("ready")

    expect(fake.menusSet).toBe(before + 1)
    expect(labels()).toContain("Core: running")
    expect(labels()).not.toContain("Core: starting…")
  })
})

describe("tray icon", () => {
  // A missing file is not an error: the tray gets an empty image and shows nothing in the menu bar.
  it("is a file the source tree has, in a run from the source tree", () => {
    openTray()
    const asked = fake.icons.at(-1) ?? ""
    expect(asked).toMatch(/^\/app\//)
    expect(fs.existsSync(path.join(APP_ROOT, path.relative("/app", asked)))).toBe(true)
  })
})
