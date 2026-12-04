import { describe, expect, it } from "vitest"
import { dragStep, heardText, panelLayout, rendererSettingsPatch, trustedFrame } from "../electron/ipc/guard"

describe("IPC boundaries", () => {
  it("refuses subframes, missing frames and unowned renderers", () => {
    const main = {}
    expect(trustedFrame(true, main, main)).toBe(true)
    expect(trustedFrame(false, main, main)).toBe(false)
    expect(trustedFrame(true, {}, main)).toBe(false)
    expect(trustedFrame(true, null, null)).toBe(false)
  })
  it("preserves user preferences without allowing credential or device replacement", () => {
    expect(rendererSettingsPatch({ outputLanguage: "ru", suggestions: false, cloud: { token: "attacker" },
      deviceId: "replacement", ownKey: { baseUrl: "https://example.invalid" }, unexpected: true }))
      .toEqual({ outputLanguage: "ru", suggestions: false })
  })
  it("rejects malformed patch containers", () => {
    for (const input of [null, false, "text", []]) expect(() => rendererSettingsPatch(input)).toThrow()
  })
  it("rejects non-boolean native preferences before they can be saved", () => {
    for (const key of ["autoLaunch", "stealth", "suggestions"]) {
      expect(() => rendererSettingsPatch({ [key]: "yes" })).toThrow("expected a boolean")
    }
    expect(rendererSettingsPatch({ autoLaunch: false })).toEqual({ autoLaunch: false })
  })
  it("accepts only well-formed drag steps", () => {
    expect(dragStep({ phase: "start" })).toEqual({ phase: "start" })
    expect(dragStep({ phase: "move", dx: 12.5, dy: -40 })).toEqual({ phase: "move", dx: 12.5, dy: -40 })
    expect(dragStep({ phase: "end", extra: "ignored" })).toEqual({ phase: "end" })
    for (const input of [null, "move", { phase: "jump" }, { phase: "move", dx: "1", dy: 0 }, { phase: "move", dx: 1 },
      { phase: "move", dx: Number.NaN, dy: 0 }, { phase: "move", dx: 1e9, dy: 0 }]) {
      expect(dragStep(input)).toBeNull()
    }
  })
  it("accepts heard words to answer as any non-empty text, however long the row", () => {
    expect(heardText("  How would you scale it?  ")).toBe("How would you scale it?")
    expect(heardText("x".repeat(20_000))).toHaveLength(20_000)
    for (const input of [null, 42, "", "   "]) expect(heardText(input)).toBeNull()
  })
  it("accepts only a sane panel layout", () => {
    expect(panelLayout({ expanded: true, readyHeight: 108.4 })).toEqual({ expanded: true, readyHeight: 109 })
    expect(panelLayout({ expanded: false, readyHeight: 60 })).toEqual({ expanded: false, readyHeight: 60 })
    for (const input of [null, { expanded: "yes", readyHeight: 100 }, { expanded: true }, { expanded: false, readyHeight: Number.NaN },
      { expanded: false, readyHeight: 12 }, { expanded: false, readyHeight: 5000 }]) {
      expect(panelLayout(input)).toBeNull()
    }
  })
})
