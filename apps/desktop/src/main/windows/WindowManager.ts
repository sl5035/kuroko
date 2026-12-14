import { app, BrowserWindow, screen, type BrowserWindowConstructorOptions, type WebContents, type WebPreferences } from "electron"
import { EventEmitter } from "node:events"
import { t } from "../../shared/i18n"
import type { EventChannel, EventMap } from "../../shared/ipc"
import type { DragStep, PanelTab, SettingsSectionName, WindowKind, WindowsState } from "../../shared/types"
import { MAIN_TOP_MARGIN, MOVE_STEP, PANEL_OVERLAP, READY_HEIGHT, SETTINGS_BACKGROUND, SETUP_MARGIN, WINDOW_SPECS } from "./config"
import { besideRightEdge, centered, centeredToolbar, clampToolbar, leftOf, panelPosition, type Point, type Rect, type Size } from "./layout"
import type { AppPage } from "./page"
import type { Placements } from "./placement"
import { attachContextMenu } from "../copy"

const KINDS: WindowKind[] = ["main", "chat", "settings", "setup"]

/** The windows that are ordinary ones, by the title of each one's frame: the others are the overlay's panels. */
const ORDINARY_TITLES: Readonly<Partial<Record<WindowKind, string>>> = { settings: t("Kuroko Settings"), setup: t("Set up Kuroko") }

/**
 * An overlay window is a non-activating panel: it floats over full-screen apps, and showing or clicking it never
 * takes focus away from the meeting app.
 */
const OVERLAY_OPTIONS: BrowserWindowConstructorOptions = {
  type: "panel",
  frame: false,
  transparent: true,
  hasShadow: false,
  backgroundColor: "#00000000",
  alwaysOnTop: true,
  skipTaskbar: true,
  acceptFirstMouse: true
}

/**
 * Creates and positions the toolbar (main), the panel under it ("chat"), the settings window and the setup guide, and makes the
 * windows on the capture page: none of those kinds, never shown, and destroyed by whoever asks for one. Emits "state" (WindowsState).
 */
export class WindowManager extends EventEmitter {
  private windows = new Map<WindowKind, BrowserWindow>()
  /** Every capture window that has not gone: a listing of the microphones makes one beside a meeting's. */
  private readonly captures = new Set<BrowserWindow>()
  private stealth = true
  private quitting = false
  /** Visibility snapshot taken by hideAll so showAll can restore it. Non-null while everything is hidden. */
  private restoreSet: WindowKind[] | null = null
  private panelTab: PanelTab = "answers"
  /** The section the settings window was last asked for. Its page reads it when it is made, which no message outruns. */
  private settingsSection: SettingsSectionName | null = null
  /**
   * The panel is just its composer (the height it measures) until there is something to show, then its expanded
   * height: the spec's, or whatever the user last resized it to.
   */
  private panelLayout = { expanded: false, readyHeight: READY_HEIGHT }
  private expandedHeight = WINDOW_SPECS.chat.height
  /** The toolbar's position when the current drag started; null when not dragging. */
  private dragOrigin: Point | null = null
  private watchingDisplays = false

  constructor(
    private readonly preloadPath: string,
    private readonly placement: Placements,
    private readonly page: AppPage,
    private readonly capturePage: AppPage
  ) {
    super()
    app.on("before-quit", () => {
      this.quitting = true
    })
  }

  setStealth(enabled: boolean): void {
    this.stealth = enabled
    for (const [kind, win] of this.windows) this.applyStealth(kind, win)
  }

  get(kind: WindowKind): BrowserWindow | null {
    const win = this.windows.get(kind)
    return win && !win.isDestroyed() ? win : null
  }

  kindOf(contents: WebContents): WindowKind | null {
    for (const [kind, win] of this.windows) if (!win.isDestroyed() && win.webContents === contents) return kind
    return null
  }

  /** Whether these are the contents of a capture window that has not gone, which `kindOf` knows as no window. */
  isCapture(contents: WebContents): boolean {
    for (const win of this.captures) if (!win.isDestroyed() && win.webContents === contents) return true
    return false
  }

  isVisible(kind: WindowKind): boolean {
    return this.get(kind)?.isVisible() ?? false
  }

  state(): WindowsState {
    return { chat: this.isVisible("chat"), panelTab: this.panelTab, settingsSection: this.settingsSection }
  }

  /** Show the panel on a tab (focusInput: see show()). */
  showPanel(tab: PanelTab, opts: ShowOptions = {}): void {
    this.panelTab = tab
    this.send("chat", "panel:tab", tab)
    this.show("chat", opts)
    this.emitState()
  }

  /** Toolbar buttons and the chat shortcut: open the panel on a tab, or close it when that tab is already showing. */
  togglePanel(tab: PanelTab, opts: ShowOptions = {}): void {
    if (!this.restoreSet && this.isVisible("chat") && this.panelTab === tab) this.hide("chat")
    else this.showPanel(tab, opts)
  }

  /** The user switched tabs inside the panel. */
  setPanelTab(tab: PanelTab): void {
    this.panelTab = tab
    this.emitState()
  }

  /** The panel reports whether it has something to show, and how tall its composer is. No animation: it just resizes. */
  setPanelLayout(expanded: boolean, readyHeight: number): void {
    this.panelLayout = { expanded, readyHeight }
    const win = this.get("chat")
    if (!win) return
    const height = this.panelHeight()
    win.setResizable(expanded)
    win.setMinimumSize(WINDOW_SPECS.chat.minWidth, expanded ? WINDOW_SPECS.chat.minHeight : height)
    const b = win.getBounds()
    if (b.height !== height) win.setBounds({ x: b.x, y: b.y, width: b.width, height })
    if (win.isVisible()) this.settle()
  }

  private panelHeight(): number {
    return this.panelLayout.expanded ? this.expandedHeight : this.panelLayout.readyHeight
  }

  /**
   * Makes a window on the capture page, beside any that lives. Nothing ever shows it, so no window the user looks at can
   * stop the audio, and it is told none of what the other windows are told. It lives until the caller destroys it.
   */
  createCapture(): BrowserWindow {
    // Out of sight is where it always is, so it is never throttled there.
    const win = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, webPreferences: this.webPreferences(false) })
    this.emit("created", "capture", win.webContents)
    confine(win.webContents)
    if ("url" in this.capturePage) void win.loadURL(this.capturePage.url)
    else void win.loadFile(this.capturePage.file)
    win.on("closed", () => this.captures.delete(win))
    this.captures.add(win)
    return win
  }

  /** Create the toolbar where the user last left it, or at the top centre. Child windows are created on first show. */
  createMain(): BrowserWindow {
    const existing = this.get("main")
    if (existing) return existing
    const win = this.create("main", this.startPosition())
    win.on("close", (e) => {
      if (this.quitting) return
      e.preventDefault()
      this.hideAll()
    })
    win.on("resized", () => this.settle())
    win.once("ready-to-show", () => showWindow(win, false))
    this.watchDisplays()
    return win
  }

  /**
   * The settings window, which only the user opens: unlike the overlay it takes focus. There is only ever one,
   * and asking for it again brings it forward. With a section it shows that one, and otherwise stays as it is.
   */
  showSettings(section: SettingsSectionName | null = null): void {
    this.settingsSection = section
    this.showOrdinary("settings", () => {
      if (section !== null) this.send("settings", "windows:settings-section", section)
    })
  }

  /**
   * The setup guide, which the app opens when it starts until the guide was finished, and the user from then on. Like the
   * settings window it takes focus and there is only ever one.
   */
  showSetup(): void {
    this.showOrdinary("setup")
  }

  /** Closes the setup guide as its close button does. */
  closeSetup(): void {
    this.get("setup")?.close()
  }

  /** Brings an ordinary window forward with the focus, once `tell` has told it what was asked of it, or makes it where none is open. */
  private showOrdinary(kind: "settings" | "setup", tell?: () => void): void {
    // Shown by the user while everything is hidden, it is no longer for a show-all to bring back: once closed, that
    // would open it again with nobody asking.
    if (this.restoreSet) this.restoreSet = this.restoreSet.filter((hidden) => hidden !== kind)
    const open = this.get(kind)
    if (open) {
      tell?.()
      if (open.isMinimized()) open.restore()
      showWindow(open, true)
      return
    }
    const win = this.create(kind, this.positionFor(kind))
    win.once("ready-to-show", () => showWindow(win, true))
  }

  /**
   * Closes the settings window as its close button does, and resolves once it has gone, at once when there is none.
   * Its page sends what was typed in it and is not saved as it goes, which a window that is destroyed gives it no chance to.
   */
  closeSettings(): Promise<void> {
    const open = this.get("settings")
    if (!open) return Promise.resolve()
    return new Promise((resolve) => {
      open.once("closed", () => resolve())
      open.close()
    })
  }

  /**
   * Show a window. While everything is hidden (toggleAll), the whole set is brought back
   * first, so there is never an orphan window without its toolbar.
   */
  show(kind: WindowKind, opts: ShowOptions = {}): void {
    if (this.restoreSet && kind !== "main") this.showAll()
    const focusInput = Boolean(opts.focusInput)
    let win = this.get(kind)
    if (!win) {
      win = this.create(kind, this.positionFor(kind))
      win.once("ready-to-show", () => this.reveal(kind, focusInput))
      return
    }
    this.reveal(kind, focusInput)
  }

  hide(kind: WindowKind): void {
    this.get(kind)?.hide()
    if (kind !== "main") this.layoutChildren()
    this.emitState()
  }

  /** Hide everything, or bring back what was visible before. */
  toggleAll(): void {
    if (this.isVisible("main")) this.hideAll()
    else this.showAll()
  }

  hideAll(): void {
    this.restoreSet = KINDS.filter((k) => k !== "main" && this.isVisible(k))
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.hide()
    this.emitState()
  }

  showAll(): void {
    const restore = this.restoreSet ?? []
    this.restoreSet = null
    this.show("main")
    for (const kind of restore) this.show(kind)
  }

  /** The move shortcuts: one step in a direction, remembered for next launch. */
  moveMain(dx: number, dy: number): void {
    const main = this.get("main")
    if (!main) return
    const b = main.getBounds()
    this.moveMainTo({ x: b.x + dx * MOVE_STEP, y: b.y + dy * MOVE_STEP })
    this.savePosition()
  }

  /**
   * Dragging the toolbar, or the panel's header (the panel can't move on its own). Both windows move in the same step,
   * so the panel never trails behind. Offsets are from where the pointer went down, so nothing accumulates.
   */
  drag(step: DragStep): void {
    const main = this.get("main")
    if (!main) return
    if (step.phase === "start") {
      const b = main.getBounds()
      this.dragOrigin = { x: b.x, y: b.y }
      return
    }
    const origin = this.dragOrigin
    if (!origin) return
    if (step.phase === "move") {
      this.moveMainTo({ x: origin.x + step.dx, y: origin.y + step.dy })
      return
    }
    this.dragOrigin = null
    const b = main.getBounds()
    if (b.x !== origin.x || b.y !== origin.y) this.savePosition()
  }

  /** Show the toolbar (and what was open with it) where it is. */
  showMain(): void {
    this.createMain()
    if (this.restoreSet) this.showAll()
    else this.show("main")
    this.settle()
  }

  /** Put the toolbar back at the top centre of the screen the pointer is on: the way to find it again. */
  centerMain(): void {
    const main = this.createMain()
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const b = main.getBounds()
    const target = clampToolbar(centeredToolbar(b, area, MAIN_TOP_MARGIN), b, this.visiblePanelSize(), PANEL_OVERLAP, area)
    main.setPosition(target.x, target.y)
    if (this.restoreSet) this.showAll()
    else this.show("main")
    this.layoutChildren()
    this.savePosition()
  }

  /** Resize a window to its content, within the spec bounds. */
  fit(kind: WindowKind, width: number, height: number): void {
    const win = this.get(kind)
    if (!win) return
    const spec = WINDOW_SPECS[kind]
    const w = clamp(Math.ceil(width), spec.minWidth, spec.maxWidth)
    const h = clamp(Math.ceil(height), spec.minHeight, spec.maxHeight)
    const b = win.getBounds()
    if (Math.abs(b.width - w) < 2 && Math.abs(b.height - h) < 2) return
    if (kind === "main") {
      // Keep the toolbar centered on its own midpoint while it grows/shrinks.
      win.setBounds({ x: Math.round(b.x + (b.width - w) / 2), y: b.y, width: w, height: h })
      this.settle()
    } else {
      win.setBounds({ x: b.x, y: b.y, width: w, height: h })
    }
  }

  /** Temporarily hide all windows (for a screen capture). Returns a restore function. */
  hideForCapture(): () => void {
    if (this.stealth) return () => {}
    const visible = KINDS.filter((k) => this.isVisible(k))
    for (const k of visible) this.get(k)?.hide()
    return () => {
      for (const k of visible) {
        const win = this.get(k)
        if (win) showWindow(win, false)
      }
    }
  }

  broadcast<K extends EventChannel>(channel: K, payload: EventMap[K]): void {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload)
    }
  }

  send<K extends EventChannel>(kind: WindowKind, channel: K, payload: EventMap[K]): void {
    this.get(kind)?.webContents.send(channel, payload)
  }

  destroyAll(): void {
    this.quitting = true
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.destroy()
    this.windows.clear()
  }

  /** Makes a window at a place, and of the size the place gives where it gives one in the spec's stead. */
  private create(kind: WindowKind, place: Point & Partial<Size>): BrowserWindow {
    const spec = WINDOW_SPECS[kind]
    const title = ORDINARY_TITLES[kind]
    const win = new BrowserWindow({
      // An ordinary window has a frame with its title, and nothing showing through.
      ...(title === undefined ? { ...OVERLAY_OPTIONS, movable: kind === "main" } : { title, backgroundColor: SETTINGS_BACKGROUND }),
      width: spec.width,
      height: kind === "chat" ? this.panelHeight() : spec.height,
      ...place,
      minWidth: spec.minWidth,
      minHeight: kind === "chat" && !this.panelLayout.expanded ? this.panelHeight() : spec.minHeight,
      maxWidth: spec.maxWidth,
      maxHeight: spec.maxHeight,
      show: false,
      fullscreenable: false,
      resizable: kind === "chat" ? this.panelLayout.expanded : spec.resizable,
      focusable: spec.focusable,
      // The panel captures audio while hidden. An ordinary window does nothing out of sight, and its page
      // is told that it is out of sight only while it is throttled there.
      webPreferences: this.webPreferences(title !== undefined)
    })
    this.emit("created", kind, win.webContents)
    this.applyStealth(kind, win)
    confine(win.webContents)
    attachContextMenu(win.webContents)
    // The page's own title is the app's name, which would take the place of the window's.
    if (title !== undefined) win.on("page-title-updated", (e) => e.preventDefault())

    if ("url" in this.page) void win.loadURL(`${this.page.url}#/${kind}`)
    else void win.loadFile(this.page.file, { hash: `/${kind}` })

    if (kind === "chat") {
      // A drag on the expanded panel's edge sets the height it comes back to, and may need the toolbar lifted.
      win.on("resized", () => {
        if (this.panelLayout.expanded) this.expandedHeight = win.getBounds().height
        this.settle()
      })
    }
    win.on("closed", () => {
      this.windows.delete(kind)
      if (kind === "main" && !this.quitting) this.destroyAll()
    })
    this.windows.set(kind, win)
    return win
  }

  /** What every window is made with: the app's one preload, in a sandbox, apart from the page and without Node. */
  private webPreferences(backgroundThrottling: boolean): WebPreferences {
    return {
      preload: this.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling
    }
  }

  private reveal(kind: WindowKind, focusInput = false): void {
    const win = this.get(kind)
    if (!win) return
    // The panel lifts the toolbar if it wouldn't fit below.
    if (kind === "chat") {
      this.settle(win.getBounds())
      const pos = this.positionFor(kind)
      win.setPosition(pos.x, pos.y)
    }
    showWindow(win, focusInput)
    if (focusInput) this.send(kind, "panel:focus-input", undefined)
    if (kind === "chat") this.layoutChildren()
    this.emitState()
  }

  /**
   * Hiding from screen capture is for every window. Floating over full-screen apps is the overlay's alone: the setup guide
   * stays above ordinary windows, the browser its steps open among them, and the settings window above none.
   */
  private applyStealth(kind: WindowKind, win: BrowserWindow): void {
    if (win.isDestroyed()) return
    win.setContentProtection(this.stealth)
    if (kind === "setup") win.setAlwaysOnTop(true, "floating")
    if (ORDINARY_TITLES[kind] !== undefined) return
    win.setSkipTaskbar(true)
    // Above every app window, but below system menus and the dialogs that ask for permissions.
    win.setAlwaysOnTop(true, "modal-panel")
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    win.setHiddenInMissionControl(this.stealth)
  }

  /**
   * Where a window belongs: a child of the toolbar relative to it, which is kept where the panel fits (settle), and an ordinary
   * window on the screen the pointer is on, where the user asked for it. The setup guide's place comes with the size that fits there.
   */
  private positionFor(kind: WindowKind): Point & Partial<Size> {
    const main = this.get("main")
    const spec = WINDOW_SPECS[kind]
    if (kind === "settings") {
      // The guide stays above this window and sends the user to it: it opens beside the guide where it fits there.
      const guide = this.isVisible("setup") ? (this.get("setup")?.getBounds() ?? null) : null
      return centered(spec, leftOf(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea, guide, spec))
    }
    // Beside the right edge, so that the browser its steps open shows beside it.
    if (kind === "setup") return besideRightEdge(spec, screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea, SETUP_MARGIN)
    const area = main ? screen.getDisplayMatching(main.getBounds()).workArea : screen.getPrimaryDisplay().workArea
    if (!main || kind === "main") return centeredToolbar(spec, area, MAIN_TOP_MARGIN)
    const size = this.get(kind)?.getBounds() ?? { width: spec.width, height: kind === "chat" ? this.panelHeight() : spec.height }
    // The panel: attached, centered under the toolbar with only a hairline seam.
    return panelPosition(main.getBounds(), size, PANEL_OVERLAP)
  }

  /**
   * The saved toolbar position when the screen under its saved centre is still there, else the top centre of the main
   * screen. Not clamped here: the toolbar is about to fit its content around that centre, and fit() clamps it then.
   */
  private startPosition(): Point {
    const size = WINDOW_SPECS.main
    const saved = this.placement.load()
    const centre = saved && { x: saved.x, y: saved.y + Math.round(size.height / 2) }
    if (centre && screen.getAllDisplays().some((d) => contains(d.workArea, centre))) {
      return { x: centre.x - Math.round(size.width / 2), y: saved.y }
    }
    return centeredToolbar(size, screen.getPrimaryDisplay().workArea, MAIN_TOP_MARGIN)
  }

  /** Move the toolbar, kept on its screen together with the panel, and bring the panel along in the same step. */
  private moveMainTo(target: Point): void {
    const main = this.get("main")
    if (!main) return
    const b = main.getBounds()
    const area = screen.getDisplayMatching({ ...b, x: Math.round(target.x), y: Math.round(target.y) }).workArea
    const next = clampToolbar(target, b, this.visiblePanelSize(), PANEL_OVERLAP, area)
    if (next.x !== b.x || next.y !== b.y) main.setPosition(next.x, next.y)
    this.layoutChildren()
  }

  /** Re-clamp the toolbar to its screen (after a display or size change, or before the panel shows) and re-attach. */
  private settle(panel: Rect | null = this.visiblePanelSize()): void {
    const main = this.get("main")
    if (!main) return
    const b = main.getBounds()
    const next = clampToolbar(b, b, panel, PANEL_OVERLAP, screen.getDisplayMatching(b).workArea)
    if (next.x !== b.x || next.y !== b.y) main.setPosition(next.x, next.y)
    this.layoutChildren()
  }

  private visiblePanelSize(): Rect | null {
    const panel = this.get("chat")
    return panel && panel.isVisible() ? panel.getBounds() : null
  }

  /** Saves the top centre: the toolbar starts at its spec width and then fits its content around that centre. */
  private savePosition(): void {
    const main = this.get("main")
    if (!main) return
    const { x, y, width } = main.getBounds()
    this.placement.save({ x: x + Math.round(width / 2), y })
  }

  /** Displays come and go (a monitor unplugged, a resolution change): keep the toolbar on one. */
  private watchDisplays(): void {
    if (this.watchingDisplays) return
    this.watchingDisplays = true
    screen.on("display-added", () => this.settle())
    screen.on("display-removed", () => this.settle())
    screen.on("display-metrics-changed", () => this.settle())
  }

  /** Keeps the panel under the toolbar. The settings window is not attached to it, and stays where the user put it. */
  private layoutChildren(): void {
    const panel = this.get("chat")
    if (!panel || !panel.isVisible()) return
    const pos = this.positionFor("chat")
    const b = panel.getBounds()
    if (b.x !== pos.x || b.y !== pos.y) panel.setPosition(pos.x, pos.y)
  }

  private emitState(): void {
    this.emit("state", this.state())
  }
}

interface ShowOptions {
  /** The user asked to type: focus the window and its answer box. */
  focusInput?: boolean
}

/** Keeps a window on the page it was made for: its page may neither go to another nor open a window. */
function confine(contents: WebContents): void {
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", (e) => e.preventDefault())
}

/** Show without activating unless asked to focus: Electron's show() would take keyboard focus from the meeting app. */
function showWindow(win: BrowserWindow, focus: boolean): void {
  if (focus) {
    win.show()
    win.focus()
  } else {
    win.showInactive()
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function contains(area: Rect, point: Point): boolean {
  return point.x >= area.x && point.x < area.x + area.width && point.y >= area.y && point.y < area.y + area.height
}
