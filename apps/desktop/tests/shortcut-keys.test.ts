import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { isShortcut, shortcutLabel, shortcutOf, type PressedKeys } from "../src/shared/shortcuts"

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

/** The flags of the four modifiers, in the order macOS shows them: ⌃⌥⇧⌘. */
const FLAGS = ["ctrlKey", "altKey", "shiftKey", "metaKey"] as const

/** A press of a key's code with nothing held, or with the modifiers named. */
function press(code: string, ...held: Array<(typeof FLAGS)[number]>): PressedKeys {
  return {
    code,
    metaKey: held.includes("metaKey"),
    ctrlKey: held.includes("ctrlKey"),
    altKey: held.includes("altKey"),
    shiftKey: held.includes("shiftKey")
  }
}

const DIGITS = [..."0123456789"]
/** Every code the recorder writes a key for, written out here as KeyboardEvent names them. */
const RECORDED_CODES = [
  ...[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `Key${letter}`),
  ...DIGITS.map((digit) => `Digit${digit}`),
  ...Array.from({ length: 24 }, (_, index) => `F${index + 1}`),
  ...["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"],
  ...["Space", "Enter", "Tab", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown"],
  ...DIGITS.map((digit) => `Numpad${digit}`),
  ...["Comma", "Period", "Slash", "Semicolon", "Quote", "BracketLeft", "BracketRight", "Backslash", "Backquote", "Equal", "Minus"]
]

describe("what a press writes", () => {
  it("is the modifiers held and the key, in the order macOS shows them", () => {
    expect(shortcutOf(press("KeyK", "metaKey", "ctrlKey"))).toEqual({ shortcut: "Control+CommandOrControl+K" })
    expect(shortcutOf(press("KeyK", "metaKey", "shiftKey", "altKey", "ctrlKey"))).toEqual({
      shortcut: "Control+Alt+Shift+CommandOrControl+K"
    })
    expect(shortcutOf(press("KeyK", "ctrlKey"))).toEqual({ shortcut: "Control+K" })
    expect(shortcutOf(press("KeyK", "altKey"))).toEqual({ shortcut: "Alt+K" })
    expect(shortcutOf(press("KeyK", "metaKey", "shiftKey", "altKey"))).toEqual({ shortcut: "Alt+Shift+CommandOrControl+K" })
  })

  it("names the key as Electron does: an arrow, a mark, a key of the keypad, a function key, a digit, the space bar", () => {
    const written = ["ArrowUp", "Comma", "Numpad5", "F12", "Digit5", "Space"].map((code) => shortcutOf(press(code, "ctrlKey")))
    expect(written).toEqual(["Up", ",", "num5", "F12", "5", "Space"].map((key) => ({ shortcut: `Control+${key}` })))
  })

  it("is nothing yet while only modifiers are pressed, on either side", () => {
    for (const [code, flag] of [
      ["ControlLeft", "ctrlKey"],
      ["ControlRight", "ctrlKey"],
      ["AltLeft", "altKey"],
      ["AltRight", "altKey"],
      ["ShiftLeft", "shiftKey"],
      ["ShiftRight", "shiftKey"],
      ["MetaLeft", "metaKey"],
      ["MetaRight", "metaKey"]
    ] as const) {
      expect(shortcutOf(press(code, flag)), code).toEqual({ waiting: true })
    }
    expect(shortcutOf(press("ShiftLeft", "metaKey", "shiftKey"))).toEqual({ waiting: true })
  })

  it("ends the recording for Esc alone, and is a key Kuroko can't use for Esc with a modifier", () => {
    expect(shortcutOf(press("Escape"))).toEqual({ cancel: true })
    for (const flag of FLAGS) expect(shortcutOf(press("Escape", flag)), flag).toEqual({ refused: "unknown_key" })
  })

  // Shift with a key types a capital in every app.
  it("is refused for want of a modifier for a key alone or with Shift alone", () => {
    expect(shortcutOf(press("KeyK"))).toEqual({ refused: "no_modifier" })
    expect(shortcutOf(press("KeyK", "shiftKey"))).toEqual({ refused: "no_modifier" })
  })

  // A shortcut takes its keys from every app, and ⌘ with a key is how other apps copy, save and quit.
  it("is a shortcut for a key with ⌃ alone or ⌥ alone, and refused for one with ⇧ alone or ⌘ alone", () => {
    expect(shortcutOf(press("KeyK", "ctrlKey"))).toEqual({ shortcut: "Control+K" })
    expect(shortcutOf(press("KeyK", "altKey"))).toEqual({ shortcut: "Alt+K" })
    expect(shortcutOf(press("KeyK", "shiftKey"))).toEqual({ refused: "no_modifier" })
    expect(shortcutOf(press("KeyK", "metaKey"))).toEqual({ refused: "no_control_or_option" })
  })

  it("takes ⇧ and ⌘ beside ⌃ or ⌥, and refuses the two together without either", () => {
    expect(shortcutOf(press("KeyK", "ctrlKey", "shiftKey", "metaKey"))).toEqual({ shortcut: "Control+Shift+CommandOrControl+K" })
    expect(shortcutOf(press("KeyK", "altKey", "shiftKey", "metaKey"))).toEqual({ shortcut: "Alt+Shift+CommandOrControl+K" })
    expect(shortcutOf(press("KeyK", "shiftKey", "metaKey"))).toEqual({ refused: "no_control_or_option" })
  })

  // Holding a modifier would not make such a key one a shortcut can end in.
  it("is refused as a key Kuroko can't use for a code outside the table, whatever is held", () => {
    expect(shortcutOf(press("IntlBackslash", "metaKey"))).toEqual({ refused: "unknown_key" })
    expect(shortcutOf(press("IntlBackslash"))).toEqual({ refused: "unknown_key" })
    expect(shortcutOf(press("CapsLock", "ctrlKey"))).toEqual({ refused: "unknown_key" })
  })

  it("is for every code of the table a shortcut the settings window may set with each of the 12 sets of modifiers that hold ⌃ or ⌥, and refused with the other 3", () => {
    const sets = Array.from({ length: 15 }, (_, index) => FLAGS.filter((_, place) => ((index + 1) >> place) & 1))
    for (const code of RECORDED_CODES) {
      for (const held of sets) {
        const pressed = shortcutOf(press(code, ...held))
        const named = `${held.join("+")} ${code}`
        const withControlOrOption = held.includes("ctrlKey") || held.includes("altKey")
        if (withControlOrOption) expect("shortcut" in pressed && isShortcut(pressed.shortcut), named).toBe(true)
        else expect(pressed, named).toEqual({ refused: held.includes("metaKey") ? "no_control_or_option" : "no_modifier" })
      }
    }
  })
})

describe("a shortcut as macOS shows one", () => {
  it("writes ⌃ for Control beside ⌘ for CommandOrControl, in the order the recorder writes them", () => {
    expect(shortcutLabel("Control+Alt+Shift+CommandOrControl+K")).toBe("⌃⌥⇧⌘K")
    expect(shortcutLabel("Control+Alt+S")).toBe("⌃⌥S")
  })

  it("writes ⌘, ⌥, ⇧, ↵ and the arrows as before", () => {
    expect(shortcutLabel("CommandOrControl+Shift+Enter")).toBe("⌘⇧↵")
    expect(shortcutLabel("Alt+Left")).toBe("⌥←")
    expect(shortcutLabel("CommandOrControl+Right")).toBe("⌘→")
    expect(shortcutLabel("Shift+CommandOrControl+Up")).toBe("⇧⌘↑")
    expect(shortcutLabel("Alt+Down")).toBe("⌥↓")
  })

  // Two of these names hold an arrow's, which is no reason to show an arrow.
  it("writes Tab, the two deletes, Home, End, Page Up and Page Down as the symbols macOS shows for them", () => {
    expect(shortcutLabel("Control+Alt+Tab")).toBe("⌃⌥⇥")
    expect(shortcutLabel("Control+Alt+Backspace")).toBe("⌃⌥⌫")
    expect(shortcutLabel("Control+Alt+Delete")).toBe("⌃⌥⌦")
    expect(shortcutLabel("Control+Alt+Home")).toBe("⌃⌥↖")
    expect(shortcutLabel("Control+Alt+End")).toBe("⌃⌥↘")
    expect(shortcutLabel("Control+Alt+PageUp")).toBe("⌃⌥⇞")
    expect(shortcutLabel("Control+Alt+PageDown")).toBe("⌃⌥⇟")
  })

  // scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
  it("writes Space and a key of the keypad in words the interface keeps for translation", () => {
    expect(shortcutLabel("Control+Alt+Space")).toBe("⌃⌥Space")
    expect(shortcutLabel("Control+Alt+num5")).toBe("⌃⌥Keypad 5")
    expect(shortcutLabel("CommandOrControl+num0")).toBe("⌘Keypad 0")
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    expect(listed).toEqual(expect.arrayContaining(["Space", "Keypad {digit}"]))
  })
})
