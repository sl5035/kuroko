import { expect, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import {
  answeringCore,
  closeSettings,
  CORE_READY_MS,
  deletedAtItsSource,
  focusedWindow,
  SAMPLE_WORKSPACE,
  SETTINGS_TITLE,
  test,
  windowAt,
  windowsAndFocus
} from "./support"
import { focusHeldBack } from "./support/screen"

/** A question the scripted provider answers from the sample workspace, with a line that cites its source. */
const OWNER = "Who owns ENG-101, the billing migration?"
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** A question none of whose words is in the sample workspace, so the core finds nothing to answer it from. */
const BUDGET = "What is the budget?"
/** What is said in a meeting of the test's own. */
const SAID = "the cutover is on friday"
const BEING_SAID = "who owns"
/** The issue that question is answered from, as its tracker names it, and the tracker's file in a workspace folder. */
const ISSUE = "issue:ENG-101"
const TRACKER = "linear.jsonl"
/** What the panel says of an answer whose lines the core erased, and in the place of one the core has no more. */
const LINES_GONE = "Cited · Its lines are no longer kept: a source it was written from has been deleted."
const ANSWER_GONE = "An answer that was here is no longer kept: the meeting it was asked in has been erased."

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** Types a question into the panel's box and sends it, as a user does. */
async function ask(panel: Page, question: string): Promise<void> {
  await panel.getByRole("textbox", { name: "Question" }).fill(question)
  await panel.getByTitle("Send (Enter)").click()
}

test("nothing that arrives takes the focus or opens a window: not the lines of a meeting, not the panel made in it, no answer, and no word that an answer has changed", async ({
  home,
  launchApp,
  models
}) => {
  test.skip(focusHeldBack(), "the Mac's screen is locked or its screen saver is up, and no window takes the focus then")
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A copy of the sample workspace, in which the test can have the tracker delete an issue. It goes with the data folder.
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  const core = await answeringCore(home, models, workspace)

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

  // The other side asks, and Answer is pressed under the transcript: the answer to what was heard arrives, and the panel
  // goes to it by itself.
  const answers = panel.getByRole("article")
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: OWNER, startMs: 2_000, endMs: 5_000 })
  await expect(panel.getByText(OWNER, { exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "Answer", exact: true }).click()
  await expect(answers.first().getByRole("status")).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  // The meeting is discarded, and the core says that the answer asked in it has changed: it leaves the panel.
  await core.call("session.discard", {})
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  await expect(panel.getByText(ANSWER_GONE)).toBeVisible()
  await expect(answers).toHaveCount(0)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })

  // An answer arrives as its lines and its sources, one that nothing is recorded for as its end alone, and one that
  // fails for want of a key with a button that opens the settings window, which only a press on it may do.
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()
  await ask(panel, OWNER)
  await expect(answers.first().getByRole("status")).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  await ask(panel, BUDGET)
  await expect(answers.nth(1).getByRole("status")).toHaveText("Not recorded · Nothing in your sources matches the question.")
  await core.call("secrets.set", { name: "openai.apiKey", value: null })
  await ask(panel, OWNER)
  await expect(answers.nth(2).getByRole("button", { name: "Open Settings" })).toBeVisible()
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })

  // The tracker deletes the issue the first answer was written from, and the core says that the answer has changed:
  // the panel reads it again, and shows it without its lines.
  deletedAtItsSource(workspace, TRACKER, ISSUE)
  await core.call("dev.seed", { path: workspace })
  await expect(answers.first().getByRole("status")).toHaveText(LINES_GONE)
  await expect(answers.first()).not.toContainText(OWNER_LINE)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  core.close()
})
