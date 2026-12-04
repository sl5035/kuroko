import { app, BrowserWindow, screen, type Rectangle, type WebContents } from "electron"
import path from "node:path"
import { EventEmitter } from "node:events"
import type { EventChannel, EventMap } from "../../shared/ipc"
import type { DragStep, PanelTab, WindowKind, WindowsState } from "../../shared/types"
import { MAIN_TOP_MARGIN, MOVE_STEP, PANEL_OVERLAP, READY_HEIGHT, WINDOW_SPECS } from "./config"
import { centeredToolbar, clampToolbar, panelPosition, type Point, type Rect } from "./layout"
import type { Placements } from "./placement"
import { attachContextMenu } from "../copy"

const KINDS: WindowKind[] = ["main", "chat"]

/**
 * Creates and positions the windows: the toolbar (main) and the panel attached right under it
 * (window kind "chat": answers and live transcript as tabs).
 *
 * Events: "state" (WindowsState)
 */
export class WindowManager extends EventEmitter {
  private windows = new Map<WindowKind, BrowserWindow>()
  private stealth = true
  private quitting = false
  /** Visibility snapshot taken by hideAll so showAll can restore it. Non-null while everything is hidden. */
  private restoreSet: WindowKind[] | null = null
  private panelTab: PanelTab = "answers"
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
    private readonly placement: Placements
  ) {
    super()
    app.on("before-quit", () => {
      this.quitting = true
    })
  }

  setStealth(enabled: boolean): void {
    this.stealth = enabled
    for (const win of this.windows.values()) this.applyStealth(win)
  }

  get(kind: WindowKind): BrowserWindow | null {
    const win = this.windows.get(kind)
    return win && !win.isDestroyed() ? win : null
  }

  kindOf(contents: WebContents): WindowKind | null {
    for (const [kind, win] of this.windows) if (!win.isDestroyed() && win.webContents === contents) return kind
    return null
  }

  isVisible(kind: WindowKind): boolean {
    return this.get(kind)?.isVisible() ?? false
  }

  state(): WindowsState {
    return { chat: this.isVisible("chat"), panelTab: this.panelTab }
  }

  /** Show the panel on a tab (background and focusInput: see show()). */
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

  /** Create a window without showing it (the panel hosts audio capture, so it must exist while recording). */
  ensure(kind: WindowKind): void {
    if (!this.get(kind)) this.create(kind, this.positionFor(kind))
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
   * Show a window. While everything is hidden (toggleAll), a background request
   * (auto-answer posting to chat) must not pop a lone window back onto the screen:
   * it is queued for when the user unhides. An explicit request brings the whole
   * set back first, so there is never an orphan window without its toolbar.
   */
  show(kind: WindowKind, opts: ShowOptions = {}): void {
    if (this.restoreSet && kind !== "main") {
      if (opts.background) {
        if (!this.restoreSet.includes(kind)) this.restoreSet.push(kind)
        return
      }
      this.showAll()
    }
    const focusInput = Boolean(opts.focusInput) && !opts.background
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

  toggle(kind: WindowKind): boolean {
    if (!this.restoreSet && this.isVisible(kind)) {
      this.hide(kind)
      return false
    }
    this.show(kind)
    return true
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

  private create(kind: WindowKind, position: { x: number; y: number }): BrowserWindow {
    const spec = WINDOW_SPECS[kind]
    const win = new BrowserWindow({
      ...position,
      // A non-activating panel: it floats over full-screen apps and showing or clicking it never takes
      // focus away from the meeting app.
      ...(spec.decorated ? {} : { type: "panel" }),
      width: spec.width,
      height: kind === "chat" ? this.panelHeight() : spec.height,
      minWidth: spec.minWidth,
      minHeight: kind === "chat" && !this.panelLayout.expanded ? this.panelHeight() : spec.minHeight,
      maxWidth: spec.maxWidth,
      maxHeight: spec.maxHeight,
      show: false,
      title: spec.decorated ? "Kuroko" : undefined,
      frame: spec.decorated,
      transparent: !spec.decorated,
      hasShadow: spec.decorated,
      backgroundColor: spec.decorated ? "#141416" : "#00000000",
      alwaysOnTop: !spec.decorated,
      fullscreenable: false,
      resizable: kind === "chat" ? this.panelLayout.expanded : spec.resizable,
      movable: kind === "main" || spec.decorated,
      focusable: spec.focusable,
      skipTaskbar: true,
      acceptFirstMouse: true,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false
      }
    })
    this.emit("created", kind, win.webContents)
    this.applyStealth(win)
    // Never navigate away or open popups from the renderer.
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    win.webContents.on("will-navigate", (e) => e.preventDefault())
    attachContextMenu(win.webContents)

    // A window has the preload, so only a run from the source tree may load the development server:
    // an installed app loads its own page, whatever the environment says.
    const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
    if (devUrl) void win.loadURL(`${devUrl}#/${kind}`)
    else void win.loadFile(path.join(__dirname, "../renderer/index.html"), { hash: `/${kind}` })

    if (spec.decorated) {
      // A decorated window has a real close button: closing must hide, not destroy.
      win.on("close", (e) => {
        if (this.quitting) return
        e.preventDefault()
        this.hide(kind)
      })
    }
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

  private reveal(kind: WindowKind, focusInput = false): void {
    const win = this.get(kind)
    if (!win) return
    // Decorated windows keep wherever the user last put them; the panel lifts the toolbar if it wouldn't fit below.
    if (kind !== "main" && !WINDOW_SPECS[kind].decorated) {
      this.settle(win.getBounds())
      const pos = this.positionFor(kind)
      win.setPosition(pos.x, pos.y)
    }
    showWindow(win, focusInput)
    if (focusInput) this.send(kind, "panel:focus-input", undefined)
    if (kind !== "main") this.layoutChildren()
    this.emitState()
  }

  private applyStealth(win: BrowserWindow): void {
    if (win.isDestroyed()) return
    win.setContentProtection(this.stealth)
    win.setSkipTaskbar(true)
    const kind = this.kindOf(win.webContents)
    if (kind && WINDOW_SPECS[kind].decorated) return
    // Above every app window, but below system menus and the dialogs that ask for permissions.
    win.setAlwaysOnTop(true, "modal-panel")
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    win.setHiddenInMissionControl(this.stealth)
  }

  /** Where a child window belongs relative to the toolbar. The toolbar is kept where the panel fits (settle). */
  private positionFor(kind: WindowKind): Point {
    const main = this.get("main")
    const spec = WINDOW_SPECS[kind]
    const area = main ? screen.getDisplayMatching(main.getBounds()).workArea : screen.getPrimaryDisplay().workArea
    if (!main || kind === "main") return centeredToolbar(spec, area, MAIN_TOP_MARGIN)
    const size = this.get(kind)?.getBounds() ?? { width: spec.width, height: kind === "chat" ? this.panelHeight() : spec.height }
    if (spec.decorated) {
      // First placement of a normal window: centered on the toolbar's display.
      return {
        x: Math.round(area.x + (area.width - size.width) / 2),
        y: Math.round(area.y + (area.height - size.height) / 2)
      }
    }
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

  private layoutChildren(): void {
    for (const kind of KINDS) {
      if (kind === "main" || WINDOW_SPECS[kind].decorated) continue
      const win = this.get(kind)
      if (win && win.isVisible()) {
        const pos = this.positionFor(kind)
        const b = win.getBounds()
        if (b.x !== pos.x || b.y !== pos.y) win.setPosition(pos.x, pos.y)
      }
    }
  }

  private emitState(): void {
    this.emit("state", this.state())
  }
}

interface ShowOptions {
  /** Shown by the app on its own (an auto-answer): never un-hides the set. */
  background?: boolean
  /** The user asked to type: focus the window and its answer box. */
  focusInput?: boolean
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

export type { Rectangle }
