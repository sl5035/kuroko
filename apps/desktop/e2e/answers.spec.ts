import { expect, type Locator, type Page } from "@playwright/test"
import { homePaths } from "@kuroko/core/client"
import { connectWhenServed, CORE_READY_MS, loggedOf, SAMPLE_WORKSPACE, test, windowAt } from "./support"

/** A question no source can answer: the core has none yet. No log may hold a word of it. */
const NOWHERE = "do quokkas nest in burrows"
/** A question that names an issue of the sample workspace, so the core gets as far as its model, for which it has no key. */
const IN_THE_SOURCES = "is ENG-101 done"

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** Types a question into the panel's box and sends it, as a user does. */
async function ask(panel: Page, question: string): Promise<void> {
  await panel.getByRole("textbox", { name: "Question" }).fill(question)
  await panel.getByTitle("Send (Enter)").click()
}

/** The answers the panel shows, each with its question, in the order it shows them. */
function answers(panel: Page): Locator {
  return panel.getByRole("article")
}

test("a question typed in the panel is the core's to answer, and a panel that is made again reads the answers back from it", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // No test starts a browser: whatever the shell would have the system open is noted here instead.
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    Object.assign(globalThis, { openedInTest: opened })
    shell.openExternal = async (url: string) => void opened.push(url)
  })
  const opened = (): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { openedInTest: string[] }).openedInTest)
  const focused = (): Promise<string | undefined> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.getTitle())

  await toolbar.getByTitle("Answers and chat").click()
  let panel = await windowAt(app, "#/chat")
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()
  const focusedBefore = await focused()

  // A core with no source has nothing to search, and says so without asking any model.
  await ask(panel, NOWHERE)
  await expect(answers(panel)).toHaveCount(1)
  await expect(answers(panel).first()).toContainText(NOWHERE)
  await expect(answers(panel).first()).toContainText("Not recorded")
  await expect(answers(panel).first()).toContainText("Nothing in your sources matches the question.")

  // With a source that names what is asked about, the core gets as far as its model. It holds no key, and the app has
  // none of its own to fall back on: the answer fails, and says what to do.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("dev.seed", { path: SAMPLE_WORKSPACE })
  await ask(panel, IN_THE_SOURCES)
  await expect(answers(panel)).toHaveCount(2)
  await expect(answers(panel).nth(1)).toContainText(IN_THE_SOURCES)
  await expect(answers(panel).nth(1)).toContainText("Failed")
  await expect(answers(panel).nth(1)).toContainText("No model is set up to answer, or its provider refused the key.")
  await panel.screenshot({ path: test.info().outputPath("answers.png") })
  // Neither answer took the focus from wherever it was as it arrived.
  expect(await focused()).toBe(focusedBefore)

  // The shell keeps the ids of the run's answers, and the core the answers themselves.
  const ids = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(ids).toHaveLength(2)
  expect(await client.call("answer.get", { answerId: ids[0] })).toMatchObject({
    question: NOWHERE,
    state: "not_recorded",
    reason: "nothing_found"
  })
  expect(await client.call("answer.get", { answerId: ids[1] })).toMatchObject({
    question: IN_THE_SOURCES,
    state: "failed",
    error: "not_configured"
  })

  // Neither answer cites a source, so there is nothing a window could have opened, whichever answer it names.
  const open = (answerId: string): Promise<boolean> =>
    panel.evaluate<boolean>(`window.api.invoke("answers:open-source", { answerId: ${JSON.stringify(answerId)}, n: 1 })`)
  expect(await open(ids[1])).toBe(false)
  expect(await open("no-such-answer")).toBe(false)
  expect(await opened()).toEqual([])

  // The panel's window is gone and another is made: it has heard nothing of either answer, and shows both again.
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(() => app.windows().some((page) => page.url().endsWith("#/chat"))).toBe(false)
  await toolbar.getByTitle("Answers and chat").click()
  panel = await windowAt(app, "#/chat")
  await expect(answers(panel)).toHaveCount(2)
  await expect(answers(panel).first()).toContainText(NOWHERE)
  await expect(answers(panel).first()).toContainText("Not recorded")
  await expect(answers(panel).nth(1)).toContainText(IN_THE_SOURCES)
  await expect(answers(panel).nth(1)).toContainText("Failed")
  await panel.screenshot({ path: test.info().outputPath("answers-read-back.png") })

  client.close()
  // A question and what it was answered with are content: neither log holds a word of them.
  expect(loggedOf(home, [NOWHERE, IN_THE_SOURCES])).toEqual([])
})
