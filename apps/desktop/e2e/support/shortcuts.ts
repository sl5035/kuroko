/**
 * A module for Electron to load before the app, which notes the app's global shortcuts for a test to press instead of registering
 * them: a real one takes its key from every other app while the test runs. A hold refuses registrations meanwhile, as Electron's does.
 */
export const SHORTCUTS_IN_TEST = `const { globalShortcut } = require("electron")
const registered = new Map()
globalThis.shortcutsSuspendedInTest = false
globalShortcut.register = (accelerator, run) => {
  if (globalThis.shortcutsSuspendedInTest) return false
  registered.set(accelerator, run)
  return true
}
globalShortcut.unregisterAll = () => registered.clear()
globalShortcut.setSuspended = (suspended) => {
  globalThis.shortcutsSuspendedInTest = suspended
}
globalThis.pressShortcutInTest = (accelerator) => {
  const run = registered.get(accelerator)
  if (run === undefined) throw new Error(\`the app has no shortcut registered for \${accelerator}\`)
  run()
}
`

/** What that module leaves on the shell's global object. */
export interface ShortcutsInTest {
  /** Runs what the app registered under an accelerator, as a press of its keys in any app would. */
  pressShortcutInTest(accelerator: string): void
  /** Whether the app has every global shortcut held back, as it last told Electron: false until it does. */
  shortcutsSuspendedInTest: boolean
}
