import { expect, type Locator, type Page } from "@playwright/test"
import type { CoreConnection } from "@kuroko/core/client"
import {
  answeringCore,
  CORE_READY_MS,
  focusedWindow,
  loggedOf,
  SETTINGS_TITLE,
  showSection,
  test,
  windowAt,
  windowsAndFocus
} from "./support"
import { focusHeldBack } from "./support/screen"

/** What the other side asks first, which the scripted provider takes for a question and answers from the sample workspace. */
const OWNER = "Who owns ENG-101, the billing migration?"
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** What it asks later, about another thing: a topic that had a suggestion gets no other for ten minutes. */
const EXPORT_OWNER = "Who owns ENG-102, the invoice PDF export?"
/** No suggestion shows within this long of the one before. */
const BETWEEN_SUGGESTIONS_MS = 30_000
/** Longer than the 8 seconds the core gives a prepared answer's first line to be confirmed, after which nothing shows. */
const SUGGESTION_READY_MS = 10_000

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** The suggestion the panel shows: the line heard, that an answer is ready, and its two buttons. */
function suggestionIn(panel: Page): Locator {
  return panel.getByText("Answer ready", { exact: true }).locator("..")
}

/** Whether the shell shows the panel, once it has done what the panel asked of it before: it takes a page's requests in order. */
function panelShown(panel: Page): Promise<boolean> {
  return panel.evaluate<boolean>(`window.api.invoke("windows:state").then((state) => state.chat)`)
}

/** The ids of the answers the shell lists as the app's own. */
function askedByTheApp(panel: Page): Promise<string[]> {
  return panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
}

/** Has the other side say a line of the meeting a client of the test's own runs, and end its turn there. */
async function theyAsk(core: CoreConnection, text: string, startMs: number, endMs: number): Promise<void> {
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text, startMs, endMs })
  await core.call("session.transcriptEvent", { kind: "turnEnd", channel: "system", text: "", startMs: endMs, endMs })
}

test("a suggestion reaches the panel with no window shown or made and the focus left where it was, opens its answer on a click, and goes when it is dismissed", async ({
  home,
  launchApp,
  models
}) => {
  test.skip(focusHeldBack(), "the Mac's screen is locked or its screen saver is up, and no window takes the focus then")
  // Half a minute passes between the two suggestions.
  test.slow()
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  const judged = () => models.requests().flatMap((request) => (request.kind === "verdict" ? [request.heard] : []))
  const answered = () => models.requests().flatMap((request) => (request.kind === "text" ? [request.question] : []))

  // Suggestions are off as the app ships, and turned on in Settings, Meetings. The settings window takes the focus and is left
  // open with it, as the window the user works in: a suggestion that took the focus from it would be seen.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await expect.poll(() => focusedWindow(app)).toBe(SETTINGS_TITLE)
  await showSection(settings, "Meetings")
  const toggle = settings.getByRole("switch", { name: "Suggestions", exact: true })
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  await expect(settings.getByText("Off: nothing is judged or answered before you ask.")).toBeVisible()
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "true")
  expect((await core.call("settings.get", {})).settings["meeting.suggestions"]).toBe("chips")
  await settings.screenshot({ path: test.info().outputPath("suggestions-switch.png") })

  // A meeting that the test's own client runs reaches the toolbar. The panel is made for its transcript, and hidden again.
  await core.call("session.start", { source: "transcript", keep: false })
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await toolbar.getByTitle("Hide the live transcript").click()
  await expect.poll(() => panelShown(panel)).toBe(false)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })

  // The other side asks who owns the billing migration. The classifier takes it for a question, an answer is prepared, and
  // once its first line is confirmed the hidden panel holds the line heard and that an answer is ready, and nothing of the answer.
  const before = await core.call("usage.budget", {})
  await theyAsk(core, OWNER, 0, 3_000)
  const suggestion = suggestionIn(panel)
  await expect(suggestion).toContainText(OWNER, { timeout: SUGGESTION_READY_MS })
  const shownAt = Date.now()
  await expect(suggestion).not.toContainText("Theo Brandt")
  // Nothing showed the panel for it or made a window, and the settings window kept the focus.
  expect(await panelShown(panel)).toBe(false)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })
  // The answer was prepared once, before anyone asked, and it is no answer of the app's until it is opened.
  expect(judged()).toEqual([OWNER])
  expect(answered()).toEqual([OWNER])
  expect(await askedByTheApp(panel)).toEqual([])

  // Shown from the toolbar, as the user would, the panel has the suggestion, and the focus stays where it was.
  await toolbar.getByTitle("Show the live transcript").click()
  await expect(suggestion).toBeVisible()
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })
  await panel.screenshot({ path: test.info().outputPath("suggestion.png") })

  // Open shows the prepared answer as heard, under the line, cited, with its line confirmed; no model is asked again.
  await suggestion.getByRole("button", { name: "Open", exact: true }).click()
  const answer = panel.getByRole("article").first()
  await expect(answer.getByRole("status")).toHaveText("Cited")
  await expect(answer.getByText("Heard", { exact: true })).toBeVisible()
  await expect(answer).toContainText(OWNER)
  await expect(answer.getByText(OWNER_LINE)).toBeVisible()
  await expect(answer.getByText("Confirmed", { exact: true })).toBeVisible()
  await expect(suggestion).toHaveCount(0)
  expect(await askedByTheApp(panel)).toHaveLength(1)
  expect(answered()).toEqual([OWNER])
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })

  // No suggestion shows within 30 seconds of the one before: the other side asks about the export once they have passed.
  await panel.waitForTimeout(Math.max(0, shownAt + BETWEEN_SUGGESTIONS_MS - Date.now()))
  await theyAsk(core, EXPORT_OWNER, 40_000, 43_000)
  await expect(suggestion).toBeVisible({ timeout: SUGGESTION_READY_MS })
  await expect(suggestion).toContainText(EXPORT_OWNER)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })

  // Dismissed, it goes, and its answer never was the app's. One dismissed suggestion pauses nothing.
  await suggestion.getByRole("button", { name: "Dismiss this suggestion" }).click()
  await expect(suggestion).toHaveCount(0)
  expect(await askedByTheApp(panel)).toHaveLength(1)
  expect(judged()).toEqual([OWNER, EXPORT_OWNER])
  await expect(toolbar.getByText("Suggestions paused")).toHaveCount(0)
  expect(await windowsAndFocus(app, [toolbar, panel])).toEqual({ windows: 3, focused: SETTINGS_TITLE })
  // A suggestion's work is never what the user asked for: it counts toward the cap, never beside it.
  const after = await core.call("usage.budget", {})
  expect(after.askedUsd).toBe(before.askedUsd)
  expect(after.unpromptedUsd).toBeGreaterThan(before.unpromptedUsd)
  core.close()
  // What the other side asked and what was answered are content: no log has a word of them.
  expect(loggedOf(home, [OWNER, EXPORT_OWNER, "Theo Brandt", "Maya Okafor", "Sam Whitlock"])).toEqual([])
})
