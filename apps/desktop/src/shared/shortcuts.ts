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
