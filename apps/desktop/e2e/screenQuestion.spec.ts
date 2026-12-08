import { expect, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { CORE_READY_MS, loggedOf, test, windowAt } from "./support"
import { SHORTCUTS_IN_TEST, type ShortcutsInTest } from "./support/shortcuts"

/** The keys the shortcut that asks about the screen is bound to. The app registers them with a stand-in, never with this Mac. */
const SHORTCUT = "CommandOrControl+Alt+Shift+F9"
/** A question typed into the box. No log may hold a word of it. */
const QUESTION = "do quokkas nest in burrows"
/** What the shortcut asks, which nobody typed. */
const SHORTCUT_QUESTION = "What is on my screen?"
const NOT_CAPTURED =
  "Kuroko could not capture your screen, so nothing was asked. Allow Kuroko under System Settings → Privacy & Security → Screen & System Audio Recording, then ask again."
const NO_MODEL = "Failed · No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings."
/** A picture of one pixel, for a capture that works: no test takes a picture of this Mac's screen. */
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

test("what came of the shortcut's question reaches a panel the press itself made, and a question the core was not asked stays in the box", async ({
  home,
  launchApp
}) => {
  // The test binds the shortcut in the settings file before the app starts, so the app registers it as it starts.
  fs.mkdirSync(path.join(home, "shell"), { recursive: true })
  fs.writeFileSync(path.join(home, "shell", "settings.json"), JSON.stringify({ shortcuts: { screenshot: SHORTCUT } }))
  const shortcutsInTest = test.info().outputPath("shortcutsInTest.cjs")
  fs.writeFileSync(shortcutsInTest, SHORTCUTS_IN_TEST)
  const app = await launchApp(process.env, [], [shortcutsInTest])
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")

  /** Has every picture of the screen from now on fail, as on a Mac that has not allowed one, or come out as one pixel. */
  const captureWorks = (works: boolean): Promise<void> =>
    app.evaluate(
      ({ desktopCapturer, nativeImage }, { works, pixel }) => {
        const counted = globalThis as unknown as { capturesInTest?: number }
        counted.capturesInTest ??= 0
        desktopCapturer.getSources = async () => {
          counted.capturesInTest = (counted.capturesInTest ?? 0) + 1
          if (!works) throw new Error("this test has the screen capture fail")
          const thumbnail = nativeImage.createFromDataURL(pixel)
          return [{ id: "screen:0:0", name: "Screen", display_id: "", appIcon: nativeImage.createEmpty(), thumbnail }]
        }
      },
      { works, pixel: PIXEL }
    )
  const captures = (): Promise<number> => app.evaluate(() => (globalThis as unknown as { capturesInTest: number }).capturesInTest)
  const press = (): Promise<void> =>
    app.evaluate((_electron, accelerator) => (globalThis as unknown as ShortcutsInTest).pressShortcutInTest(accelerator), SHORTCUT)
  const panelIsMade = (): boolean => app.windows().some((page) => page.url().endsWith("#/chat"))

  // The first press of a run makes the panel's window, and the capture fails before that window's page is there. The
  // page is told why nothing was asked all the same, once it is.
  await captureWorks(false)
  expect(panelIsMade()).toBe(false)
  await press()
  let panel = await windowAt(app, "#/chat")
  await expect(panel.getByRole("status")).toHaveText(NOT_CAPTURED)
  await expect(panel.getByRole("article")).toHaveCount(0)
  expect(await captures()).toBe(1)

  // A question typed into the box and asked about the screen is not asked either. It stays in the box, to be sent again.
  const box = panel.getByRole("textbox", { name: "Question" })
  const aboutScreen = panel.getByTitle("Ask about my screen")
  await box.fill(QUESTION)
  await aboutScreen.click()
  await expect.poll(captures).toBe(2)
  await expect(aboutScreen).toBeEnabled()
  await expect(panel.getByRole("status")).toHaveText(NOT_CAPTURED)
  await expect(box).toHaveValue(QUESTION)

  // Sent again over a capture that works, the core takes it, and only then is the box empty. The core has no key, and says so.
  await captureWorks(true)
  await aboutScreen.click()
  const answers = panel.getByRole("article")
  await expect(answers).toHaveCount(1)
  await expect(answers.first()).toContainText(QUESTION)
  await expect(answers.first().getByRole("status")).toHaveText(NO_MODEL)
  await expect(box).toHaveValue("")
  expect(await captures()).toBe(3)

  // The panel's window is gone, and the press makes another. Its page shows the answer the shell asked for by itself as
  // one about the screen: asked again, a picture of the screen goes with it again.
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(panelIsMade).toBe(false)
  await press()
  panel = await windowAt(app, "#/chat")
  const shown = panel.getByRole("article")
  await expect(shown).toHaveCount(2)
  await expect(shown.nth(1)).toContainText(SHORTCUT_QUESTION)
  await expect(shown.nth(1).getByRole("status")).toHaveText(NO_MODEL)
  expect(await captures()).toBe(4)
  await shown.nth(1).getByRole("button", { name: "Ask again" }).click()
  await expect(shown).toHaveCount(3)
  await expect(shown.nth(2)).toContainText(SHORTCUT_QUESTION)
  expect(await captures()).toBe(5)

  // A question is content: neither log holds a word of the one that was typed.
  expect(loggedOf(home, [QUESTION])).toEqual([])
})
