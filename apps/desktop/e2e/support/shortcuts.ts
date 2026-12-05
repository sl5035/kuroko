/**
 * A module for Electron to load before the app, which keeps the app's global shortcuts off this Mac: a real one takes
 * its key from every other app for as long as the test runs. What the app registers is noted instead, for a test to press.
 */
export const SHORTCUTS_IN_TEST = `const { globalShortcut } = require("electron")
const registered = new Map()
globalShortcut.register = (accelerator, run) => {
  registered.set(accelerator, run)
  return true
}
globalShortcut.unregisterAll = () => registered.clear()
globalThis.pressShortcutInTest = (accelerator) => registered.get(accelerator)()
`

/** What that module leaves on the shell's global object: it runs what the app registered under an accelerator. */
export interface ShortcutsInTest {
  pressShortcutInTest(accelerator: string): void
}
