import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { developmentSwitches } from "../src/main/environment"
import { SETTINGS_BACKGROUND, SETUP_MARGIN, WINDOW_SPECS } from "../src/main/windows/config"
import { appPage, capturePage } from "../src/main/windows/page"
import { WindowManager } from "../src/main/windows/WindowManager"
import type { WindowKind } from "../src/shared/types"
import { shellSource } from "./shellSource"

// Stand-ins for Electron's windows and screen; each window records what was done to it.
const fake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void
  const state = {
    windows: [] as FakeWindow[],
    displays: [] as Array<{ id: number; bounds: Rect; workArea: Rect }>,
    cursor: { x: 0, y: 0 },
    screenHandlers: [] as Array<[string, Handler]>,
    packaged: false
  }
  interface Rect {
    x: number
    y: number
    width: number
    height: number
  }
  class FakeWindow {
    readonly options: Record<string, unknown>
    bounds: Rect
    visible = false
    destroyed = false
    minimized = false
    /** Whether the window was last hidden from screen capture; null until it has been told either way. */
    hiddenFromCapture: boolean | null = null
    /** Whether the window was last left out of Mission Control; null until it has been told either way. */
    hiddenInMissionControl: boolean | null = null
    calls: string[] = []
    levels: Array<string | undefined> = []
    resizable = true
    loaded: Array<{ url: string } | { file: string; hash?: string }> = []
    handlers: Array<[string, Handler, boolean]> = []
    webContents = {
      sent: [] as string[],
      /** What was sent on each of those channels, in the same order. */
      payloads: [] as unknown[],
      openHandler: null as ((details: { url: string }) => unknown) | null,
      listeners: [] as Array<[string, Handler]>,
      send(channel: string, payload?: unknown) {
        this.sent.push(channel)
        this.payloads.push(payload)
      },
      setWindowOpenHandler(handler: (details: { url: string }) => unknown) {
        this.openHandler = handler
      },
      on(event: string, fn: Handler) {
        this.listeners.push([event, fn])
      }
    }
    constructor(options: Record<string, unknown>) {
      this.options = options
      this.bounds = { x: Number(options.x ?? 0), y: Number(options.y ?? 0), width: Number(options.width), height: Number(options.height) }
      state.windows.push(this)
    }
    getBounds(): Rect {
      return { ...this.bounds }
    }
    setBounds(b: Partial<Rect>): void {
      this.bounds = { ...this.bounds, ...b }
    }
    setPosition(x: number, y: number): void {
      this.bounds = { ...this.bounds, x, y }
      this.calls.push(`setPosition ${x},${y}`)
    }
    show(): void {
      this.visible = true
      this.calls.push("show")
    }
    showInactive(): void {
      this.visible = true
      this.calls.push("showInactive")
    }
    focus(): void {
      this.calls.push("focus")
    }
    hide(): void {
      this.visible = false
      this.calls.push("hide")
    }
    isVisible(): boolean {
      return this.visible
    }
    isDestroyed(): boolean {
      return this.destroyed
    }
    isMinimized(): boolean {
      return this.minimized
    }
    restore(): void {
      this.minimized = false
      this.calls.push("restore")
    }
    setAlwaysOnTop(_flag: boolean, level?: string): void {
      this.levels.push(level)
    }
    on(event: string, fn: Handler): this {
      this.handlers.push([event, fn, false])
      return this
    }
    once(event: string, fn: Handler): this {
      this.handlers.push([event, fn, true])
      return this
    }
    emit(event: string, ...args: unknown[]): void {
      for (const entry of [...this.handlers]) {
        if (entry[0] !== event) continue
        if (entry[2]) this.handlers.splice(this.handlers.indexOf(entry), 1)
        entry[1](...args)
      }
    }
    destroy(): void {
      this.destroyed = true
    }
    /** Asks the window to close, as its close button does. The test says when it has: it emits `closed`. */
    close(): void {
      this.calls.push("close")
    }
    setMinimumSize(): void {}
    setResizable(on: boolean): void {
      this.resizable = on
    }
    setMaximumSize(): void {}
    setContentProtection(on: boolean): void {
      this.hiddenFromCapture = on
    }
    setSkipTaskbar(): void {}
    setVisibleOnAllWorkspaces(): void {}
    setHiddenInMissionControl(on: boolean): void {
      this.hiddenInMissionControl = on
    }
    loadURL(url: string): Promise<void> {
      this.loaded.push({ url })
      return Promise.resolve()
    }
    loadFile(file: string, options?: { hash?: string }): Promise<void> {
      this.loaded.push({ file, hash: options?.hash })
      return Promise.resolve()
    }
  }
  const overlap = (a: Rect, b: Rect) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  const distance = (p: { x: number; y: number }, r: Rect) => Math.hypot(p.x - (r.x + r.width / 2), p.y - (r.y + r.height / 2))
  const nearest = (p: { x: number; y: number }) => [...state.displays].sort((a, b) => distance(p, a.bounds) - distance(p, b.bounds))[0]
  const screen = {
    getPrimaryDisplay: () => state.displays[0],
    getAllDisplays: () => state.displays,
    getCursorScreenPoint: () => state.cursor,
    getDisplayNearestPoint: (p: { x: number; y: number }) => nearest(p),
    getDisplayMatching: (r: Rect) => {
      const best = [...state.displays].sort((a, b) => overlap(r, b.bounds) - overlap(r, a.bounds))[0]
      return overlap(r, best.bounds) > 0 ? best : nearest({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
    },
    on: (event: string, fn: Handler) => {
      state.screenHandlers.push([event, fn])
    }
  }
  return { state, FakeWindow, screen }
})

vi.mock("electron", () => ({
  app: { on: () => {} },
  BrowserWindow: fake.FakeWindow,
  screen: fake.screen
}))
vi.mock("../src/main/copy", () => ({ attachContextMenu: () => {} }))

const LAPTOP = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 33, width: 1512, height: 949 } }
const MONITOR = { id: 2, bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, workArea: { x: 1512, y: 25, width: 1920, height: 1055 } }

beforeEach(() => {
  fake.state.windows.length = 0
  fake.state.screenHandlers.length = 0
  fake.state.displays = [LAPTOP]
  fake.state.cursor = { x: 700, y: 400 }
  fake.state.packaged = false
})

/**
 * The page is chosen the way the app's entry chooses it. `saved` is the toolbar's top centre, as the app saves
 * it: x 2580 puts a 360-wide toolbar's left edge at 2400.
 */
function setup(saved: { x: number; y: number } | null = null) {
  const placement = { load: vi.fn(() => saved), save: vi.fn() }
  const { rendererUrl } = developmentSwitches(fake.state.packaged, process.env)
  const page = appPage("/app/out/renderer/index.html", rendererUrl)
  const windows = new WindowManager("/preload.js", placement, page, capturePage("/app/out/renderer/capture.html", rendererUrl))
  const main = windows.createMain()
  const toolbar = fake.state.windows[0]
  toolbar.emit("ready-to-show")
  return { windows, toolbar, placement, main }
}

function openPanel(windows: WindowManager, opts: { background?: boolean; focusInput?: boolean } = {}) {
  windows.showPanel("answers", opts)
  const panel = fake.state.windows[1]
  panel.emit("ready-to-show")
  return panel
}

/** The user asks for the settings window and its page becomes ready. It is the window made last. */
function openSettings(windows: WindowManager) {
  windows.showSettings()
  const settings = fake.state.windows[fake.state.windows.length - 1]
  settings.emit("ready-to-show")
  return settings
}

/** The setup guide is asked for and its page becomes ready. It is the window made last. */
function openGuide(windows: WindowManager) {
  windows.showSetup()
  const guide = fake.state.windows[fake.state.windows.length - 1]
  guide.emit("ready-to-show")
  return guide
}

const panelX = (toolbar: InstanceType<typeof fake.FakeWindow>, panel: InstanceType<typeof fake.FakeWindow>) =>
  toolbar.bounds.x + Math.round((toolbar.bounds.width - panel.bounds.width) / 2)

// Both windows draw their surface inside a 4 px transparent margin; the surfaces sit 6 px apart.
const MARGIN = 4
const GAP = 6
const panelY = (toolbar: InstanceType<typeof fake.FakeWindow>) => toolbar.bounds.y + toolbar.bounds.height - MARGIN + GAP - MARGIN

describe("what a window loads", () => {
  const DEV_SERVER = "http://localhost:5175"
  const OWN_PAGE = { file: expect.stringMatching(/\/renderer\/index\.html$/), hash: "/main" }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("is the development server in a run from the source tree that names one", () => {
    vi.stubEnv("ELECTRON_RENDERER_URL", DEV_SERVER)
    const { toolbar } = setup()
    expect(toolbar.loaded).toEqual([{ url: `${DEV_SERVER}#/main` }])
  })

  it("is the app's own page in a run from the source tree that names none", () => {
    vi.stubEnv("ELECTRON_RENDERER_URL", undefined)
    const { toolbar } = setup()
    expect(toolbar.loaded).toEqual([OWN_PAGE])
  })

  // A window has the preload, so an installed app must never be talked into showing it a page from elsewhere.
  it("is the app's own page in an installed app, whatever the environment says", () => {
    fake.state.packaged = true
    vi.stubEnv("ELECTRON_RENDERER_URL", DEV_SERVER)
    const { toolbar } = setup()
    expect(toolbar.loaded).toEqual([OWN_PAGE])
  })

  it("is that same page for the settings window, on a route of its own", () => {
    vi.stubEnv("ELECTRON_RENDERER_URL", undefined)
    const { windows } = setup()
    expect(openSettings(windows).loaded).toEqual([{ ...OWN_PAGE, hash: "/settings" }])
  })
})

describe("every window", () => {
  function everyWindow() {
    const { windows } = setup()
    const kinds = Object.keys(WINDOW_SPECS) as WindowKind[]
    for (const kind of kinds) windows.show(kind)
    // And the one that is none of those kinds: the window audio is captured in.
    windows.createCapture()
    expect(fake.state.windows).toHaveLength(kinds.length + 1)
    return fake.state.windows
  }

  it("is sandboxed, keeps the page apart from the preload, has no Node, and has web security on", () => {
    for (const w of everyWindow()) {
      expect(w.options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true })
    }
  })

  it("is given the app's one preload", () => {
    for (const w of everyWindow()) expect(w.options.webPreferences).toMatchObject({ preload: "/preload.js" })
  })

  it("refuses to open another window", () => {
    for (const w of everyWindow()) {
      expect(w.webContents.openHandler?.({ url: "https://elsewhere.invalid/" })).toEqual({ action: "deny" })
    }
  })

  it("refuses to leave its page", () => {
    for (const w of everyWindow()) {
      const navigation = { preventDefault: vi.fn() }
      const listeners = w.webContents.listeners.filter(([event]) => event === "will-navigate")
      expect(listeners).toHaveLength(1)
      listeners[0][1](navigation)
      expect(navigation.preventDefault).toHaveBeenCalledOnce()
    }
  })

  // The three checks above hold for every window only while the window manager is the one place that makes one.
  it("is made by the window manager", () => {
    const makers = shellSource().filter(({ text }) => /new BrowserWindow\b|\bBrowserView\b|\bWebContentsView\b|<webview/.test(text))
    expect(makers.map(({ name }) => name)).toEqual(["src/main/windows/WindowManager.ts"])
  })
})

describe("the capture window", () => {
  /** The window as the capture asks for it. It is the window made last. */
  function capturing(windows: WindowManager) {
    const made = windows.createCapture()
    const capture = fake.state.windows[fake.state.windows.length - 1]
    expect(made).toBe(capture)
    return capture
  }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("loads the capture page: the app's own file, or the development server's copy of it", () => {
    vi.stubEnv("ELECTRON_RENDERER_URL", undefined)
    expect(capturing(setup().windows).loaded).toEqual([{ file: "/app/out/renderer/capture.html", hash: undefined }])
    vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5175")
    expect(capturing(setup().windows).loaded).toEqual([{ url: "http://localhost:5175/capture.html" }])
  })

  // No window the user looks at can stop the audio, because this one is not there to be looked at or clicked.
  it("is made hidden, and nothing shows it: neither bringing everything back nor opening the panel or the settings", () => {
    const { windows } = setup()
    const capture = capturing(windows)
    expect(capture.options).toMatchObject({ show: false, focusable: false, skipTaskbar: true })
    openPanel(windows)
    openSettings(windows)
    windows.hideAll()
    windows.showAll()
    windows.showMain()
    capture.emit("ready-to-show")
    expect(capture.calls).toEqual([])
    expect(capture.visible).toBe(false)
  })

  it("has every window's web preferences, and is not throttled out of sight, where it always is", () => {
    const { windows, toolbar } = setup()
    const capture = capturing(windows)
    expect(capture.options.webPreferences).toEqual(toolbar.options.webPreferences)
    expect(capture.options.webPreferences).toMatchObject({ backgroundThrottling: false })
  })

  // The bridge answers a window by its kind, so a window of no kind is answered nothing and told nothing.
  it("is no kind of window: it is known as the capture window alone, and told none of what the others are told", () => {
    const { windows, main } = setup()
    const capture = capturing(windows)
    const contents = capture.webContents as never
    expect(windows.kindOf(contents)).toBeNull()
    expect(windows.isCapture(contents)).toBe(true)
    expect(windows.isCapture(main.webContents)).toBe(false)
    windows.broadcast("windows:state", windows.state())
    expect(capture.webContents.sent).toEqual([])
    expect(windows.state()).toEqual({ chat: false, panelTab: "answers", settingsSection: null })
  })

  it("is the caller's to destroy: closing every other window leaves it, and once it has gone it is known no more", () => {
    const { windows } = setup()
    const capture = capturing(windows)
    windows.destroyAll()
    expect(capture.destroyed).toBe(false)
    expect(windows.isCapture(capture.webContents as never)).toBe(true)
    capture.destroy()
    expect(windows.isCapture(capture.webContents as never)).toBe(false)
  })

  // A window that died is destroyed and another made in its place, and its going may be heard of only after that.
  it("is each one made until it has gone: the closing of the one before does not unmake the one after", () => {
    const { windows } = setup()
    const first = capturing(windows)
    const second = capturing(windows)
    first.destroy()
    first.emit("closed")
    expect(windows.isCapture(second.webContents as never)).toBe(true)
    expect(windows.isCapture(first.webContents as never)).toBe(false)
    second.emit("closed")
    expect(windows.isCapture(second.webContents as never)).toBe(false)
  })

  // A listing of the microphones makes one beside a meeting's, which keeps the microphone it was granted.
  it.each<["first" | "second"]>([["first"], ["second"]])(
    "is each of two that live side by side, and the %s one's going leaves the other",
    (goes) => {
      const { windows } = setup()
      const first = capturing(windows)
      const second = capturing(windows)
      expect([first, second].map((made) => windows.isCapture(made.webContents as never))).toEqual([true, true])
      const [gone, left] = goes === "first" ? [first, second] : [second, first]
      gone.destroy()
      gone.emit("closed")
      expect(windows.isCapture(left.webContents as never)).toBe(true)
      expect(windows.isCapture(gone.webContents as never)).toBe(false)
    }
  )
})

describe("overlay windows", () => {
  it("are non-activating panels on macOS", () => {
    const { windows } = setup()
    openPanel(windows)
    expect(fake.state.windows.map((w) => w.options.type)).toEqual(["panel", "panel"])
  })

  it("float above other apps without covering system dialogs", () => {
    const { windows } = setup()
    openPanel(windows)
    for (const w of fake.state.windows) {
      expect(w.levels.length).toBeGreaterThan(0)
      expect(w.levels.every((level) => level === "modal-panel")).toBe(true)
    }
  })

  it("show the toolbar without taking focus", () => {
    const { toolbar } = setup()
    expect(toolbar.calls).toContain("showInactive")
    expect(toolbar.calls).not.toContain("focus")
  })
})

describe("hiding from screen capture", () => {
  // The switch in General changes the setting, and the setting reaches every window on screen.
  it("is turned off and on again on the toolbar, the panel and the settings window, and Mission Control follows on the first two", () => {
    const { windows, toolbar } = setup()
    const onScreen = [toolbar, openPanel(windows), openSettings(windows)]
    const fromCapture = () => onScreen.map((w) => w.hiddenFromCapture)
    // The settings window is an ordinary one, which Mission Control shows whatever the setting says.
    const fromMissionControl = () => onScreen.map((w) => w.hiddenInMissionControl)
    expect([fromCapture(), fromMissionControl()]).toEqual([
      [true, true, true],
      [true, true, null]
    ])

    windows.setStealth(false)
    expect([fromCapture(), fromMissionControl()]).toEqual([
      [false, false, false],
      [false, false, null]
    ])

    windows.setStealth(true)
    expect([fromCapture(), fromMissionControl()]).toEqual([
      [true, true, true],
      [true, true, null]
    ])
  })
})

describe("the settings window", () => {
  const SPEC = WINDOW_SPECS.settings

  it("is an ordinary window with a frame and a title, and none of what makes the overlay's windows panels", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    expect(settings.options).toMatchObject({ title: "Kuroko Settings", backgroundColor: SETTINGS_BACKGROUND })
    expect(settings.options.type).toBeUndefined()
    expect(settings.options.frame).not.toBe(false)
    expect(settings.options.transparent).not.toBe(true)
    expect(settings.options.alwaysOnTop).not.toBe(true)
    expect(settings.options.movable).not.toBe(false)
    expect(settings.levels).toEqual([])
  })

  // Every window shows the same page, whose own title is the app's name.
  it("keeps its title when its page names another", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    const titleChange = { preventDefault: vi.fn() }
    settings.emit("page-title-updated", titleChange, "Kuroko")
    expect(titleChange.preventDefault).toHaveBeenCalledOnce()
  })

  it("can be resized, between a smallest and a largest size", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    expect(settings.options).toMatchObject(SPEC)
    expect(SPEC.resizable).toBe(true)
    expect(SPEC.minWidth).toBeLessThan(SPEC.width)
    expect(SPEC.width).toBeLessThan(SPEC.maxWidth)
    expect(SPEC.minHeight).toBeLessThan(SPEC.height)
    expect(SPEC.height).toBeLessThan(SPEC.maxHeight)
  })

  it("opens in the middle of the screen the pointer is on", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    fake.state.cursor = { x: 2000, y: 300 }
    const { windows } = setup()
    const settings = openSettings(windows)
    expect(settings.bounds).toMatchObject({
      x: MONITOR.workArea.x + (MONITOR.workArea.width - SPEC.width) / 2,
      y: Math.round(MONITOR.workArea.y + (MONITOR.workArea.height - SPEC.height) / 2)
    })
  })

  it("takes focus when the user opens it, once its page is ready to be seen", () => {
    const { windows } = setup()
    windows.showSettings()
    const settings = fake.state.windows[1]
    expect(settings.visible).toBe(false)
    settings.emit("ready-to-show")
    expect(settings.calls).toEqual(["show", "focus"])
  })

  it("is the only one: asked for again it is brought forward, out of the Dock if it was put there", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    settings.calls.length = 0

    windows.showSettings()
    expect(fake.state.windows).toHaveLength(2)
    expect(settings.calls).toEqual(["show", "focus"])

    settings.minimized = true
    settings.calls.length = 0
    windows.showSettings()
    expect(fake.state.windows).toHaveLength(2)
    expect(settings.calls).toEqual(["restore", "show", "focus"])
  })

  // Its page asks where the windows stand once it is made, which no message sent to a page that still loads outruns.
  it("is made for the section a window asked for, which its page reads from where the windows stand", () => {
    const { windows } = setup()
    expect(windows.state().settingsSection).toBeNull()

    windows.showSettings("keys")

    expect(windows.state().settingsSection).toBe("keys")
    expect(fake.state.windows[1].webContents.sent).not.toContain("windows:settings-section")
  })

  it("is told the section a window asks for while it is open, and is brought forward on it", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    settings.calls.length = 0

    windows.showSettings("keys")

    expect(fake.state.windows).toHaveLength(2)
    expect(settings.webContents.sent).toEqual(["windows:settings-section"])
    expect(settings.webContents.payloads).toEqual(["keys"])
    expect(settings.calls).toEqual(["show", "focus"])
  })

  it("stays on the section it shows when it is asked for with none, and is then made for none either", () => {
    const { windows } = setup()
    windows.showSettings("keys")
    const settings = fake.state.windows[1]
    settings.emit("ready-to-show")

    windows.showSettings()

    expect(settings.webContents.sent).toEqual([])
    expect(windows.state().settingsSection).toBeNull()
  })

  // Nothing but a click of the user's leads to it, so no event in the background can take focus with it.
  it("is opened in two places only: the tray's item and the request a window's button makes", () => {
    const openers = shellSource().filter(({ text }) => /\.showSettings\(/.test(text))
    expect(openers.map(({ name }) => name).sort()).toEqual(["src/main/bridge/index.ts", "src/main/tray.ts"])
  })

  it("really closes, leaving the toolbar and the panel as they were, and the next opening makes a new one", () => {
    const { windows, toolbar } = setup()
    const panel = openPanel(windows)
    const first = openSettings(windows)
    // The toolbar's own close is turned into hiding everything. This window's is left to happen.
    expect(first.handlers.filter(([event]) => event === "close")).toEqual([])

    first.destroyed = true
    first.emit("closed")

    expect([toolbar.destroyed, panel.destroyed]).toEqual([false, false])
    expect([toolbar.visible, panel.visible]).toEqual([true, true])
    expect(windows.get("settings")).toBeNull()
    const second = openSettings(windows)
    expect(second).not.toBe(first)
    expect(fake.state.windows.filter((w) => !w.destroyed)).toHaveLength(3)
  })

  // Its page sends what was typed in it and is not saved as it goes, which a window that is destroyed gives it no chance to.
  it("is closed for a quit as its close button closes it, which is over once the window has gone", async () => {
    const { windows, toolbar } = setup()
    const settings = openSettings(windows)
    let over = false

    const closing = windows.closeSettings().then(() => (over = true))
    await Promise.resolve()
    expect(settings.calls.at(-1)).toBe("close")
    expect([settings.destroyed, over]).toEqual([false, false])

    settings.destroyed = true
    settings.emit("closed")
    await closing
    expect(over).toBe(true)
    expect(toolbar.calls).not.toContain("close")
  })

  it("is closed at once for a quit when there is none", async () => {
    const { windows, toolbar } = setup()

    await windows.closeSettings()

    expect(toolbar.calls).not.toContain("close")
    expect(fake.state.windows).toHaveLength(1)
  })

  it("has every window's web preferences, but is throttled out of sight, where the overlay's windows are not", () => {
    const { windows, toolbar } = setup()
    const panel = openPanel(windows)
    const settings = openSettings(windows)
    const preferences = (w: typeof toolbar) => w.options.webPreferences as Record<string, unknown>
    expect(preferences(settings)).toEqual({ ...preferences(toolbar), backgroundThrottling: true })
    expect(preferences(toolbar).backgroundThrottling).toBe(false)
    expect(preferences(panel)).toEqual(preferences(toolbar))
  })

  it("is hidden from screen capture like the others, and follows the setting with them", () => {
    const { windows, toolbar } = setup()
    const settings = openSettings(windows)
    expect([toolbar.hiddenFromCapture, settings.hiddenFromCapture]).toEqual([true, true])

    windows.setStealth(false)
    expect([toolbar.hiddenFromCapture, settings.hiddenFromCapture]).toEqual([false, false])

    windows.setStealth(true)
    expect([toolbar.hiddenFromCapture, settings.hiddenFromCapture]).toEqual([true, true])
  })

  it("is made hidden from screen capture or not as the setting stands when it is opened", () => {
    const { windows } = setup()
    windows.setStealth(false)
    expect(openSettings(windows).hiddenFromCapture).toBe(false)
  })

  it("is taken off the screen for a capture of it when it is not hidden from capture, and comes back without focus", () => {
    const { windows } = setup()
    windows.setStealth(false)
    const settings = openSettings(windows)
    settings.calls.length = 0

    const restore = windows.hideForCapture()
    expect(settings.visible).toBe(false)
    restore()

    expect(settings.calls).toEqual(["hide", "showInactive"])
  })

  it("is hidden with everything else, and comes back with it where it was and without focus", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    settings.calls.length = 0

    windows.hideAll()
    expect(settings.visible).toBe(false)
    windows.showAll()

    expect(settings.calls).toEqual(["hide", "showInactive"])
  })

  it("is opened alone while everything is hidden, and is then not raised again when the rest comes back", () => {
    const { windows, toolbar } = setup()
    const settings = openSettings(windows)
    windows.hideAll()

    windows.showSettings()
    expect(settings.visible).toBe(true)
    expect(toolbar.visible).toBe(false)

    settings.calls.length = 0
    windows.showAll()
    expect(toolbar.visible).toBe(true)
    expect(settings.calls).toEqual([])
  })

  it("is not opened again by a show-all once the user has shown it while everything was hidden, and then closed it", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    windows.hideAll()
    windows.showSettings()
    settings.destroyed = true
    settings.emit("closed")

    windows.showAll()

    expect(fake.state.windows).toHaveLength(2)
    expect(windows.get("settings")).toBeNull()
  })

  it("is not attached to the toolbar: it stays where it is when the toolbar is dragged and when the panel is shown", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    const settings = openSettings(windows)
    const before = settings.getBounds()
    settings.calls.length = 0

    windows.drag({ phase: "start" })
    windows.drag({ phase: "move", dx: 100, dy: 50 })
    windows.drag({ phase: "end" })
    windows.hide("chat")
    windows.showPanel("answers")

    expect(panel.visible).toBe(true)
    expect(settings.bounds).toEqual(before)
    expect(settings.calls).toEqual([])
  })
})

describe("the setup guide", () => {
  const SPEC = WINDOW_SPECS.setup

  // It stays beside the browser its steps open, and under what the overlay's windows float over: full-screen apps and dialogs.
  it("is an ordinary window with a frame and a title, kept above other apps' windows and no higher", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    expect(guide.options).toMatchObject({ title: "Set up Kuroko", backgroundColor: SETTINGS_BACKGROUND })
    expect(guide.options.type).toBeUndefined()
    expect(guide.options.frame).not.toBe(false)
    expect(guide.options.transparent).not.toBe(true)
    expect(guide.options.movable).not.toBe(false)
    expect(guide.levels).toEqual(["floating"])
    expect(guide.hiddenInMissionControl).toBeNull()
  })

  it("keeps its title when its page names another", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    const titleChange = { preventDefault: vi.fn() }
    guide.emit("page-title-updated", titleChange, "Kuroko")
    expect(titleChange.preventDefault).toHaveBeenCalledOnce()
  })

  it("can be resized, between a smallest and a largest size", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    expect(guide.options).toMatchObject(SPEC)
    expect(SPEC.resizable).toBe(true)
    expect(SPEC.minWidth).toBeLessThan(SPEC.width)
    expect(SPEC.width).toBeLessThan(SPEC.maxWidth)
    expect(SPEC.minHeight).toBeLessThan(SPEC.height)
    expect(SPEC.height).toBeLessThan(SPEC.maxHeight)
  })

  // The pages its steps open show in the browser beside it.
  it("opens against the right edge of the screen the pointer is on, in the middle of its height", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    fake.state.cursor = { x: 2000, y: 300 }
    const { windows } = setup()
    const guide = openGuide(windows)
    expect(guide.bounds).toEqual({
      x: MONITOR.workArea.x + MONITOR.workArea.width - SETUP_MARGIN - SPEC.width,
      y: Math.round(MONITOR.workArea.y + (MONITOR.workArea.height - SPEC.height) / 2),
      width: SPEC.width,
      height: SPEC.height
    })
  })

  it("is made no taller than a small screen has room for, its margins kept", () => {
    const small = { id: 3, bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 25, width: 1280, height: 650 } }
    fake.state.displays = [small]
    const { windows } = setup()
    const guide = openGuide(windows)
    expect(guide.bounds).toEqual({
      x: 1280 - SETUP_MARGIN - SPEC.width,
      y: 25 + SETUP_MARGIN,
      width: SPEC.width,
      height: 650 - 2 * SETUP_MARGIN
    })
  })

  it("takes focus when it is opened, once its page is ready to be seen", () => {
    const { windows } = setup()
    windows.showSetup()
    const guide = fake.state.windows[1]
    expect(guide.visible).toBe(false)
    guide.emit("ready-to-show")
    expect(guide.calls).toEqual(["show", "focus"])
  })

  it("is the only one: asked for again it is brought forward, out of the Dock if it was put there", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    guide.calls.length = 0

    windows.showSetup()
    expect(fake.state.windows).toHaveLength(2)
    expect(guide.calls).toEqual(["show", "focus"])

    guide.minimized = true
    guide.calls.length = 0
    windows.showSetup()
    expect(fake.state.windows).toHaveLength(2)
    expect(guide.calls).toEqual(["restore", "show", "focus"])
  })

  it("is a window beside the settings window, and neither opens or moves the other", () => {
    const { windows } = setup()
    const settings = openSettings(windows)
    const guide = openGuide(windows)
    expect(fake.state.windows).toHaveLength(3)
    expect([windows.get("settings"), windows.get("setup")]).toEqual([settings, guide])
    expect(settings.options.title).toBe("Kuroko Settings")
  })

  // The guide stays above every ordinary window, the settings window among them, and its steps send the user there.
  it("leaves the settings window that is opened after it the room beside it, where that window fits", () => {
    const { windows } = setup()
    const guide = openGuide(windows)

    const settings = openSettings(windows)

    const SETTINGS = WINDOW_SPECS.settings
    expect(settings.bounds.x).toBe(Math.round((guide.bounds.x - LAPTOP.workArea.x - SETTINGS.width) / 2))
    expect(settings.bounds.x + SETTINGS.width).toBeLessThanOrEqual(guide.bounds.x)
  })

  it("has the settings window opened in the middle of the screen where the room beside it is too narrow", () => {
    const small = { id: 3, bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 25, width: 1280, height: 650 } }
    fake.state.displays = [small]
    const { windows } = setup()
    openGuide(windows)

    const settings = openSettings(windows)

    expect(settings.bounds.x).toBe((1280 - WINDOW_SPECS.settings.width) / 2)
  })

  // The start is the user's own doing, and the rest a click of theirs: no event in the background can take focus with it.
  it("is opened in three places only: the app's start, the tray's item and the request a window's button makes", () => {
    const openers = shellSource().filter(({ text }) => /\.showSetup\(/.test(text))
    expect(openers.map(({ name }) => name).sort()).toEqual(["src/main/bridge/index.ts", "src/main/index.ts", "src/main/tray.ts"])
  })

  it("is closed as its close button closes it once the guide is finished, and leaves the other windows as they were", () => {
    const { windows, toolbar } = setup()
    const guide = openGuide(windows)

    windows.closeSetup()
    expect(guide.calls.at(-1)).toBe("close")
    guide.destroyed = true
    guide.emit("closed")

    expect(windows.get("setup")).toBeNull()
    expect([toolbar.destroyed, toolbar.visible]).toEqual([false, true])
    expect(toolbar.calls).not.toContain("close")
  })

  it("is not there to be closed when it is not open, and nothing else is closed in its place", () => {
    const { windows, toolbar } = setup()
    const settings = openSettings(windows)

    windows.closeSetup()

    expect(toolbar.calls).not.toContain("close")
    expect(settings.calls).not.toContain("close")
  })

  it("has every window's web preferences, and is throttled out of sight as the settings window is", () => {
    const { windows, toolbar } = setup()
    const guide = openGuide(windows)
    const preferences = (w: typeof toolbar) => w.options.webPreferences as Record<string, unknown>
    expect(preferences(guide)).toEqual({ ...preferences(toolbar), backgroundThrottling: true })
  })

  it("is hidden from screen capture like the others, and follows the setting with them", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    expect(guide.hiddenFromCapture).toBe(true)

    windows.setStealth(false)
    expect(guide.hiddenFromCapture).toBe(false)

    windows.setStealth(true)
    expect(guide.hiddenFromCapture).toBe(true)
    // Told its level again with each change, it stays where an ordinary window that floats belongs.
    expect(guide.levels.every((level) => level === "floating")).toBe(true)
  })

  it("is hidden with everything else, and comes back with it where it was and without focus", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    guide.calls.length = 0

    windows.hideAll()
    expect(guide.visible).toBe(false)
    windows.showAll()

    expect(guide.calls).toEqual(["hide", "showInactive"])
  })

  it("is opened alone while everything is hidden, and is then not raised again when the rest comes back", () => {
    const { windows, toolbar } = setup()
    const guide = openGuide(windows)
    windows.hideAll()

    windows.showSetup()
    expect(guide.visible).toBe(true)
    expect(toolbar.visible).toBe(false)

    guide.calls.length = 0
    windows.showAll()
    expect(toolbar.visible).toBe(true)
    expect(guide.calls).toEqual([])
  })

  it("is not opened again by a show-all once the user has shown it while everything was hidden, and then closed it", () => {
    const { windows } = setup()
    const guide = openGuide(windows)
    windows.hideAll()
    windows.showSetup()
    guide.destroyed = true
    guide.emit("closed")

    windows.showAll()

    expect(fake.state.windows).toHaveLength(2)
    expect(windows.get("setup")).toBeNull()
  })

  it("is not attached to the toolbar: it stays where it is when the toolbar is dragged and when the panel is shown", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    const guide = openGuide(windows)
    const before = guide.getBounds()
    guide.calls.length = 0

    windows.drag({ phase: "start" })
    windows.drag({ phase: "move", dx: 100, dy: 50 })
    windows.drag({ phase: "end" })
    windows.hide("chat")
    windows.showPanel("answers")

    expect(panel.visible).toBe(true)
    expect(guide.bounds).toEqual(before)
    expect(guide.calls).toEqual([])
  })
})

describe("panel shape", () => {
  it("is 600 wide", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    expect(panel.bounds.width - 2 * MARGIN).toBe(600)
  })

  it("hangs 6 px under the toolbar, centred", () => {
    const { windows, toolbar } = setup()
    const panel = openPanel(windows)
    expect(panel.bounds.y + MARGIN - (toolbar.bounds.y + toolbar.bounds.height - MARGIN)).toBe(GAP)
    expect(panel.bounds.x).toBe(panelX(toolbar, panel))
  })
})

describe("panel heights", () => {
  // What the panel reports: the composer's height plus the window's margins.
  const READY = 108

  it("is just the composer until there is something to show", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    windows.setPanelLayout(false, READY)
    expect(panel.bounds.height).toBe(READY)
    expect(panel.resizable).toBe(false)
  })

  it("grows to 460 for answers and keeps a height the user drags it to", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    windows.setPanelLayout(true, READY)
    expect(panel.bounds.height).toBe(460)
    expect(panel.resizable).toBe(true)
    panel.bounds = { ...panel.bounds, height: 520 }
    panel.emit("resized")
    windows.setPanelLayout(false, READY)
    expect(panel.bounds.height).toBe(READY)
    windows.setPanelLayout(true, READY)
    expect(panel.bounds.height).toBe(520)
  })

  it("is created at the height it last had", () => {
    const { windows } = setup()
    windows.setPanelLayout(false, READY)
    const panel = openPanel(windows)
    expect(panel.bounds.height).toBe(READY)
  })

  it("lifts the toolbar so a grown panel stays on screen", () => {
    const { windows, toolbar } = setup({ x: 756, y: 700 })
    const panel = openPanel(windows)
    windows.setPanelLayout(true, READY)
    expect(panel.bounds.y + panel.bounds.height).toBeLessThanOrEqual(33 + 949)
    expect(panel.bounds.y).toBe(panelY(toolbar))
  })

  it("stays 600 wide in both, with no way to widen it", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    for (const expanded of [false, true]) {
      windows.setPanelLayout(expanded, READY)
      expect(panel.bounds.width - 2 * MARGIN).toBe(600)
    }
    expect(panel.options.minWidth).toBe(panel.options.maxWidth)
  })
})

describe("focus", () => {
  it("is not taken when a toolbar button opens the panel", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    expect(panel.calls).not.toContain("focus")
  })

  // A shortcut that asks about the screen shows the panel again, and the app the user is in keeps the keyboard.
  it("is not taken when the panel is shown again without a wish to type", () => {
    const { windows } = setup()
    const panel = openPanel(windows)
    panel.hide()
    panel.calls.length = 0
    windows.showPanel("answers")
    expect(panel.calls).toContain("showInactive")
    expect(panel.calls).not.toContain("focus")
    expect(panel.calls).not.toContain("show")
  })

  it("moves to the answer box only when the user asks to type", () => {
    const { windows } = setup()
    const panel = openPanel(windows, { focusInput: true })
    expect(panel.calls).toContain("focus")
    expect(panel.webContents.sent).toContain("panel:focus-input")
  })
})

describe("dragging", () => {
  it("moves the toolbar and the panel together in the same step", () => {
    const { windows, toolbar } = setup()
    const panel = openPanel(windows)
    const start = toolbar.getBounds()
    toolbar.calls.length = 0
    panel.calls.length = 0
    windows.drag({ phase: "start" })
    windows.drag({ phase: "move", dx: 100, dy: 50 })
    expect(toolbar.bounds).toMatchObject({ x: start.x + 100, y: start.y + 50 })
    expect(panel.bounds.x).toBe(panelX(toolbar, panel))
    expect(panel.bounds.y).toBe(panelY(toolbar))
    expect(panel.calls.filter((c) => c.startsWith("setPosition"))).toHaveLength(1)
  })

  it("keeps the pair together against the screen edges", () => {
    const { windows, toolbar } = setup()
    const panel = openPanel(windows)
    windows.drag({ phase: "start" })
    windows.drag({ phase: "move", dx: 5000, dy: 5000 })
    expect(panel.bounds.x).toBe(panelX(toolbar, panel))
    expect(panel.bounds.x + panel.bounds.width).toBeLessThanOrEqual(1512)
    expect(panel.bounds.y + panel.bounds.height).toBeLessThanOrEqual(33 + 949)
  })

  it("remembers where the drag ended", () => {
    const { windows, toolbar, placement } = setup()
    windows.drag({ phase: "start" })
    windows.drag({ phase: "move", dx: -200, dy: 120 })
    windows.drag({ phase: "end" })
    expect(placement.save).toHaveBeenLastCalledWith({ x: toolbar.bounds.x + toolbar.bounds.width / 2, y: toolbar.bounds.y })
  })

  it("ignores moves that arrive without a start", () => {
    const { windows, toolbar } = setup()
    const before = toolbar.getBounds()
    windows.drag({ phase: "move", dx: 300, dy: 300 })
    expect(toolbar.bounds).toEqual(before)
  })
})

describe("placement", () => {
  it("starts at the top centre the first time", () => {
    const { toolbar } = setup()
    expect(toolbar.bounds).toMatchObject({ x: 576, y: 73 })
  })

  it("comes back where the user left it", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    const { toolbar } = setup({ x: 2580, y: 500 })
    expect(toolbar.bounds).toMatchObject({ x: 2400, y: 500 })
  })

  // The toolbar is created at its spec width, then shrinks to fit its buttons, keeping its centre.
  it.each([
    ["mid-screen", 140],
    ["against the right edge", 5000],
    ["against the left edge", -5000]
  ])("comes back to the same spot %s after the toolbar sizes itself to its content", (_where, dx) => {
    const first = setup()
    first.windows.fit("main", 284, 42)
    first.windows.drag({ phase: "start" })
    first.windows.drag({ phase: "move", dx, dy: 100 })
    first.windows.drag({ phase: "end" })
    const left = first.toolbar.getBounds()
    const saved = first.placement.save.mock.lastCall?.[0] ?? null

    fake.state.windows.length = 0
    const second = setup(saved)
    second.windows.fit("main", 284, 42)
    expect(second.toolbar.bounds).toMatchObject({ x: left.x, y: left.y })
  })

  it("comes back on the monitor it was on when it sits right at the seam", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    const first = setup()
    first.windows.fit("main", 284, 42)
    first.windows.drag({ phase: "start" })
    first.windows.drag({ phase: "move", dx: 1512 - first.toolbar.bounds.x, dy: 100 })
    first.windows.drag({ phase: "end" })
    expect(first.toolbar.bounds.x).toBe(1512)
    const saved = first.placement.save.mock.lastCall?.[0] ?? null

    fake.state.windows.length = 0
    const second = setup(saved)
    second.windows.fit("main", 284, 42)
    expect(second.toolbar.bounds.x).toBe(1512)
  })

  it("falls back to the top centre when the screen under its saved centre is gone, even if it overlaps another", () => {
    // Centre 1654 was on the monitor; the 360-wide starting toolbar would still overlap the laptop's last 38 points.
    const { windows, toolbar } = setup({ x: 1654, y: 173 })
    windows.fit("main", 284, 42)
    expect(toolbar.bounds).toMatchObject({ x: 576 + 38, y: 73 })
  })

  it("falls back to the top centre when that screen is gone", () => {
    const { toolbar } = setup({ x: 2580, y: 500 })
    expect(toolbar.bounds).toMatchObject({ x: 576, y: 73 })
  })

  it("shows the toolbar where it is instead of snapping it to the main screen", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    const { windows, toolbar } = setup({ x: 2580, y: 500 })
    windows.hideAll()
    windows.showMain()
    expect(toolbar.bounds).toMatchObject({ x: 2400, y: 500 })
    expect(toolbar.visible).toBe(true)
  })

  it("centres on the screen the pointer is on when asked", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    fake.state.cursor = { x: 2000, y: 300 }
    const { windows, toolbar, placement } = setup()
    windows.centerMain()
    expect(toolbar.bounds).toMatchObject({ x: 1512 + (1920 - 360) / 2, y: 25 + 40 })
    expect(placement.save).toHaveBeenCalled()
  })

  it("moves back on screen when its display goes away", () => {
    fake.state.displays = [LAPTOP, MONITOR]
    const { toolbar } = setup({ x: 2580, y: 500 })
    expect(toolbar.bounds.x).toBe(2400)
    fake.state.displays = [LAPTOP]
    for (const [event, fn] of fake.state.screenHandlers) if (event === "display-removed") fn()
    expect(toolbar.bounds.x + toolbar.bounds.width).toBeLessThanOrEqual(1512)
  })

  it("lifts the toolbar when the panel would not fit below it", () => {
    const { windows, toolbar } = setup({ x: 576, y: 900 })
    expect(toolbar.bounds.y).toBe(900)
    const panel = openPanel(windows)
    expect(panel.bounds.y + panel.bounds.height).toBeLessThanOrEqual(33 + 949)
    expect(panel.bounds.y).toBe(panelY(toolbar))
  })
})

// At its tallest the toolbar holds the pill, the menu of a meeting's calendar events with four entries and a line under them.
describe("the toolbar's height", () => {
  it("is all of the 200 px it is fitted to, and no more for one taller", () => {
    const tallest = setup()
    tallest.windows.fit("main", 284, 200)
    expect(tallest.toolbar.bounds.height).toBe(200)

    fake.state.windows.length = 0
    const taller = setup()
    taller.windows.fit("main", 284, 201)
    expect(taller.toolbar.bounds.height).toBe(200)
  })
})
