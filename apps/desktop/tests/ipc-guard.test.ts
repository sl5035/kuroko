import { describe, expect, it } from "vitest"
import {
  dragStep,
  meetingOptions,
  panelLayout,
  questionAsked,
  rendererSettingsPatch,
  settingsSection,
  settingsWindowOnly,
  setupLink,
  setupWindowOnly,
  sourceRef,
  trustedFrame,
  userWindowOnly
} from "../src/main/bridge/guard"
import { SETUP_LINKS } from "../src/shared/setup"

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
      rendererSettingsPatch(
        {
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
        },
        "chat"
      )
    ).toEqual({ audioSource: "system", audioDeviceId: "usb-microphone" })
    expect(rendererSettingsPatch({ stealth: false }, "chat")).toEqual({})
  })
  // Only the user opens the settings window, and it shows no model's output.
  it("lets the settings window also change hiding from screen capture and starting at login, and no other window", () => {
    expect(rendererSettingsPatch({ stealth: false, autoLaunch: true, audioSource: "system", unexpected: true }, "settings")).toEqual({
      stealth: false,
      autoLaunch: true,
      audioSource: "system"
    })
    for (const sender of ["chat", "main", null] as const) {
      expect(rendererSettingsPatch({ stealth: false, autoLaunch: true }, sender)).toEqual({})
      // Dropped before it is read, as anything else the sender may not change.
      expect(rendererSettingsPatch({ stealth: "no", autoLaunch: 1 }, sender)).toEqual({})
    }
  })
  // The microphones' names are told the window only the user opens, which shows no model's output.
  it("lets a request that answers the settings window alone come from the settings window, and from no other", () => {
    expect(() => settingsWindowOnly("settings", "microphones:list")).not.toThrow()
    for (const sender of ["chat", "main", null] as const) {
      expect(() => settingsWindowOnly(sender, "microphones:list")).toThrow("microphones:list answers the settings window alone")
    }
  })
  // Each of the guide's own requests is a press of the user's there: one opens the microphone, one has macOS show a prompt.
  it("lets a request that answers the setup guide alone come from the setup guide, and from no other", () => {
    expect(() => setupWindowOnly("setup", "setup:sound-check")).not.toThrow()
    for (const sender of ["settings", "chat", "main", null] as const) {
      expect(() => setupWindowOnly(sender, "setup:sound-check")).toThrow("setup:sound-check answers the setup guide alone")
    }
  })
  // Neither shows a model's output, and each has a row that records a shortcut and a button that asks for the microphone.
  it("lets a request that answers the settings window and the setup guide come from either, and from no other", () => {
    for (const sender of ["settings", "setup"] as const) expect(() => userWindowOnly(sender, "shortcuts:record")).not.toThrow()
    for (const sender of ["chat", "main", null] as const) {
      expect(() => userWindowOnly(sender, "shortcuts:record")).toThrow(
        "shortcuts:record answers the settings window and the setup guide alone"
      )
    }
  })
  it("lets the setup guide set a shortcut's keys with what every window may change, and nothing else", () => {
    expect(rendererSettingsPatch({ shortcuts: { toggleAll: "Control+Alt+H", chat: "" }, audioSource: "system" }, "setup")).toEqual({
      shortcuts: { toggleAll: "Control+Alt+H", chat: "" },
      audioSource: "system"
    })
    // It has no switch for either, and is marked finished by its own request alone.
    expect(rendererSettingsPatch({ stealth: false, autoLaunch: true, setupFinished: true }, "setup")).toEqual({})
    expect(() => rendererSettingsPatch({ shortcuts: { toggleAll: "K" } }, "setup")).toThrow(
      "Invalid shortcuts: expected each a shortcut's keys or nothing, by action"
    )
  })
  // No window marks the guide finished through its settings: the settings window may not either.
  it("lets no window change whether the setup guide was finished", () => {
    for (const sender of ["settings", "setup", "chat", "main", null] as const) {
      expect(rendererSettingsPatch({ setupFinished: true }, sender)).toEqual({})
    }
  })
  it("rejects malformed patch containers", () => {
    for (const sender of ["settings", "setup", "chat", "main", null] as const) {
      for (const input of [null, false, "text", []]) expect(() => rendererSettingsPatch(input, sender)).toThrow()
    }
  })
  it("refuses a value its setting cannot hold, before it can be saved", () => {
    for (const patch of [{ audioSource: "everything" }, { audioSource: 42 }, { audioDeviceId: 7 }, { audioDeviceId: "x".repeat(257) }]) {
      expect(() => rendererSettingsPatch(patch, "chat")).toThrow(`Invalid ${Object.keys(patch)[0]}: expected `)
    }
    expect(rendererSettingsPatch({ audioDeviceId: "" }, "chat")).toEqual({ audioDeviceId: "" })
    expect(() => rendererSettingsPatch({ stealth: "no" }, "settings")).toThrow("Invalid stealth: expected true or false")
    expect(() => rendererSettingsPatch({ autoLaunch: 1 }, "settings")).toThrow("Invalid autoLaunch: expected true or false")
  })
  // A shortcut takes its keys from every other app while Kuroko runs: only a window that shows no model's output may bind one.
  it("lets the settings window set a shortcut's keys or clear them, by action, and neither the toolbar nor the panel", () => {
    expect(rendererSettingsPatch({ shortcuts: { toggleAll: "Control+Alt+K" } }, "settings")).toEqual({
      shortcuts: { toggleAll: "Control+Alt+K" }
    })
    expect(rendererSettingsPatch({ shortcuts: { toggleAll: "Control+Alt+K", chat: "" } }, "settings")).toEqual({
      shortcuts: { toggleAll: "Control+Alt+K", chat: "" }
    })
    for (const sender of ["chat", "main", null] as const) {
      expect(rendererSettingsPatch({ shortcuts: { toggleAll: "Control+Alt+K" } }, sender)).toEqual({})
      expect(rendererSettingsPatch({ shortcuts: { toggleAll: "K" } }, sender)).toEqual({})
    }
  })
  it("refuses the settings window shortcuts that are not each an action's keys or nothing", () => {
    for (const shortcuts of [
      { toggleAll: "K" },
      { unknownAction: "Control+Alt+K" },
      { constructor: "Control+Alt+K" },
      JSON.parse('{ "__proto__": "Control+Alt+K" }') as unknown,
      { toggleAll: 7 },
      { toggleAll: null },
      { toggleAll: ["Control+Alt+K"] },
      { toggleAll: "Control+Alt+K", chat: "Cmd+J" },
      7,
      "Control+Alt+K",
      ["Control+Alt+K"],
      null
    ]) {
      expect(() => rendererSettingsPatch({ shortcuts }, "settings")).toThrow(
        "Invalid shortcuts: expected each a shortcut's keys or nothing, by action"
      )
    }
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
  // The protocol's own limits, which the core holds a question to as well: 2,000 characters, and not none.
  it("accepts a question about the screen as the text the core would take, and nothing else", () => {
    expect(questionAsked("What does this error mean?")).toBe("What does this error mean?")
    expect(questionAsked("x".repeat(2_000))).toHaveLength(2_000)
    for (const input of [null, undefined, 42, "", "x".repeat(2_001), ["What?"], { question: "What?" }]) {
      expect(questionAsked(input)).toBeNull()
    }
  })
  // A start names the calendar event a cue was clicked for only as the core would take one: its own schema, limits and all.
  it("accepts a meeting's start as a choice of keeping it, with a calendar event the core would take, and keeps nothing else", () => {
    const event = { accountId: "acct-google", eventId: "evt-made-up-1" }
    expect(meetingOptions({ keep: true })).toStrictEqual({ keep: true })
    expect(meetingOptions({ keep: true, event: undefined })).toStrictEqual({ keep: true })
    expect(meetingOptions({ keep: false, event, continues: "another-meeting", source: "transcript" })).toStrictEqual({ keep: false, event })
    const longest = { accountId: "a".repeat(100), eventId: "e".repeat(1_024) }
    expect(meetingOptions({ keep: true, event: longest })).toStrictEqual({ keep: true, event: longest })
    for (const refused of [
      null,
      "evt-made-up-1",
      [event],
      { accountId: "acct-google" },
      { eventId: "evt-made-up-1" },
      { ...event, title: "Planted title" },
      { accountId: "acct-google", eventId: "" },
      { accountId: "", eventId: "evt-made-up-1" },
      { accountId: "acct-google", eventId: "e".repeat(1_025) },
      { accountId: "a".repeat(101), eventId: "evt-made-up-1" },
      { accountId: "acct-google", eventId: 1 }
    ]) {
      expect(meetingOptions({ keep: true, event: refused })).toBeNull()
    }
  })
  // A window names a source by the answer and the number it is cited under. An address is never part of it.
  it("accepts a source to open as an answer's id and a whole number from 1, and keeps nothing else a window sends", () => {
    expect(sourceRef({ answerId: "a1", n: 2 })).toEqual({ answerId: "a1", n: 2 })
    expect(sourceRef({ answerId: "a1", n: 2, url: "https://planted.invalid/" })).toEqual({ answerId: "a1", n: 2 })
    for (const input of [
      null,
      undefined,
      "a1",
      "https://planted.invalid/",
      { answerId: "a1" },
      { n: 1 },
      { answerId: 7, n: 1 },
      { answerId: "a1", n: "1" },
      { answerId: "a1", n: 0 },
      { answerId: "a1", n: -1 },
      { answerId: "a1", n: 1.5 },
      { answerId: "a1", n: Number.NaN }
    ]) {
      expect(sourceRef(input)).toBeNull()
    }
  })
  it("accepts the section of the settings a key is added in, and takes anything else for no section named", () => {
    expect(settingsSection("keys")).toBe("keys")
    for (const input of [undefined, null, "", "Keys", "diagnostics", "keys ", ["keys"], { section: "keys" }, 0]) {
      expect(settingsSection(input)).toBeNull()
    }
  })
  // The shell holds the addresses: a window that named one could have any page opened, or any app an address starts.
  it("accepts a page of the setup guide by its name, and never an address", () => {
    for (const link of SETUP_LINKS) expect(setupLink(link)).toBe(link)
    for (const input of [
      undefined,
      null,
      "",
      "slack",
      "Slack-App",
      "https://api.slack.com/apps",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
      "file:///Applications/Calculator.app",
      "constructor",
      ["slack-app"],
      { link: "slack-app" },
      0
    ]) {
      expect(setupLink(input)).toBeNull()
    }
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
