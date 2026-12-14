export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export interface Rect extends Point, Size {}

/** Where the panel hangs: centred under the toolbar, tucked up by `overlap`. */
export function panelPosition(toolbar: Rect, panel: Size, overlap: number): Point {
  return { x: toolbar.x + Math.round((toolbar.width - panel.width) / 2), y: toolbar.y + toolbar.height - overlap }
}

/**
 * Clamp a toolbar position so the toolbar, and the panel under it when one is shown, stay inside `area`.
 * Moving them as one keeps the panel attached at the screen edges; when they can't fit, the top-left stays in view.
 */
export function clampToolbar(target: Point, toolbar: Size, panel: Size | null, overlap: number, area: Rect): Point {
  const panelOffset = panel ? Math.round((toolbar.width - panel.width) / 2) : 0
  const left = Math.min(0, panelOffset)
  const right = Math.max(toolbar.width, panelOffset + (panel?.width ?? 0))
  const height = panel ? toolbar.height - overlap + panel.height : toolbar.height
  return {
    x: Math.round(clamp(target.x, area.x - left, area.x + area.width - right)),
    y: Math.round(clamp(target.y, area.y, area.y + area.height - height))
  }
}

/** The toolbar's first spot on a display: centred, a little below the top of the work area. */
export function centeredToolbar(toolbar: Size, area: Rect, topMargin: number): Point {
  return { x: Math.round(area.x + (area.width - toolbar.width) / 2), y: area.y + topMargin }
}

/** An ordinary window's first spot on a display: the middle of its work area. */
export function centered(size: Size, area: Rect): Point {
  return { x: Math.round(area.x + (area.width - size.width) / 2), y: Math.round(area.y + (area.height - size.height) / 2) }
}

/**
 * The setup guide's first place on a display: against the right edge of its work area and in the middle of its height, `margin`
 * from the edges, and no larger than the work area leaves room for.
 */
export function besideRightEdge(size: Size, area: Rect, margin: number): Rect {
  const width = Math.min(size.width, area.width - 2 * margin)
  const height = Math.min(size.height, area.height - 2 * margin)
  return { x: area.x + area.width - margin - width, y: Math.round(area.y + (area.height - height) / 2), width, height }
}

/**
 * What of a work area lies left of a window that stands in it, where something of `size` fits there, else the whole area:
 * the settings window opens clear of the setup guide, which stays above it.
 */
export function leftOf(area: Rect, taken: Rect | null, size: Size): Rect {
  if (taken === null) return area
  const within = taken.x < area.x + area.width && taken.x + taken.width > area.x
  const width = taken.x - area.x
  return within && width >= size.width ? { ...area, width } : area
}

/** Like Math.min(Math.max()), but when `min` exceeds `max` the lower edge wins, so the top or left stays visible. */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}
