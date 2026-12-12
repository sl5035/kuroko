import type { WindowKind } from "../../shared/types"

export interface WindowSpec {
  width: number
  height: number
  minWidth: number
  minHeight: number
  maxWidth: number
  maxHeight: number
  /** Can the user resize it by dragging the edge? */
  resizable: boolean
  /** Can receive keyboard focus (and be activated by a click). */
  focusable: boolean
}

/** One place for every window's dimensions. The renderer asks to be fitted within these. */
export const WINDOW_SPECS: Record<WindowKind, WindowSpec> = {
  // The toolbar is shown without being activated (WindowManager), so showing it never takes focus from the meeting app.
  main: {
    width: 360,
    height: 44,
    minWidth: 120,
    minHeight: 32,
    maxWidth: 900,
    // The pill, the menu of a meeting's calendar events and a notice under it: 4 + 40 + 4 + 120 + 28 + 4. Taller is cut off unseen.
    maxHeight: 200,
    resizable: false,
    focusable: false
  },
  // The attached panel: answers and live transcript as tabs, directly under the toolbar. 600 px of panel inside the
  // 4 px transparent margin each window keeps round its surface; only its height changes (see READY_HEIGHT).
  chat: {
    width: 608,
    height: 460,
    minWidth: 608,
    minHeight: 220,
    maxWidth: 608,
    maxHeight: 800,
    resizable: true,
    focusable: true
  },
  // An ordinary window that the user sizes: never too narrow for the sidebar beside a section, nor wider than one fills.
  settings: {
    width: 760,
    height: 520,
    minWidth: 600,
    minHeight: 400,
    maxWidth: 1200,
    maxHeight: 900,
    resizable: true,
    focusable: true
  },
  // An ordinary window as well, narrow enough to stand beside the browser its steps send the user to.
  setup: {
    width: 600,
    height: 720,
    minWidth: 520,
    minHeight: 480,
    maxWidth: 760,
    maxHeight: 1100,
    resizable: true,
    focusable: true
  }
}

/** What fills an ordinary window behind its page: the interface's surface colour, opaque, as nothing shows through it. */
export const SETTINGS_BACKGROUND = "#101114"

/** How far the setup guide first stands from the edges of its screen's work area. */
export const SETUP_MARGIN = 24

/** The panel's height before it has measured its composer. */
export const READY_HEIGHT = 108
/** The panel tucks under the toolbar: each window has a 4 px transparent margin, so this leaves a 6 px gap. */
export const PANEL_OVERLAP = 2
export const MAIN_TOP_MARGIN = 40
export const MOVE_STEP = 48
