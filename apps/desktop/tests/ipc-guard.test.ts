import { describe, expect, it } from "vitest"
import { dragStep, heardText, panelLayout, rendererSettingsPatch, trustedFrame } from "../src/main/bridge/guard"

describe("IPC boundaries", () => {
  it("refuses subframes, missing frames and unowned renderers", () => {
    const main = {}
    expect(trustedFrame(true, main, main)).toBe(true)
    expect(trustedFrame(false, main, main)).toBe(false)
    expect(trustedFrame(true, {}, main)).toBe(false)
    expect(trustedFrame(true, null, null)).toBe(false)
  })
  // Through this channel a window could once turn off hiding from screen capture, add a login item, take a key
  // from every other app and replace the instructions the model is given.
  it("lets a window change the settings it has a control for, and drops every other key", () => {
    expect(
      rendererSettingsPatch({
        audioSource: "system",
        audioDeviceId: "usb-microphone",
        autoAnswer: "questions",
        stealth: false,
        autoLaunch: true,
        shortcuts: { chat: "CommandOrControl+C" },
        prompts: [{ id: "default", title: "Planted", content: "Planted instructions." }],
        activePromptId: "default",
        ownKey: { baseUrl: "https://example.invalid" },
        unexpected: true
      })
    ).toEqual({ audioSource: "system", audioDeviceId: "usb-microphone", autoAnswer: "questions" })
    expect(rendererSettingsPatch({ stealth: false })).toEqual({})
  })
  it("rejects malformed patch containers", () => {
    for (const input of [null, false, "text", []]) expect(() => rendererSettingsPatch(input)).toThrow()
  })
  it("refuses a value its setting cannot hold, before it can be saved", () => {
    for (const patch of [
      { audioSource: "everything" },
      { audioSource: 42 },
      { audioDeviceId: 7 },
      { audioDeviceId: "x".repeat(257) },
      { autoAnswer: "always" },
      { autoAnswer: true }
    ]) {
      expect(() => rendererSettingsPatch(patch)).toThrow(`Invalid ${Object.keys(patch)[0]}: expected `)
    }
    expect(rendererSettingsPatch({ audioDeviceId: "", autoAnswer: "off" })).toEqual({ audioDeviceId: "", autoAnswer: "off" })
  })
  it("accepts only well-formed drag steps", () => {
    expect(dragStep({ phase: "start" })).toEqual({ phase: "start" })
    expect(dragStep({ phase: "move", dx: 12.5, dy: -40 })).toEqual({ phase: "move", dx: 12.5, dy: -40 })
    expect(dragStep({ phase: "end", extra: "ignored" })).toEqual({ phase: "end" })
    for (const input of [
      null,
      "move",
      { phase: "jump" },
      { phase: "move", dx: "1", dy: 0 },
      { phase: "move", dx: 1 },
      { phase: "move", dx: Number.NaN, dy: 0 },
      { phase: "move", dx: 1e9, dy: 0 }
    ]) {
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
    for (const input of [
      null,
      { expanded: "yes", readyHeight: 100 },
      { expanded: true },
      { expanded: false, readyHeight: Number.NaN },
      { expanded: false, readyHeight: 12 },
      { expanded: false, readyHeight: 5000 }
    ]) {
      expect(panelLayout(input)).toBeNull()
    }
  })
})
