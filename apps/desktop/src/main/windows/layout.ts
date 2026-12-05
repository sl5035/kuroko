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

/** Like Math.min(Math.max()), but when `min` exceeds `max` the lower edge wins, so the top or left stays visible. */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}
