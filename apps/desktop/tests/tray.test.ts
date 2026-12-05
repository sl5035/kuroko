import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  menus: [] as Array<Array<{ label?: string; click?: () => void }>>,
  tooltips: [] as string[],
  icons: [] as string[],
  quit: vi.fn()
}))

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/app", quit: fake.quit },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; click?: () => void }>) => {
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
    setContextMenu() {}
    on() {}
  }
}))

import { createTray } from "../src/main/tray"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function openTray(): void {
  createTray({ showMain: () => {}, toggleAll: () => {}, showPanel: () => {} } as never, {
    openLogs: () => {},
    openTranscripts: () => {},
    ownKey: () => {}
  })
}

describe("tray menu", () => {
  // The toolbar has no Quit button, so the tray is where Kuroko is quit from.
  it("quits the app", () => {
    openTray()
    const quit = fake.menus.at(-1)?.find((item) => item.label?.startsWith("Quit"))
    expect(quit).toBeDefined()
    quit?.click?.()
    expect(fake.quit).toHaveBeenCalledOnce()
  })

  it("has a tooltip naming Kuroko, with no shortcut hint", () => {
    openTray()
    expect(fake.tooltips.at(-1)).toBe("Kuroko")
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
