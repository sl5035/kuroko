import { describe, expect, it } from "vitest"
import { SourceNotices } from "../src/renderer/lib/notices"

function board() {
  const shown: Array<string | null> = []
  return { notices: new SourceNotices((message) => shown.push(message)), shown }
}

describe("capture notices", () => {
  it("keep the lost-system-audio warning when the mic recovers", () => {
    const { notices, shown } = board()
    notices.set("system", "Lost system audio.")
    notices.set("microphone", "The microphone isn't sending any sound.")
    notices.set("microphone", null)
    expect(shown.at(-1)).toBe("Lost system audio.")
  })

  it("show the mic's notice when it is the only one, and clear once both are fine", () => {
    const { notices, shown } = board()
    notices.set("microphone", "Lost the microphone.")
    expect(shown.at(-1)).toBe("Lost the microphone.")
    notices.set("system", null)
    expect(shown.at(-1)).toBe("Lost the microphone.")
    notices.set("microphone", null)
    expect(shown.at(-1)).toBeNull()
  })
})
