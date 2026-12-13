import { expect, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { CORE_READY_MS, filesHolding, focusedWindow, quitApp, test, windowAt, windowCount } from "./support"
import { focusHeldBack } from "./support/screen"

/** The title of the guide's frame, by which the shell's own list of windows tells it from the others. */
const SETUP_TITLE = "Set up Kuroko"
/** Nobody's key: no provider is ever sent it. */
const MADE_UP_KEY = "made-up-openai-key-for-the-setup-guide-0123456789"
/** A first start as an installed app has it: every other test of the whole app keeps the guide closed. */
const FIRST_START = { ...process.env, KUROKO_SETUP: "on" }

/** Waits until the guide shows the step with this title. */
async function onStep(guide: Page, title: string): Promise<void> {
  await expect(guide.getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible()
}

test("a first start opens the setup guide beside the toolbar, and its steps lead from the keys to a guide that stays closed", async ({
  home,
  launchApp
}) => {
  const app = await launchApp(FIRST_START)
  const guide = await windowAt(app, "#/setup")
  const toolbar = await windowAt(app, "#/main")
  // No test starts a browser or System Settings: whatever the guide would have the system open is noted here instead.
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    Object.assign(globalThis, { openedInTest: opened })
    shell.openExternal = async (url: string) => void opened.push(url)
  })
  const opened = (): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { openedInTest: string[] }).openedInTest)

  // The welcome, with the toolbar there as at any start.
  await onStep(guide, "Welcome to Kuroko")
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.getTitle()))).toContain(SETUP_TITLE)
  await guide.screenshot({ path: test.info().outputPath("setup-welcome.png") })
  await guide.getByRole("button", { name: "Get started" }).click()

  // The keys: the strip counts five steps, a button opens the provider's page by its name, and a key that is saved is the core's.
  await onStep(guide, "Add your keys")
  const strip = guide.getByRole("navigation", { name: "Steps" })
  for (const name of ["Keys", "Listening", "Sources", "Shortcuts", "Ready"]) {
    await expect(strip.getByRole("button", { name, exact: true })).toBeVisible()
  }
  await expect(strip.getByRole("button", { name: "Keys", exact: true })).toHaveAttribute("aria-current", "step")
  const answers = guide.getByRole("region", { name: "Answers" })
  await expect(answers.getByRole("status")).toHaveText("One key needed", { timeout: CORE_READY_MS })
  await answers.getByRole("button", { name: "Open OpenAI" }).click()
  await expect.poll(opened).toEqual(["https://platform.openai.com/api-keys"])
  await answers.getByLabel("OpenAI key").fill(MADE_UP_KEY)
  await answers.getByRole("button", { name: "Save" }).click()
  await expect(answers.getByRole("status")).toHaveText("OpenAI key saved")
  await expect(answers.getByLabel("OpenAI key")).toHaveValue("")
  await guide.screenshot({ path: test.info().outputPath("setup-keys.png") })
  // Speech-to-text has no key yet, so the step is not done: the way on says so.
  await guide.getByRole("button", { name: "Skip for now" }).click()

  // The sound: nothing here is pressed, since a press would have macOS ask whoever runs the tests for the microphone.
  await onStep(guide, "Let Kuroko listen")
  await expect(guide.getByRole("button", { name: "Start the check" })).toBeVisible()
  await guide.getByRole("button", { name: "Skip for now" }).click()

  // The sources: each has a guide of its own, whose button opens the page where the credential is made.
  await onStep(guide, "Connect your sources")
  await guide.getByRole("button", { name: /^Slack/ }).click()
  await onStep(guide, "Connect Slack")
  await guide.getByRole("button", { name: "Open Slack" }).click()
  await expect.poll(async () => (await opened()).length).toBe(2)
  expect((await opened())[1]).toMatch(/^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=%7B/)
  await guide.getByRole("button", { name: "All sources" }).click()
  await onStep(guide, "Connect your sources")
  await guide.getByRole("button", { name: "Skip for now" }).click()

  // The shortcuts: none is set by passing through.
  await onStep(guide, "Choose your shortcuts")
  await guide.getByRole("button", { name: "Skip for now" }).click()

  // The last step says what is missing, and Finish closes the guide for good.
  await onStep(guide, "Almost ready")
  await expect(guide.getByText("No key for speech-to-text is saved, so Kuroko can't listen to a meeting.")).toBeVisible()
  await guide.screenshot({ path: test.info().outputPath("setup-ready.png") })
  await Promise.all([guide.waitForEvent("close"), guide.getByRole("button", { name: "Finish" }).click()])
  // Asked until it is so: a page that has gone is not yet a window that has left the shell's list.
  await expect.poll(() => windowCount(app, [toolbar])).toBe(1)
  const saved = JSON.parse(fs.readFileSync(path.join(home, "shell", "settings.json"), "utf8")) as {
    setupFinished?: unknown
    shortcuts?: object
  }
  expect(saved.setupFinished).toBe(true)
  expect(Object.values(saved.shortcuts ?? {}).filter((keys) => keys !== "")).toEqual([])
  // The key is sealed in the vault, and no file of the data folder holds it as it was typed.
  expect(filesHolding(home, MADE_UP_KEY)).toEqual([])

  // Asked for from Settings, it opens on how things stand, and is closed and not finished again.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  const [reopened] = await Promise.all([app.waitForEvent("window"), settings.getByRole("button", { name: "Setup guide…" }).click()])
  await onStep(reopened, "Almost ready")
  await expect(reopened.getByRole("button", { name: "Close", exact: true })).toBeVisible()
  await quitApp(app)

  // The next start shows the toolbar alone.
  const again = await launchApp(FIRST_START)
  const toolbarAgain = await again.firstWindow()
  await expect(toolbarAgain.getByRole("button", { name: "Listen" })).toBeVisible()
  expect(await windowCount(again, [toolbarAgain])).toBe(1)
})

// Behind a locked screen or a screen saver no window of any app takes the focus, whatever the code does. So this is a
// test of its own, skipped there: nothing else that is checked of the guide waits behind it.
test("the setup guide takes the focus when it opens at a first start", async ({ launchApp }) => {
  test.skip(focusHeldBack(), "the Mac's screen is locked or its screen saver is up, and no window takes the focus then")
  const app = await launchApp(FIRST_START)
  await onStep(await windowAt(app, "#/setup"), "Welcome to Kuroko")

  // It is shown a moment after it is made, and has the focus from then on.
  await expect.poll(() => focusedWindow(app)).toBe(SETUP_TITLE)
})
