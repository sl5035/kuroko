import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const PAGE = path.resolve(import.meta.dirname, "../../../../docs/checks/key-terms.md")
const SOURCE = path.resolve(import.meta.dirname, "../../src")

const source = (file: string): string => fs.readFileSync(path.join(SOURCE, file), "utf8")
/** Whether the code writes a line of the log by that name. */
const logs = (code: string, event: string): boolean => new RegExp(`logger\\.\\w+\\(\\s*[^,]+,\\s*"${event}"`).test(code)

describe("the script to read aloud for the check of key terms", () => {
  // The check counts the names heard right out of 30, so the script has to say ten names three times each.
  it("has places for ten names, and says each three times", () => {
    const page = fs.readFileSync(PAGE, "utf8")
    const said = page.match(/\[name \d+\]/g) ?? []
    const places = Array.from({ length: 10 }, (_value, index) => `[name ${index + 1}]`)
    const times = (place: string): number => said.filter((one) => one === place).length

    expect([...new Set(said)].sort()).toEqual([...places].sort())
    expect(places.map(times)).toEqual([3, 3, 3, 3, 3, 3, 3, 3, 3, 3])
    expect(said).toHaveLength(30)
    expect(page).toContain("holds 30 names")
  })
})

describe("the page of the check of key terms", () => {
  // A sign of a list the provider did not take that the page calls by another name is a run counted that should not be.
  it("names the log lines by the names the code gives them", () => {
    const page = fs.readFileSync(PAGE, "utf8")
    const written = {
      "live/session.ts": ["keyterms_given", "keyterms_dropped", "paused"],
      "live/stt/deepgram.ts": ["keyterms_taken", "keyterms_refused", "provider_error"]
    }

    for (const [file, events] of Object.entries(written)) {
      const code = source(file)
      expect(events.filter((event) => !page.includes(`\`${event}\``))).toEqual([])
      expect(events.filter((event) => !logs(code, event))).toEqual([])
    }
    // What the page reads beside an event's name: the reason a session was paused for, and the one field of Deepgram's error.
    expect(page).toContain("`stt_failed`")
    expect(source("live/session.ts")).toContain(`"stt_failed"`)
    expect(page).toContain("`configuring: true`")
    expect(source("live/stt/deepgram.ts")).toContain("configuring:")
  })
})
