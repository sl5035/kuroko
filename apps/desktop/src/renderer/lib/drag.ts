import { useRef } from "react"
import { api } from "@/lib/api"

/** Movement up to this many points is a click, not a drag. */
const DRAG_THRESHOLD = 2
const INTERACTIVE = "button, select, input, textarea, a, label"

/**
 * Drag handlers for the toolbar and the panel's header: the toolbar moves and the panel follows in the same step.
 * Each pointer move is a one-way message, so nothing waits on a reply. Double-clicking empty space re-centres it.
 */
export function useWindowDrag() {
  const start = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const end = (e: React.PointerEvent<HTMLElement>) => {
    if (!start.current) return
    start.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    api.send("windows:drag", { phase: "end" })
  }
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest(INTERACTIVE)) return
      e.currentTarget.setPointerCapture(e.pointerId)
      start.current = { x: e.screenX, y: e.screenY, moved: false }
      api.send("windows:drag", { phase: "start" })
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const s = start.current
      if (!s) return
      const dx = e.screenX - s.x
      const dy = e.screenY - s.y
      if (!s.moved && Math.hypot(dx, dy) <= DRAG_THRESHOLD) return
      s.moved = true
      api.send("windows:drag", { phase: "move", dx, dy })
    },
    onPointerUp: end,
    onPointerCancel: end,
    onDoubleClick: (e: React.MouseEvent<HTMLElement>) => {
      if (!(e.target as HTMLElement).closest(INTERACTIVE)) void api.invoke("windows:center-toolbar")
    }
  }
}
