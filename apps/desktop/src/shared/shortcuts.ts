import { t } from "./i18n"

/** A shortcut's modifiers in the one order the recorder writes them, which is also the order macOS shows them: ⌃⌥⇧⌘. */
export const SHORTCUT_MODIFIERS = ["Control", "Alt", "Shift", "CommandOrControl"] as const

const DIGITS = [..."0123456789"]

// The key each KeyboardEvent code stands for, as Electron's accelerators name it: the keys a shortcut may end in.
const KEY_BY_CODE: ReadonlyMap<string, string> = new Map<string, string>([
  ...[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => [`Key${letter}`, letter] as const),
  ...DIGITS.map((digit) => [`Digit${digit}`, digit] as const),
  ...Array.from({ length: 24 }, (_, index) => [`F${index + 1}`, `F${index + 1}`] as const),
  ["ArrowUp", "Up"],
  ["ArrowDown", "Down"],
  ["ArrowLeft", "Left"],
  ["ArrowRight", "Right"],
  ...["Space", "Enter", "Tab", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown"].map((key) => [key, key] as const),
  ...DIGITS.map((digit) => [`Numpad${digit}`, `num${digit}`] as const),
  ["Comma", ","],
  ["Period", "."],
  ["Slash", "/"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Backslash", "\\"],
  ["Backquote", "`"],
  ["Equal", "="],
  ["Minus", "-"]
])

const RECORDABLE_KEYS: ReadonlySet<string> = new Set(KEY_BY_CODE.values())

/**
 * Whether a text is a shortcut the settings window may set: one to four modifiers in SHORTCUT_MODIFIERS' order, each once and
 * not Shift alone, then one key the recorder can write.
 */
export function isShortcut(text: string): boolean {
  const modifiers = text.split("+")
  const key = modifiers.pop() ?? ""
  const places = modifiers.map((modifier) => SHORTCUT_MODIFIERS.findIndex((known) => known === modifier))
  // Each further along than the one before it: in order, each once, and so four at the most.
  const inOrder = places.every((place, index) => place >= 0 && (index === 0 || place > places[index - 1]))
  // Shift with a key types a capital in every app.
  const shiftAlone = modifiers.length === 1 && modifiers[0] === "Shift"
  return modifiers.length > 0 && inOrder && !shiftAlone && RECORDABLE_KEYS.has(key)
}

/** The keys of a press, as a KeyboardEvent gives them. */
export interface PressedKeys {
  code: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** What a press means to the recorder. */
export type Pressed =
  { shortcut: string } | { waiting: true } | { cancel: true } | { refused: "no_modifier" | "no_control_or_option" | "unknown_key" }

// The flag a press sets for each modifier held: ⌘ is the meta key, which CommandOrControl stands for on a Mac.
const HELD_BY: Record<(typeof SHORTCUT_MODIFIERS)[number], "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> = {
  Control: "ctrlKey",
  Alt: "altKey",
  Shift: "shiftKey",
  CommandOrControl: "metaKey"
}

// The codes of the modifiers themselves, on either side of the keyboard: each is pressed before the key it goes with.
const MODIFIER_CODES: ReadonlySet<string> = new Set(["Control", "Alt", "Shift", "Meta"].flatMap((name) => [`${name}Left`, `${name}Right`]))

/** What a press writes: a shortcut, nothing yet while only modifiers are held, the end of the recording for Esc alone, or a refusal. */
export function shortcutOf(keys: PressedKeys): Pressed {
  if (MODIFIER_CODES.has(keys.code)) return { waiting: true }
  const modifiers = SHORTCUT_MODIFIERS.filter((modifier) => keys[HELD_BY[modifier]])
  if (keys.code === "Escape" && modifiers.length === 0) return { cancel: true }
  const key = KEY_BY_CODE.get(keys.code)
  if (key === undefined) return { refused: "unknown_key" }
  // Shift with a key types a capital in every app.
  if (modifiers.every((modifier) => modifier === "Shift")) return { refused: "no_modifier" }
  // A shortcut takes its keys from every app, and ⌘ with a key is how other apps copy, save and quit.
  if (!modifiers.includes("Control") && !modifiers.includes("Alt")) return { refused: "no_control_or_option" }
  return { shortcut: [...modifiers, key].join("+") }
}

// What macOS shows for each modifier and for each key it does not show by Electron's name. Space and the keypad's digits have
// no symbol there, so they are words a translation can replace.
const LABEL_BY_NAME: ReadonlyMap<string, string> = new Map<string, string>([
  ["Control", "⌃"],
  ["Alt", "⌥"],
  ["Shift", "⇧"],
  ["CommandOrControl", "⌘"],
  ["Enter", "↵"],
  ["Left", "←"],
  ["Right", "→"],
  ["Up", "↑"],
  ["Down", "↓"],
  ["Tab", "⇥"],
  ["Backspace", "⌫"],
  ["Delete", "⌦"],
  ["Home", "↖"],
  ["End", "↘"],
  ["PageUp", "⇞"],
  ["PageDown", "⇟"],
  ["Space", t("Space")],
  ...DIGITS.map((digit) => [`num${digit}`, t("Keypad {digit}", { digit })] as const)
])

/** A shortcut as macOS shows one, ⌃⌥⇧⌘ and the key. */
export function shortcutLabel(accelerator: string): string {
  return accelerator
    .split("+")
    .map((name) => LABEL_BY_NAME.get(name) ?? name)
    .join("")
}
