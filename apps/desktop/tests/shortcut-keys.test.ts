import { describe, expect, it } from "vitest"
import { isShortcut } from "../src/shared/shortcuts"

describe("a shortcut the settings window may set", () => {
  it("is one to four modifiers in the order macOS shows them, each once, then one key the recorder can write", () => {
    for (const keys of [
      "Control+Alt+K",
      "Shift+CommandOrControl+Space",
      "Alt+F12",
      "CommandOrControl+,",
      "Control+num5",
      "Control+Alt+Shift+CommandOrControl+PageDown"
    ]) {
      expect(isShortcut(keys), keys).toBe(true)
    }
  })

  // Shift with a key types a capital in every app, and the others are forms the recorder never writes.
  it("is not a key alone or with Shift alone, modifiers alone, out of order or twice, nor a key the recorder never writes", () => {
    for (const keys of [
      "K",
      "Shift+K",
      "CommandOrControl",
      "CommandOrControl+Shift",
      "Shift+Control+K",
      "Control+Control+K",
      "Cmd+K",
      "CommandOrControl+Plus",
      "CommandOrControl+F25",
      "CommandOrControl+k",
      ""
    ]) {
      expect(isShortcut(keys), keys).toBe(false)
    }
  })

  it("ends in a letter, a digit, F1 to F24, an arrow, a named key, a key of the keypad or a mark, as Electron names it", () => {
    for (const key of [
      ..."AZ09",
      "F1",
      "F24",
      "Up",
      "Down",
      "Left",
      "Right",
      "Space",
      "Enter",
      "Tab",
      "Backspace",
      "Delete",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "num0",
      "num9",
      ...",./;'[]\\`=-"
    ]) {
      expect(isShortcut(`Control+${key}`), key).toBe(true)
    }
    for (const key of ["F0", "F25", "num10", "Esc", "Escape", "Return", "Plus", "a"]) {
      expect(isShortcut(`Control+${key}`), key).toBe(false)
    }
  })

  it("takes Shift beside another modifier", () => {
    expect(isShortcut("Shift+CommandOrControl+K")).toBe(true)
    expect(isShortcut("Alt+Shift+K")).toBe(true)
  })

  // Electron's examples put ⌘ first; the recorder writes the order macOS shows, and a window sends nothing else.
  it("is not the modifiers in another order, ⌘ first among them", () => {
    for (const keys of ["CommandOrControl+Shift+Space", "CommandOrControl+Alt+K", "Alt+Control+K"]) {
      expect(isShortcut(keys), keys).toBe(false)
    }
  })

  it("is not a form with a space, a key named twice, or no key after its last modifier", () => {
    for (const keys of ["Control+Alt+K ", " Control+Alt+K", "Control + K", "Control+K+K", "Control+", "Control++", "+K"]) {
      expect(isShortcut(keys), keys).toBe(false)
    }
  })
})
