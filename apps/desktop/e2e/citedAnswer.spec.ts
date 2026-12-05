import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test"
import { homePaths } from "@kuroko/core/client"
import {
  answeringCore,
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  filesHolding,
  loggedOf,
  MODEL_KEY,
  quitApp,
  SAMPLE_WORKSPACE,
  showSection,
  test,
  windowAt
} from "./support"

/**
 * Who owns the billing migration of the sample workspace. The question names the issue, which is what brings the
 * tracker's own record among the excerpts: by its words alone it finds what the chat and the design document say.
 */
const OWNER = "Who owns ENG-101, the billing migration?"
/** What the scripted provider answers that with: the owner, and in the form of a changed value whom the owner replaced and when. */
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** The issue that says so, as the tracker titles it. */
const ISSUE_TITLE = "ENG-101 Migrate billing to the new ledger service"
/** A question none of whose words is in the sample workspace, so the core finds nothing to put before a model. */
const BUDGET = "What is the budget?"
/** What is said in a meeting of the test's own, which by itself answers who owns the migration. */
const HAND_OVER = "Theo Brandt owns the billing migration since 2026-10-10, before that it was Maya Okafor"
const HAND_OVER_QUESTION = "Who owns the billing migration?"
const HAND_OVER_TITLE = "Billing hand-over"

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/**
 * Has the shell note what it would have the system open, in place of opening it: no test starts a browser. Hands back
 * the way to read what was noted so far.
 */
async function noBrowser(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    Object.assign(globalThis, { openedInTest: opened })
    shell.openExternal = async (url: string) => void opened.push(url)
  })
  return () => app.evaluate(() => (globalThis as unknown as { openedInTest: string[] }).openedInTest)
}

/** Types a question into the panel's box and sends it, as a user does. */
async function ask(panel: Page, question: string): Promise<void> {
  await panel.getByRole("textbox", { name: "Question" }).fill(question)
  await panel.getByTitle("Send (Enter)").click()
}

/** Where the panel says an answer stands, by the answer's place among those it shows. */
function standing(panel: Page, place: number): Locator {
  return panel.getByRole("article").nth(place).getByRole("status")
}

test("a key typed into Settings has the core answer a question with its source, in a killed core's place too, until the key is removed", async ({
  home,
  launchApp,
  models
}) => {
  const paths = homePaths(home)
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // The shell hands a key over at once only to a core it has reached itself.
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const opened = await noBrowser(app)
  const sentAsText = () => models.requests().filter((request) => request.kind === "text")
  const sentToEmbed = () => models.requests().flatMap((request) => (request.kind === "embeddings" ? request.texts : []))

  // Where prompts are sent is no window's to say: a client of the test's own names the scripted provider, and loads the sources.
  const first = await connectWhenServed(paths.socket)
  await first.call("settings.set", { changes: { "models.endpoints": { openai: models.url } } })
  const loaded = await first.call("dev.seed", { path: SAMPLE_WORKSPACE })
  expect(models.requests()).toEqual([])

  // The key goes the way a user's does: typed into Keys, sealed by the shell and handed to the core.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  const openai = settings.getByRole("form", { name: "OpenAI" })
  await openai.getByLabel("OpenAI key").fill(MODEL_KEY)
  await openai.getByRole("button", { name: "Save" }).click()
  await expect(openai.getByRole("status")).toHaveText("Saved")
  // With it the core has a model that embeds, and gives every chunk its vector by itself.
  await expect
    .poll(async () => (await first.call("health", {})).vectors, { timeout: CORE_READY_MS })
    .toEqual({ embedded: loaded.chunks, waiting: 0 })

  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()

  // The answer is the line the provider wrote, which the core checked against the excerpt it cites: the owner, and
  // whom the owner replaced. The mark the provider cited with is not shown: the chip stands for it.
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  await expect(answers.first()).not.toContainText("[E1]")
  // The search that led to it went by meaning as well, which the panel would say if it had not.
  await expect(answers.first()).not.toContainText("Keyword search only")
  // The chip behind the line is the issue, under the title its source gives it, and opens where it is from.
  const source = answers.first().getByRole("list", { name: "Sources" }).getByRole("listitem")
  await expect(source).toContainText([ISSUE_TITLE])
  await answers.first().getByRole("button", { name: "Source 1", exact: true }).click()
  await expect(source).toContainText(["linear ·"])
  await panel.screenshot({ path: test.info().outputPath("cited-answer.png"), animations: "disabled" })

  // The panel shows what the core holds, and the provider was sent the question once, with the issue as its first excerpt.
  const ids = (): Promise<string[]> => panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  const stored = await first.call("answer.get", { answerId: (await ids())[0] })
  expect(stored).toMatchObject({
    question: OWNER,
    state: "cited",
    lines: [{ kind: "headline", text: OWNER_LINE, citations: [1], screenOnly: false }],
    citations: [{ n: 1, source: "linear" }]
  })
  expect(sentAsText()).toMatchObject([{ question: OWNER, reply: `${OWNER_LINE} [E1]` }])
  expect(sentAsText()[0].excerpts[0].label).toContain(ISSUE_TITLE)
  // Open has the shell hand the system the address the core has for that source, which is the tracker's, and no other.
  const issue = await first.call("search.open", { chunkId: stored.citations[0].chunkId })
  expect(issue.url).toMatch(/^https:.*\/issue\/ENG-101$/)
  await source.getByRole("button", { name: "Open", exact: true }).click()
  await expect.poll(opened).toEqual([issue.url])

  // A question the sources say nothing of is put before no model: the provider is sent it to embed, and nothing else of it.
  await ask(panel, BUDGET)
  await expect(standing(panel, 1)).toHaveText("Not recorded · Nothing in your sources matches the question.")
  expect(sentToEmbed()).toContain(BUDGET)
  expect(sentAsText()).toHaveLength(1)

  // A core that is killed takes the answer it is working out with it, which the panel says of that answer at once.
  const firstPid = await coreProcessId(app)
  first.close()
  const held = models.holdReplies()
  await ask(panel, OWNER)
  await held.arrived
  await expect(standing(panel, 2)).toHaveText("Writing…")
  process.kill(firstPid, "SIGKILL")
  await expect(standing(panel, 2)).toHaveText("Interrupted · Kuroko's core stopped before the answer had ended. Ask again.")
  held.release()

  // The core started in its place holds no key of its own: the shell hands it the vault's again, and it answers. The
  // question is put to it with the button of the answer that went with the first core, and nothing is typed.
  await expect.poll(() => coreState(panel), { timeout: CORE_READY_MS }).toBe("ready")
  const second = await connectWhenServed(paths.socket)
  expect(second.hello.pid).toBe(await coreProcessId(app, firstPid))
  await expect(panel.getByRole("textbox", { name: "Question" })).toHaveValue("")
  await answers.nth(2).getByRole("button", { name: "Ask again" }).click()
  await expect(answers).toHaveCount(4)
  await expect(answers.nth(3)).toContainText(OWNER)
  await expect(standing(panel, 3)).toHaveText("Cited")
  await expect(answers.nth(3).getByText(OWNER_LINE)).toBeVisible()
  await expect(answers.nth(3).getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])
  expect(await second.call("answer.get", { answerId: (await ids())[2] })).toMatchObject({
    state: "failed",
    error: "interrupted",
    lines: []
  })

  // Once the key is removed the provider is sent nothing more: the answer fails, and its button leads to where a key goes.
  await openai.getByRole("button", { name: "Remove" }).click()
  await expect(openai.getByRole("status")).toHaveText("Not set")
  const sentWithTheKey = models.requests().length
  await showSection(settings, "Diagnostics")
  await ask(panel, OWNER)
  await expect(standing(panel, 4)).toHaveText(
    "Failed · No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings."
  )
  await answers.nth(4).getByRole("button", { name: "Open Settings" }).click()
  await expect(settings.getByRole("heading", { name: "Keys", exact: true, level: 1 })).toBeVisible()
  expect(await second.call("answer.get", { answerId: (await ids())[4] })).toMatchObject({ state: "failed", error: "not_configured" })
  expect(models.requests()).toHaveLength(sentWithTheKey)
  // Every request the provider was sent came with the key that was typed into Keys.
  expect(models.refused()).toBe(0)
  second.close()

  // What was asked, what was answered and what the sources say are content: no log has a word of them. The word
  // "migration" is not looked for, which the core's log says of its own database.
  await quitApp(app)
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor", "ENG-101", "billing", "budget"])).toEqual([])
  // The key was sealed in the vault and is removed from it: no file of the data folder has it, the logs least of all.
  expect(filesHolding(home, MODEL_KEY)).toEqual([])
})

test("an answer loses its lines, and what it showed of its sources, once a meeting its model was sent is deleted", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A client of the test's own names the scripted provider, hands the core its key, and holds a meeting that is kept.
  const core = await connectWhenServed(homePaths(home).socket)
  await core.call("settings.set", { changes: { "models.endpoints": { openai: models.url } } })
  await core.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  const { meetingId } = await core.call("session.start", { source: "transcript", keep: true, title: HAND_OVER_TITLE })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: HAND_OVER, startMs: 0, endMs: 4_000 })
  await core.call("session.finish", {})
  // The meeting is a source like any other once its line is cut into a piece a search finds.
  const found = async (): Promise<number> => (await core.call("search.query", { query: HAND_OVER_QUESTION })).hits.length
  await expect.poll(found, { timeout: CORE_READY_MS }).toBe(1)

  // The answer is written from the meeting, and names it among its sources.
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  await ask(panel, HAND_OVER_QUESTION)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(OWNER_LINE)).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([HAND_OVER_TITLE])

  // The meeting is deleted, and the core erases what the answer said with it. The panel was told of the meeting alone,
  // and shows the answer as the core then has it: that it was given, with no line and nothing of the meeting.
  await core.call("meetings.delete", { meetingId })
  await expect(standing(panel, 0)).toHaveText("Cited · Its lines are no longer kept: a source it was written from has been deleted.")
  await expect(answer).not.toContainText(OWNER_LINE)
  await expect(answer).not.toContainText(HAND_OVER_TITLE)
  await expect(answer).toContainText(HAND_OVER_QUESTION)
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({ state: "cited", lines: [] })
  core.close()
  // What was said in the meeting and what was answered from it are content: no log has a word of them.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("an answer is judged and stopped with its buttons, and a panel made again asks the core what a source is and opens it", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const opened = await noBrowser(app)
  const core = await answeringCore(home, models)
  await toolbar.getByTitle("Answers and chat").click()
  let panel = await windowAt(app, "#/chat")
  const stored = async (place: number) => {
    const ids = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
    return core.call("answer.get", { answerId: ids[place] })
  }
  const verdict = (name: "right" | "wrong"): Locator =>
    panel
      .getByRole("article")
      .first()
      .getByRole("button", { name: `This answer is ${name}` })

  // What the user makes of an answer is the core's to keep: a verdict shows as pressed once the core has it, and a
  // later one takes its place.
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(verdict("right")).toHaveAttribute("aria-pressed", "false")
  await expect(verdict("wrong")).toHaveAttribute("aria-pressed", "false")
  await verdict("right").click()
  await expect(verdict("right")).toHaveAttribute("aria-pressed", "true")
  expect((await stored(0)).verdict).toBe("right")
  await verdict("wrong").click()
  await expect(verdict("wrong")).toHaveAttribute("aria-pressed", "true")
  await expect(verdict("right")).toHaveAttribute("aria-pressed", "false")
  expect((await stored(0)).verdict).toBe("wrong")

  // An answer that is still worked out has Stop, which has the core give that answer up and no other: it ends as
  // stopped, with nothing left to press, and the answer before it stays as it was.
  const held = models.holdReplies()
  await ask(panel, OWNER)
  await held.arrived
  const running = panel.getByRole("article").nth(1)
  await expect(standing(panel, 1)).toHaveText("Writing…")
  await running.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(standing(panel, 1)).toHaveText("Stopped")
  await expect(running.getByRole("button")).toHaveCount(0)
  expect(await stored(1)).toMatchObject({ question: OWNER, state: "cancelled", lines: [] })
  expect(await stored(0)).toMatchObject({ state: "cited", lines: [{ text: OWNER_LINE }] })
  held.release()

  // The panel's window is gone and another is made, which reads both answers back from the core, the verdict with them.
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(() => app.windows().some((page) => page.url().endsWith("#/chat"))).toBe(false)
  await toolbar.getByTitle("Answers and chat").click()
  panel = await windowAt(app, "#/chat")
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(standing(panel, 1)).toHaveText("Stopped")
  await expect(verdict("wrong")).toHaveAttribute("aria-pressed", "true")
  await expect(verdict("right")).toHaveAttribute("aria-pressed", "false")

  // The core's store names a cited piece and its kind alone, so the source is listed by its kind. Opened, the core is
  // asked what it is, and Open hands the system the address the shell kept of it from when the answer was given.
  const source = panel.getByRole("article").first().getByRole("list", { name: "Sources" }).getByRole("listitem")
  await expect(source.getByText("linear", { exact: true })).toBeVisible()
  await expect(source).not.toContainText(ISSUE_TITLE)
  await source.getByRole("button").click()
  await expect(source).toContainText([ISSUE_TITLE])
  await expect(source).toContainText(["linear ·"])
  await panel.screenshot({ path: test.info().outputPath("answer-read-back.png"), animations: "disabled" })
  const issue = await core.call("search.open", { chunkId: (await stored(0)).citations[0].chunkId })
  expect(issue).toMatchObject({ title: ISSUE_TITLE, url: expect.stringMatching(/^https:/) })
  await source.getByRole("button", { name: "Open", exact: true }).click()
  await expect.poll(opened).toEqual([issue.url])
  core.close()
  // What was asked and answered, and what the source is called, are content: no log has a word of them.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor", "ENG-101", "billing"])).toEqual([])
})
