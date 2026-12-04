import fs from "node:fs"
import path from "node:path"
import type { Point } from "./layout"

/** Where the toolbar was last put (its top centre), kept apart from settings so a drag never changes settings. */
export interface Placements {
  load(): Point | null
  save(position: Point): void
}

export class PlacementStore implements Placements {
  constructor(private readonly file: string) {}

  load(): Point | null {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, "utf8")
    } catch {
      // No file yet: first launch, or the user deleted it.
      return null
    }
    try {
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== "object") return null
      const { x, y } = value as Record<string, unknown>
      return isCoordinate(x) && isCoordinate(y) ? { x, y } : null
    } catch {
      console.warn(`[windows] ignoring unreadable ${path.basename(this.file)}`)
      return null
    }
  }

  save(position: Point): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ x: Math.round(position.x), y: Math.round(position.y) }), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.warn(`[windows] could not save the toolbar position: ${(err as Error).message}`)
    }
  }
}

function isCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 100_000
}
