import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { MeetingStore } from "../src/main/services/meetings"
import type { Meeting } from "../src/shared/types"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const meeting = (id: string, startTime: number): Meeting => ({
  id,
  title: "Weekly sync",
  startTime,
  endTime: startTime + 60_000,
  duration: 60_000,
  transcript: [],
  fullTranscriptText: "",
  createdAt: startTime,
  updatedAt: startTime
})

describe("the meetings file", () => {
  it("is one JSON array, newest first, that only the user can read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-meetings-"))
    dirs.push(dir)
    const file = path.join(dir, "shell", "meetings.json")
    const store = new MeetingStore(file)
    store.save(meeting("older", 1_000))
    store.save(meeting("newer", 2_000))

    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Meeting[]
    expect(saved.map((m) => m.id)).toEqual(["newer", "older"])
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
  })
})
