import path from "node:path"
import { describe, expect, it } from "vitest"
import { chipOfLiveMeeting, saysPaused } from "../src/renderer/lib/suggestions"
import { interfaceSource, shellSource, type SourceFile } from "./shellSource"

const CHIP = { answerId: "a1", meetingId: "m1", heard: "Who owns the billing migration now?" }

describe("the chip a window draws", () => {
  it("is the core's chip while its meeting is the one that is live", () => {
    expect(chipOfLiveMeeting(CHIP, "m1")).toBe(CHIP)
  })

  // A window can hear of a chip a moment before its meeting ends, and the meeting a window shows is live a moment after the core's.
  it("is none for another meeting, none while no meeting is live, and none while the core shows none", () => {
    expect(chipOfLiveMeeting(CHIP, "m2")).toBeNull()
    expect(chipOfLiveMeeting(CHIP, null)).toBeNull()
    expect(chipOfLiveMeeting(null, "m1")).toBeNull()
  })
})

describe("the toolbar's word that suggestions are paused", () => {
  it.each(["live", "paused", "starting", "finishing"] as const)("shows while the meeting is %s and the core says they are", (state) => {
    expect(saysPaused({ state }, true)).toBe(true)
  })

  // With the switch off the core says that they are not, so the word never shows then.
  it("never shows while no meeting is in session, whatever the core says, nor while the core says they are not paused", () => {
    expect(saysPaused({ state: "idle" }, true)).toBe(false)
    expect(saysPaused({ state: "idle" }, false)).toBe(false)
    expect(saysPaused({ state: "live" }, false)).toBe(false)
  })
})

/** The chip's own code in the interface: what draws it, what it is, and what follows it and opens it. */
const CHIP_CODE = [
  path.join("src", "renderer", "windows", "PanelSuggestion.tsx"),
  path.join("src", "renderer", "lib", "suggestions.ts"),
  path.join("src", "renderer", "lib", "answers.ts")
]
/** What carries the chip from the core to the windows, and opens it. */
const RELAY = path.join("src", "main", "bridge", "core.ts")

/** What would take the focus or bring a window up, each with a line of code that does. */
const FOCUS_TAKEN: Array<[what: string, pattern: RegExp, example: string]> = [
  ["a call for the focus", /\bfocus\(/, "inputRef.current?.focus()"],
  ["an element that takes the focus as it is drawn", /\bautoFocus\b/, "<input autoFocus />"],
  ["the panel shown", /panel:show/, 'api.invoke("panel:show", "answers")'],
  ["the panel shown or hidden", /panel:toggle/, 'api.invoke("panel:toggle", "answers")'],
  ["a window shown, hidden or moved", /windows:/, 'api.invoke("windows:show-settings")']
]

/** What would make a sound or ask for the user's attention, each with a line of code that does. */
const ATTENTION_ASKED: Array<[what: string, pattern: RegExp, example: string]> = [
  ["a sound played", /new Audio\b/, 'new Audio("chime.mp3")'],
  ["a sound or a video started", /\.play\(/, "void sound.play()"],
  ["the system's alert sound", /\bbeep\b/, "shell.beep()"],
  ["a notification of the system's", /\bNotification\b/, 'new Notification("Answer ready")'],
  ["a badge on the Dock", /\bsetBadge/, 'app.dock.setBadge("1")'],
  ["the Dock's icon bouncing", /\bbounce\b/, 'app.dock.bounce("informational")'],
  ["a window's frame flashing", /\bflashFrame\b/, "win.flashFrame(true)"],
  ["a call for the user's attention", /\brequestUserAttention\b/, "NSApp.requestUserAttention(NSInformationalRequest)"]
]

function read(names: readonly string[], from: SourceFile[]): SourceFile[] {
  const files = from.filter(({ name }) => names.includes(name))
  // A file that was moved or renamed would be checked no more, and every test here would pass on nothing.
  expect(files.map(({ name }) => name).sort()).toEqual([...names].sort())
  return files
}

// A chip comes while the user talks with other people: it shows no window, takes no focus and makes no sound, whatever it says.
describe("the chip's code", () => {
  it.each(FOCUS_TAKEN)("never has %s", (_what, pattern) => {
    const taking = read(CHIP_CODE, interfaceSource())
      .filter(({ text }) => pattern.test(text))
      .map(({ name }) => name)

    expect(taking).toEqual([])
  })

  it.each(ATTENTION_ASKED)("never has %s, nor has what carries it", (_what, pattern) => {
    const asking = [...read(CHIP_CODE, interfaceSource()), ...read([RELAY], shellSource())]
      .filter(({ text }) => pattern.test(text))
      .map(({ name }) => name)

    expect(asking).toEqual([])
  })

  it.each([...FOCUS_TAKEN, ...ATTENTION_ASKED])("would be found if it had %s", (_what, pattern, example) => {
    expect(pattern.test(example)).toBe(true)
  })
})

/** The switch for suggestions, with its words on what turning it on sends. */
const SWITCH = path.join("src", "renderer", "windows", "SettingsMeetings.tsx")

// With suggestions on, a line of the other side goes to each of these before the user asks anything.
describe("the switch's words", () => {
  it.each(["the model that serves Classifying", "the embedding model", "the answer model", "the model that checks a line"])(
    "name %s",
    (model) => {
      const words = read([SWITCH], interfaceSource()).map(({ text }) => text)

      expect(words.join("\n")).toContain(model)
    }
  )
})
