import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { CAPTURE_HIDING_SWITCH, captureHidingInWords, LOGIN_SWITCH, loginItemInWords, loginSwitch } from "../src/renderer/lib/general"
import type { LoginItemState } from "../src/shared/types"

/** Words that promise what macOS does not give: that nobody can see Kuroko, or that it was made sure of. */
const PROMISES = /invisib|undetect|verif|nobody can|no one can|can't be seen|cannot be seen/i
/** Every form of "hide": the switch asks macOS, and what captures with ScreenCaptureKit still sees the windows. */
const HIDING = /\bhid(e|es|den|ing)\b/i

describe("the switch that asks macOS to leave Kuroko out of screen captures", () => {
  // Pinned whole: a change of these words is a change of this test.
  it("is labelled, and says what it does on and off, in these words", () => {
    expect(CAPTURE_HIDING_SWITCH).toBe("Ask macOS to leave Kuroko out of screen captures")
    expect(captureHidingInWords(true)).toBe(
      "On: Kuroko asks macOS to leave its windows out of screenshots, screen recordings and screen sharing. An app that captures the screen with Apple's ScreenCaptureKit still captures them, and Kuroko can't tell which apps do: don't count on the others in a call not seeing Kuroko."
    )
    expect(captureHidingInWords(false)).toBe(
      "Off: Kuroko's windows show in screenshots, screen recordings and screen sharing like any other window."
    )
  })

  it("says while it is on that an app capturing with ScreenCaptureKit still captures the windows", () => {
    expect(captureHidingInWords(true)).toContain("ScreenCaptureKit")
  })

  it("promises nothing macOS does not give, and never says that Kuroko is hidden", () => {
    for (const words of [CAPTURE_HIDING_SWITCH, captureHidingInWords(true), captureHidingInWords(false)]) {
      expect(words).not.toMatch(PROMISES)
      expect(words).not.toMatch(HIDING)
    }
    // The name a report gave the control would be refused as its label.
    expect("Hide Kuroko from screen sharing").toMatch(HIDING)
  })
})

/** Everything macOS can say of the login item, and what a run from the source tree says in its place. */
const LOGIN_ITEM_STATES: LoginItemState[] = ["enabled", "not-registered", "requires-approval", "not-found", "not-packaged"]

describe("the switch that asks macOS to start Kuroko at login", () => {
  it("says where to allow Kuroko while macOS waits for the user", () => {
    for (const place of ["System Settings", "General", "Login Items & Extensions"]) {
      expect(loginItemInWords("requires-approval")).toContain(place)
    }
  })

  it("says where to look when macOS could not find Kuroko's login item", () => {
    for (const place of ["System Settings", "Login Items & Extensions"]) expect(loginItemInWords("not-found")).toContain(place)
  })

  // An item that waits for the user's approval is one the switch asked for: it shows on, and the words say where to allow it.
  it("is on while macOS starts Kuroko at login or waits for the user to allow it, and can be flipped in the installed app alone", () => {
    expect(Object.fromEntries(LOGIN_ITEM_STATES.map((state) => [state, loginSwitch(state)]))).toEqual({
      enabled: { on: true, enabled: true },
      "not-registered": { on: false, enabled: true },
      "requires-approval": { on: true, enabled: true },
      "not-found": { on: false, enabled: true },
      "not-packaged": { on: false, enabled: false }
    })
  })

  it("says something of its own for each state of the login item", () => {
    expect(new Set(LOGIN_ITEM_STATES.map(loginItemInWords)).size).toBe(LOGIN_ITEM_STATES.length)
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of General's texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      CAPTURE_HIDING_SWITCH,
      captureHidingInWords(true),
      captureHidingInWords(false),
      LOGIN_SWITCH,
      ...LOGIN_ITEM_STATES.map(loginItemInWords),
      // Written in the section itself.
      "General",
      "Screen capture",
      "Start at login",
      "Kuroko couldn't change that. Try again."
    ]

    for (const text of told) expect(listed).toContain(text)
  })
})
