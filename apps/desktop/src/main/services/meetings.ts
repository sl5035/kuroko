import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import type { Meeting } from "../../shared/types"

/**
 * Meetings persisted as one JSON array, newest first.
 * Events: "changed"
 */
export class MeetingStore extends EventEmitter {
  private cache: Meeting[] | null = null

  constructor(private readonly file: string) {
    super()
  }

  save(meeting: Meeting): void {
    const all = this.all()
    const index = all.findIndex((m) => m.id === meeting.id)
    const stamped = { ...meeting, updatedAt: Date.now() }
    if (index >= 0) all[index] = stamped
    else all.unshift(stamped)
    all.sort((a, b) => b.startTime - a.startTime)
    this.persist(all)
  }

  private all(): Meeting[] {
    if (this.cache) return this.cache
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"))
        this.cache = Array.isArray(parsed) ? parsed : []
      } else {
        this.cache = []
      }
    } catch (err) {
      console.error("[meetings] failed to read store:", err)
      this.cache = []
    }
    return this.cache
  }

  private persist(all: Meeting[]): void {
    this.cache = all
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[meetings] failed to write store:", err)
    }
    this.emit("changed")
  }
}
