import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({ menus: [] as Array<Array<{ label?: string; click?: () => void }>>, tooltips: [] as string[], quit: vi.fn() }))

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/app", quit: fake.quit },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; click?: () => void }>) => {
      fake.menus.push(template)
      return template
    }
  },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ resize: () => ({}) }) },
  Tray: class {
    setToolTip(text: string) {
      fake.tooltips.push(text)
    }
    setContextMenu() {}
    on() {}
  }
}))

import { createTray } from "../electron/tray"

function openTray(): void {
  const settings = { onChange: () => () => {} }
  createTray({ showMain: () => {}, toggleAll: () => {}, showPanel: () => {} } as never, settings as never, {
    openWeb: () => {},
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
