import { expect, type ElectronApplication } from "@playwright/test"
import { homePaths } from "@kuroko/core/client"
import { connectWhenServed, CORE_READY_MS, coreProcessId, test } from "./support"

const SETTINGS_TITLE = "Kuroko Settings"
/** The page asks a running core again every five seconds: long enough for that to have happened twice over. */
const ASKED_AGAIN_MS = 15_000

/** The titles of the app's windows as the shell has them, which is what their frames show. */
function windowTitles(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.getTitle()))
}

/**
 * Has the settings page keep what it shows from now on in `window.statesShown`, oldest first: each state, with
 * "| facts" after it while the page lists what the core says of itself. A page that was loaded again would have lost it.
 */
const KEEP_STATES_SHOWN = `void (() => {
  const shown = () => {
    const state = document.querySelector('[role="status"]')?.innerText.replace(/\\s+/g, " ") ?? null
    return document.querySelector("dl") ? state + " | facts" : state
  }
  window.statesShown = [shown()]
  const keep = () => {
    if (window.statesShown.at(-1) !== shown()) window.statesShown.push(shown())
  }
  new MutationObserver(keep).observe(document.body, { subtree: true, childList: true, characterData: true })
})()`

test("the settings window shows what the core is doing, follows it through a restart, and closes without quitting the app", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // What the window has to show is asked of the core by a client of the test's own.
  const client = await connectWhenServed(homePaths(home).socket)
  const { coreVersion } = await client.call("health", {})
  client.close()

  // Nothing opens the window but the user: until the gear is clicked there is the toolbar alone.
  expect(await windowTitles(app)).not.toContain(SETTINGS_TITLE)
  const gear = toolbar.getByRole("button", { name: "Settings" })
  const [settings] = await Promise.all([app.waitForEvent("window"), gear.click()])
  expect(settings.url()).toMatch(/#\/settings$/)

  await expect(settings.getByRole("heading", { name: "Diagnostics" })).toBeVisible()
  await expect(settings.getByRole("status")).toHaveText("Running")
  await expect(settings.getByText(coreVersion, { exact: true })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Open the log folder" })).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("settings.png") })

  // An ordinary window under its own title, which the page's title has not replaced. It is hidden from screen
  // capture as the overlay is, and does not float over the other apps as the overlay does.
  const made = await app.evaluate(({ BrowserWindow }, title) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === title)
    return window && { hiddenFromCapture: window.isContentProtected(), floating: window.isAlwaysOnTop(), resizable: window.isResizable() }
  }, SETTINGS_TITLE)
  expect(made).toEqual({ hiddenFromCapture: true, floating: false, resizable: true })
  // The user asked for it, so it takes the focus, a moment after it is shown.
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.getTitle())).toBe(SETTINGS_TITLE)

  // There is only ever one: asked for again, no second window is made.
  await toolbar.evaluate(`window.api.invoke("windows:show-settings")`)
  expect((await windowTitles(app)).filter((title) => title === SETTINGS_TITLE)).toHaveLength(1)

  // While the window is in sight the page asks the core again by itself, so the uptime it shows moves on. Whether it
  // stops out of sight cannot be seen from here: Playwright holds every page it drives in sight.
  const uptime = settings.locator('dt:text-is("Uptime") + dd')
  const uptimeShown = await uptime.textContent()
  await expect.poll(() => uptime.textContent(), { timeout: ASKED_AGAIN_MS }).not.toBe(uptimeShown)

  const loadedAt = await settings.evaluate(`performance.timeOrigin`)
  await settings.evaluate(KEEP_STATES_SHOWN)
  process.kill(await coreProcessId(app), "SIGKILL")
  // "Starting…" shows between the two for as long as the new core takes to answer, which can be less than a frame.
  // What a core said of itself goes when that core does: the list comes back only with the next core's own answer.
  await expect
    .poll(() => settings.evaluate(`window.statesShown.filter((shown) => shown !== "Starting…")`), { timeout: CORE_READY_MS })
    .toEqual(["Running | facts", "Restarting The core stopped unexpectedly. Kuroko is starting it again.", "Running", "Running | facts"])
  // The core that was started in the first one's place answers for itself, in the page that was there all along.
  await expect(settings.getByText(coreVersion, { exact: true })).toBeVisible()
  expect(await settings.evaluate(`performance.timeOrigin`)).toBe(loadedAt)

  // Closing the window closes that window: the toolbar stays, and the gear opens the settings again.
  await Promise.all([
    settings.waitForEvent("close"),
    app.evaluate(
      ({ BrowserWindow }, title) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.getTitle() === title)
          ?.close(),
      SETTINGS_TITLE
    )
  ])
  expect(await windowTitles(app)).not.toContain(SETTINGS_TITLE)
  await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
  const [reopened] = await Promise.all([app.waitForEvent("window"), gear.click()])
  await expect(reopened.getByRole("status")).toHaveText("Running")
})
