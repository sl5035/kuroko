import { expect, type ElectronApplication, type Page } from "@playwright/test"
import { answeringCore, closeSettings, CORE_READY_MS, focusedWindow, SETTINGS_TITLE, test, windowAt } from "./support"
import { screenLocked } from "./support/screen"

/** A question the scripted provider answers from the sample workspace, with a line that cites its source. */
const OWNER = "Who owns ENG-101, the billing migration?"
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** A question none of whose words is in the sample workspace, so the core finds nothing to answer it from. */
const BUDGET = "What is the budget?"
/** What is said in a meeting of the test's own. */
const SAID = "the cutover is on friday"
const BEING_SAID = "who owns"

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** Types a question into the panel's box and sends it, as a user does. */
async function ask(panel: Page, question: string): Promise<void> {
  await panel.getByRole("textbox", { name: "Question" }).fill(question)
  await panel.getByTitle("Send (Enter)").click()
}

/**
 * How many windows the shell has, shown or not, and which of them has the focus, once the shell has answered each of
 * `pages` a request made now: it takes a page's requests in their order, so what a page asked of it before is done.
 */
async function windowsAndFocus(app: ElectronApplication, pages: Page[]): Promise<{ windows: number; focused: string | undefined }> {
  await Promise.all(pages.map((page) => page.evaluate(`window.api.invoke("windows:state")`)))
  const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  return { windows, focused: await focusedWindow(app) }
}

test("nothing that arrives takes the focus or opens a window: not the lines of a meeting, not the panel made in it, and no answer", async ({
  home,
  launchApp,
  models
}) => {
  test.skip(screenLocked(), "the Mac's screen is locked, and behind it no window takes the focus: one that took it could not be told")
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)

  // Only where a window that takes the focus reads as having it can one that took it be told: the settings window does.
  // Closed again, it leaves the focus with no window of Kuroko's, as while the user works in another app.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await expect.poll(() => focusedWindow(app)).toBe(SETTINGS_TITLE)
  await closeSettings(app, settings)
  await expect.poll(() => focusedWindow(app)).toBeUndefined()

  // A meeting that another client runs reaches the toolbar, and the panel is made in the middle of it for its lines.
  await core.call("session.start", { source: "transcript", keep: false })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: SAID, startMs: 0, endMs: 1_500 })
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await expect(panel.getByText(SAID, { exact: true })).toBeVisible()
  await core.call("session.transcriptEvent", { kind: "partial", channel: "system", text: BEING_SAID, startMs: 2_000, endMs: 2_600 })
  await expect(panel.getByText(BEING_SAID, { exact: true })).toBeVisible()
  // The toolbar and the panel are all there is, and neither has the focus.
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  await core.call("session.discard", {})
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()

  // An answer arrives as its lines and its sources, one that nothing is recorded for as its end alone, and one that
  // fails for want of a key with a button that opens the settings window, which only a press on it may do.
  await toolbar.getByTitle("Answers and chat").click()
  const answers = panel.getByRole("article")
  await ask(panel, OWNER)
  await expect(answers.first().getByRole("status")).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  await ask(panel, BUDGET)
  await expect(answers.nth(1).getByRole("status")).toHaveText("Not recorded · Nothing in your sources matches the question.")
  await core.call("secrets.set", { name: "openai.apiKey", value: null })
  await ask(panel, OWNER)
  await expect(answers.nth(2).getByRole("button", { name: "Open Settings" })).toBeVisible()
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  core.close()
})
