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
/** A question none of whose words is in the sample workspace: search by meaning still brings its chunks, and none of them answers it. */
const BUDGET = "What is the budget?"
/**
 * A question the scripted provider answers only through a deeper search: its first reply says that one is needed, and the
 * search that follows finds the message that says why. It names no issue, so no tracker's record answers it.
 */
const WHY = "Why does dual-write run for two weeks before cutover?"
const WHY_LINE = "Dual-write runs for two weeks before cutover, as one week would not cover a full invoice cycle"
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
  await expect(answers.nth(1).getByRole("status")).toHaveText(
    "Not recorded · The model read what was found and said that the answer is not recorded there."
  )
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

test("a deeper search takes no focus and opens no window: its card says that it searches further, lists each search as it ends, and ends cited", async ({
  home,
  launchApp,
  models
}) => {
  test.skip(focusHeldBack(), "the Mac's screen is locked or its screen saver is up, and no window takes the focus then")
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)

  // As in the test above, the settings window reads as having the focus first, and leaves it with no window once closed.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await expect.poll(() => focusedWindow(app)).toBe(SETTINGS_TITLE)
  await closeSettings(app, settings)
  await expect.poll(() => focusedWindow(app)).toBeUndefined()
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })

  // Told to hold again each time the test lets a reply go, the provider keeps the deeper search's next turn back while the
  // test reads the card. The first reply, which says that a deeper search is needed, goes as soon as it is asked for.
  const answer = panel.getByRole("article").first()
  const steps = answer.getByRole("listitem").filter({ hasText: "Searched for" })
  const first = models.holdReplies()
  await ask(panel, WHY)
  await first.arrived
  first.release()
  const searching = models.holdReplies()
  await searching.arrived
  await expect(answer.getByRole("status")).toHaveText("Searching further…")
  await expect(steps).toHaveCount(0)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  // That turn asks for a search, which the card lists under the question as it ends, before the next turn is answered.
  searching.release()
  const answering = models.holdReplies()
  await answering.arrived
  await expect(steps).toHaveCount(1)
  await expect(steps).toContainText(`Searched for ${WHY} · `)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })

  // The next turn writes the line, and the list stays once the answer has ended: a row for each step the core kept.
  answering.release()
  await expect(answer.getByRole("status")).toHaveText("Cited")
  await expect(answer.getByText(WHY_LINE)).toBeVisible()
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  const { trail } = await core.call("answer.get", { answerId })
  expect(trail).toMatchObject([{ round: 1, tool: "search", say: WHY }])
  await expect(steps).toHaveText(trail.map(({ say, found }) => `Searched for ${say} · ${found} found`))
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 2, focused: undefined })
  core.close()
})
