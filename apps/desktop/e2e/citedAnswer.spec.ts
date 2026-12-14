import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import {
  answeringCore,
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  deletedAtItsSource,
  filesHolding,
  loggedOf,
  MODEL_KEY,
  quitApp,
  SAMPLE_WORKSPACE,
  showSection,
  test,
  windowAt,
  windowCount
} from "./support"

/**
 * Who owns the billing migration of the sample workspace. The question names the issue, which is what brings the issue first
 * among the excerpts: by its words alone it finds what the chat and the design document say.
 */
const OWNER = "Who owns ENG-101, the billing migration?"
/** What the scripted provider answers that with: the owner, and in the form of a changed value whom the owner replaced and when. */
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** The issue that says so, as the tracker titles it. */
const ISSUE_TITLE = "ENG-101 Migrate billing to the new ledger service"
/** A plain question about one issue by its key, which the core answers from the issue's record with no search and no model. */
const RECORD_QUESTION = "Who owns ENG-101?"
/** The line the core composes from that record: the owner, since the day the tracker recorded the change, and the owner before. */
const RECORD_LINE = "Theo Brandt owns ENG-101 (since 2026-10-10; was Maya Okafor)"
/** The sample workspace's own question about the owner. It names no key, so the core searches it and puts it to the model. */
const BY_NAME = "Who owns the billing migration now?"
/** A question none of whose words is in the sample workspace: search by meaning still brings its chunks, and none of them answers it. */
const BUDGET = "What is the budget?"
/** A question about a general term, which the scripted provider answers from general knowledge, and the line it answers with. */
const GENERAL_QUESTION = "What is n-point jogging?"
const GENERAL_LINE = "N-point jogging teaches a robot where its tool's tip is, by jogging the tip to one point from several angles"
/** What the panel says of an answer that rests on general knowledge alone, and of a line marked as from it. */
const FROM_GENERAL_KNOWLEDGE = "It comes from general knowledge, not from your sources: nothing checked it."
const GENERAL_WHY = "This line comes from the model's general knowledge, not from your sources: nothing checked it."
/** What is said in a meeting of the test's own, which by itself answers who owns the migration. */
const HAND_OVER = "Theo Brandt owns the billing migration since 2026-10-10, before that it was Maya Okafor"
const HAND_OVER_QUESTION = "Who owns the billing migration?"
const HAND_OVER_TITLE = "Billing hand-over"
/** What the panel says of an answer whose lines the core erased, and in the place of one the core has no more. */
const LINES_GONE = "Cited · Its lines are no longer kept: a source it was written from has been deleted."
const ANSWER_GONE = "An answer that was here is no longer kept: the meeting it was asked in has been erased."
/** The issue of the sample workspace that says who owns the migration, as its tracker names it, and the tracker's file. */
const ISSUE = "issue:ENG-101"
const TRACKER = "linear.jsonl"
/** The design document of the sample workspace, which the question about the owner brings before the model as well. */
const DESIGN = "document:billing-migration-design"
const DESIGN_TITLE = "Billing migration design"
const DOCUMENTS = "docs.jsonl"
/**
 * A question the scripted provider answers only through a deeper search: its first reply says that one is needed, and a
 * search for its words finds the message that says why. It names no issue, so no tracker's record answers it.
 */
const WHY = "Why does dual-write run for two weeks before cutover?"
const WHY_LINE = "Dual-write runs for two weeks before cutover, as one week would not cover a full invoice cycle"
/** That message, as the sample workspace's chat names it, the title of the piece of the chat that holds it, and the chat's file. */
const WHY_MESSAGE = "message:C01/1792078500.000000"
const WHY_TITLE = "#billing-migration, 2026-10-15 15:30"
const CHAT = "slack.jsonl"
/** The channel that message was said in, as the chat names it. */
const WHY_CHANNEL = "C01"
/** What the panel says behind a line whose check confirmed it, as the title of that word. */
const CONFIRMED_WHY = "A second model found that this line's sources say it. That is its opinion, and no proof."
/** What it says behind a line the core wrote from a tracker's record, as the title of the words that say where it came from. */
const RECORD_WHY = "Kuroko wrote this line from the record its source keeps: no model wrote it, and none was asked to check it."
/** What it says behind a line that stands though its check found against it, and under the lines of its answer. */
const AGAINST_WHY = "A second model found that a source of this line says otherwise."
const FOUND_AGAINST =
  "Not confirmed: the check found that a source of a line says otherwise, or that something later replaced what it says. Read each such line with its source."
/** What it says in the place of a line that was taken back for it, and of an answer whose first line went so. */
const WITHDRAWN_WHY = "A second model found that a source of the line that was here says otherwise, so the line was taken back."
const NOTHING_HELD_UP = "Not recorded · The model's answer did not hold up against its sources, so none of it is shown."
/** What it says of an answer whose model read what the search found and found no answer there, and of one whose search found nothing. */
const MODEL_SAID_SO = "Not recorded · The model read what was found and said that the answer is not recorded there."
const NOTHING_FOUND = "Not recorded · Nothing in your sources matches the question."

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

/**
 * Has a chat of a workspace folder say that one of its conversations is private: each event of the chat's file there, which
 * `file` names, whose payload names that conversation is written again as private, and every other line is kept as it was.
 */
function madePrivate(workspace: string, file: string, containerId: string): void {
  const events = path.join(workspace, file)
  const lines = fs.readFileSync(events, "utf8").split("\n")
  const rewritten = lines.map((line) => {
    if (line === "") return line
    const event = JSON.parse(line) as { payload: { containerId?: string } | null }
    return event.payload?.containerId === containerId ? JSON.stringify({ ...event, visibility: "private" }) : line
  })
  fs.writeFileSync(events, rewritten.join("\n"))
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
  const sentAsChecks = () => models.requests().flatMap((request) => (request.kind === "check" ? [request] : []))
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
  // The line was shown first and then put to the provider's small model, which found that the issue says it: the panel
  // says so behind the line, and has no line to say of that it is not confirmed.
  const confirmed = answers.first().getByText("Confirmed", { exact: true })
  await expect(confirmed).toBeVisible()
  await expect(confirmed).toHaveAttribute("title", CONFIRMED_WHY)
  // It is given green, which no line that is not confirmed is: the class is read here, and what is drawn is for the eye.
  await expect(confirmed).toContainClass("text-emerald-300")
  await expect(answers.first()).not.toContainText("Not confirmed")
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
    lines: [
      {
        n: 1,
        kind: "headline",
        text: OWNER_LINE,
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "confirmed",
        reason: "supported"
      }
    ],
    citations: [{ n: 1, source: "linear" }]
  })
  expect(sentAsText()).toMatchObject([{ question: OWNER, reply: `${OWNER_LINE} [E1]` }])
  expect(sentAsText()[0].excerpts[0].label).toContain(ISSUE_TITLE)
  // The answer's one line was put to the provider once, by itself, with the question and the excerpt it cites.
  expect(sentAsChecks()).toMatchObject([{ question: OWNER, line: OWNER_LINE, cites: [1] }])
  expect(JSON.parse(sentAsChecks()[0].reply)).toMatchObject({ verdict: "SUPPORTED" })
  // Open has the shell hand the system the address the core has for that source, which is the tracker's, and no other.
  const issue = await first.call("search.open", { chunkId: stored.citations[0].chunkId })
  expect(issue.url).toMatch(/^https:.*\/issue\/ENG-101$/)
  await source.getByRole("button", { name: "Open", exact: true }).click()
  await expect.poll(opened).toEqual([issue.url])

  // A question the sources say nothing of is still put to the model, with the chunks nearest it by meaning, which in so small a
  // workspace are all of them. The stand-in finds no answer there, and says so.
  await ask(panel, BUDGET)
  await expect(standing(panel, 1)).toHaveText(MODEL_SAID_SO)
  expect(sentToEmbed()).toContain(BUDGET)
  expect(sentAsText()).toHaveLength(2)
  expect(sentAsText()[1]).toMatchObject({ question: BUDGET, reply: "NOT_RECORDED" })
  expect(sentAsText()[1].excerpts).toHaveLength(loaded.chunks)
  expect(sentAsChecks()).toHaveLength(1)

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
  // The answer that went with the first core had shown no line, so nothing of it was checked: this one's line is the second.
  expect(sentAsChecks()).toHaveLength(2)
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

test("an answer loses its lines, and what it showed of its sources, once a meeting its model was sent is deleted, and its question then finds nothing", async ({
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

  // The meeting is deleted, and the core erases what the answer said with it. The core names the answer, and the panel
  // shows it as the core then has it: that it was given, with no line and nothing of the meeting.
  await core.call("meetings.delete", { meetingId })
  await expect(standing(panel, 0)).toHaveText(LINES_GONE)
  await expect(answer).not.toContainText(OWNER_LINE)
  await expect(answer).not.toContainText(HAND_OVER_TITLE)
  await expect(answer).toContainText(HAND_OVER_QUESTION)
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({ state: "cited", lines: [] })

  // The meeting was all the sources held, and its line left the search with it: asked again, the question finds nothing. It is
  // put to the model all the same, with no excerpt, and the stand-in has nothing to cite.
  await ask(panel, HAND_OVER_QUESTION)
  await expect(standing(panel, 1)).toHaveText(NOTHING_FOUND)
  const asked = models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  expect(asked).toMatchObject([{ question: HAND_OVER_QUESTION }, { question: HAND_OVER_QUESTION, excerpts: [], reply: "NOT_RECORDED" }])
  core.close()
  // What was said in the meeting and what was answered from it are content: no log has a word of them.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("an answer loses its lines once an object its model was sent is deleted at its source, and no window is made for it", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A copy of the sample workspace, in which the test can have the tracker delete an issue. It goes with the data folder.
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  const core = await answeringCore(home, models, workspace)

  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(OWNER_LINE)).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])
  const windowsBefore = await windowCount(app, [toolbar, panel])

  // The tracker deletes the issue, and the next read of the workspace brings the deletion. No meeting changed, and no
  // core started: the core names the answer whose lines it erased, and the panel shows it as the core then has it.
  deletedAtItsSource(workspace, TRACKER, ISSUE)
  await core.call("dev.seed", { path: workspace })
  await expect(standing(panel, 0)).toHaveText(LINES_GONE)
  await expect(answer).not.toContainText(OWNER_LINE)
  await expect(answer).not.toContainText(ISSUE_TITLE)
  await expect(answer).toContainText(OWNER)
  expect(await windowCount(app, [toolbar, panel])).toBe(windowsBefore)
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({ state: "cited", lines: [] })
  core.close()
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("the steps of a deeper search stay under its answer, and go with its lines once the message its search found is deleted at its source", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A copy of the sample workspace, in which the test can have the chat delete a message. It goes with the data folder.
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  const core = await answeringCore(home, models, workspace)

  // The first reply says that the question needs a deeper search. Its first turn asks for a search, which finds the message
  // again among what the first search found, and the turn after it writes the line, citing the message.
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  const steps = answer.getByRole("listitem").filter({ hasText: "Searched for" })
  await ask(panel, WHY)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(WHY_LINE)).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([WHY_TITLE])
  // The search stays listed under the question once the answer has ended, as the core keeps it.
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  const stored = await core.call("answer.get", { answerId })
  expect(stored).toMatchObject({
    state: "cited",
    lines: [{ text: WHY_LINE, state: "confirmed" }],
    trail: [{ round: 1, tool: "search", say: WHY }]
  })
  await expect(steps).toHaveText(stored.trail.map(({ say, found }) => `Searched for ${say} · ${found} found`))
  // The provider was sent the question without tools once, then the deeper search's turns: the first was answered with the
  // search, and the one that brought back what the search showed with the line.
  expect(models.requests().filter(({ kind }) => kind === "text" || kind === "turn")).toMatchObject([
    { kind: "text", question: WHY, reply: "NEEDS_DEEP" },
    { kind: "turn", question: WHY, results: 0, searched: WHY },
    { kind: "turn", question: WHY, results: 1, searched: null, reply: expect.stringContaining(WHY_LINE) }
  ])

  // The chat deletes the message, and the next read of the workspace brings the deletion. The core erases the answer's
  // lines and its steps together and names the answer, and the panel shows the answer as the core then has it.
  deletedAtItsSource(workspace, CHAT, WHY_MESSAGE)
  await core.call("dev.seed", { path: workspace })
  await expect(standing(panel, 0)).toHaveText(LINES_GONE)
  await expect(answer).not.toContainText(WHY_LINE)
  await expect(steps).toHaveCount(0)
  await expect(answer).toContainText(WHY)
  expect(await core.call("answer.get", { answerId })).toMatchObject({ state: "cited", lines: [], trail: [] })
  core.close()
  // What was asked, searched for and answered is content: no log has a word of it.
  expect(loggedOf(home, ["dual-write", "two weeks", "invoice cycle"])).toEqual([])
})

test("an answer citing a private conversation marks its source Private, and a panel made again shows the mark once the source is opened", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // A copy of the sample workspace whose chat says that the channel of the message the deeper search finds is private.
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  madePrivate(workspace, CHAT, WHY_CHANNEL)
  const core = await answeringCore(home, models, workspace)

  // The search finds the message as it would in a public channel, and the row of the source it cites carries the mark.
  await toolbar.getByTitle("Answers and chat").click()
  let panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  await ask(panel, WHY)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(WHY_LINE)).toBeVisible()
  const cited = answer.getByRole("list", { name: "Sources" }).getByRole("listitem").filter({ hasText: WHY_TITLE })
  await expect(cited.getByText("Private", { exact: true })).toBeVisible()

  // The panel's window is gone and another is made, which reads the answer back from the core. Its store keeps no
  // visibility with an answer: the source is listed by its kind, with no mark until it is opened and the core is asked.
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(() => app.windows().some((page) => page.url().endsWith("#/chat"))).toBe(false)
  await toolbar.getByTitle("Answers and chat").click()
  panel = await windowAt(app, "#/chat")
  await expect(standing(panel, 0)).toHaveText("Cited")
  const source = panel.getByRole("article").first().getByRole("list", { name: "Sources" }).getByRole("listitem")
  await expect(source.getByText("slack", { exact: true })).toBeVisible()
  await expect(source).not.toContainText("Private")
  await source.getByRole("button").click()
  await expect(source).toContainText([WHY_TITLE])
  await expect(source.getByText("Private", { exact: true })).toBeVisible()
  core.close()
  // What was asked, searched for and answered is content: no log has a word of it, also of what the app wrote as it quit.
  await quitApp(app)
  expect(loggedOf(home, ["dual-write", "two weeks", "invoice cycle"])).toEqual([])
})

test("an answer whose lines are gone learns nothing more of its sources: one that is opened shows its kind, also once it is deleted in its turn", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  const core = await answeringCore(home, models, workspace)

  // The answer cites the issue, and its model was sent the design document as well, which no line of it cites.
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  const source = answer.getByRole("list", { name: "Sources" }).getByRole("listitem")
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(source).toContainText([ISSUE_TITLE])
  const [sent] = models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  expect(sent.excerpts.filter(({ label }) => label.includes(DESIGN_TITLE))).not.toEqual([])

  // The document is deleted at its source, and the answer loses its lines to that. The issue it cites is still there:
  // the panel names it by its kind, and the core says what it is to whoever asks.
  deletedAtItsSource(workspace, DOCUMENTS, DESIGN)
  await core.call("dev.seed", { path: workspace })
  await expect(standing(panel, 0)).toHaveText(LINES_GONE)
  await expect(source.getByText("linear", { exact: true })).toBeVisible()
  await expect(answer).not.toContainText(ISSUE_TITLE)
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  const [{ chunkId }] = (await core.call("answer.get", { answerId })).citations
  expect(await core.call("search.open", { chunkId })).toMatchObject({ title: ISSUE_TITLE })

  // Opened, the source shows its kind and no more: the panel asks the core nothing of it. The core names an answer
  // only as it loses its lines, so nothing would take a title back from this one when the issue is deleted as well.
  await source.getByRole("button").first().click()
  await expect(source.getByRole("button", { expanded: true })).toHaveCount(1)
  // The core answers a connection in the order it was asked: whatever the panel asked as the source opened is answered by now.
  await panel.evaluate(`window.api.core.call("answer.get", ${JSON.stringify({ answerId })})`)
  await expect(answer).not.toContainText(ISSUE_TITLE)
  deletedAtItsSource(workspace, TRACKER, ISSUE)
  await core.call("dev.seed", { path: workspace })
  await expect(core.call("search.open", { chunkId })).rejects.toMatchObject({ code: "not_found" })
  await expect(answer).not.toContainText(ISSUE_TITLE)
  await expect(source.getByText("linear", { exact: true }).first()).toBeVisible()
  core.close()
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("a line the check finds against stays as not confirmed, and leaves a mark in its place once withdrawing is switched on", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  // From here on the provider's small model says of every line put to it that the excerpt it cites says otherwise.
  models.findAgainstLines()

  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  const stored = async (place: number) => {
    const ids = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
    return core.call("answer.get", { answerId: ids[place] })
  }

  // As Kuroko ships, a line that was shown stays: the answer ends as it would have, and the line is marked as not
  // confirmed, with why behind the mark and under the lines. Nothing in the answer says that it is confirmed.
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  const mark = answers.first().getByText("Not confirmed", { exact: true })
  await expect(mark).toBeVisible()
  await expect(mark).toHaveAttribute("title", AGAINST_WHY)
  // It is given amber, plainly unlike the green of a line that is confirmed.
  await expect(mark).toContainClass("text-amber-200")
  await expect(answers.first().getByText("Confirmed", { exact: true })).toHaveCount(0)
  await expect(answers.first().getByText(FOUND_AGAINST)).toBeVisible()
  await panel.screenshot({ path: test.info().outputPath("line-not-confirmed.png"), animations: "disabled" })
  expect(await stored(0)).toMatchObject({
    state: "cited",
    lines: [{ n: 1, text: OWNER_LINE, citations: [1], state: "not_confirmed", reason: "contradicted" }]
  })

  // Withdrawing is no window's to switch on: a client of the test's own does it, as the command line would. The same
  // line is then taken back: its place says so and why, and holds nothing of what it said and no source of it.
  await core.call("settings.set", { changes: { "answer.withdraw": true } })
  await ask(panel, OWNER)
  await expect(standing(panel, 1)).toHaveText(NOTHING_HELD_UP)
  const taken = answers.nth(1)
  await expect(taken.getByText("Withdrawn", { exact: true })).toBeVisible()
  await expect(taken).toContainText(WITHDRAWN_WHY)
  await expect(taken.getByText(OWNER_LINE)).toHaveCount(0)
  await expect(taken).not.toContainText("Theo Brandt")
  await expect(taken.getByRole("list", { name: "Sources" })).toHaveCount(0)
  await expect(taken.getByText("Not confirmed", { exact: true })).toHaveCount(0)
  await panel.screenshot({ path: test.info().outputPath("line-withdrawn.png"), animations: "disabled" })
  expect(await stored(1)).toMatchObject({
    state: "not_recorded",
    reason: "unsupported",
    lines: [{ n: 1, kind: "headline", text: "", citations: [], state: "withdrawn", reason: "contradicted" }],
    citations: []
  })
  // The answer before it is as it was: the switch says what a check may take away from then on.
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  // Each of the two lines was put to the provider once, and found against by the excerpt it cites.
  const verdicts = models.requests().flatMap((request) => (request.kind === "check" ? [JSON.parse(request.reply) as unknown] : []))
  expect(verdicts).toMatchObject([{ verdict: "CONTRADICTED" }, { verdict: "CONTRADICTED" }])
  core.close()
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("an answer asked in a meeting leaves the panel when the meeting is erased, and the shell lists it and opens its sources no more", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  const opened = await noBrowser(app)
  // A meeting of the test's own client that is not kept, in which the other side asks who owns the migration.
  const { meetingId } = await core.call("session.start", { source: "transcript", keep: false })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: OWNER, startMs: 0, endMs: 4_000 })
  // The app asks in that meeting for what the other side said, before its panel is there: a page of the app's asks
  // over the bridge, as the panel's Answer button does, and the shell notes the answer as one the app asked for.
  const asked = await toolbar.evaluate<{ ok: boolean; result?: { answerId: string } }>(
    `window.api.core.call("answer.ask", { meetingId: ${JSON.stringify(meetingId)} })`
  )
  expect(asked.ok).toBe(true)

  // The panel is made afterwards and reads the answer back: the question is the line of the meeting.
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first()).toContainText(OWNER)
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  // A question typed outside the meeting, whose answer has nothing to do with it. The box asks in a meeting only while
  // one is live, so the meeting is paused first, and the panel has heard so once it offers to answer what was heard no more.
  const answerHeard = panel.getByRole("button", { name: "Answer", exact: true })
  await expect(answerHeard).toBeVisible()
  await core.call("session.pause", {})
  await expect(answerHeard).toHaveCount(0)
  await ask(panel, BUDGET)
  await expect(standing(panel, 1)).toHaveText(MODEL_SAID_SO)
  // It was sent the workspace's chunks and nothing of the meeting, which is not kept and so is no source.
  const [, budget] = models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  expect(budget).toMatchObject({ question: BUDGET, said: [], reply: "NOT_RECORDED" })
  expect(budget.excerpts.filter(({ text }) => text.includes(OWNER))).toEqual([])
  const [inMeeting, outside] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(inMeeting).toBe(asked.result?.answerId)
  // The shell opens the source the answer cites, while the core has the answer.
  const { citations } = await core.call("answer.get", { answerId: inMeeting })
  const cited = JSON.stringify({ answerId: inMeeting, n: citations[0]?.n })
  const open = (): Promise<boolean> => panel.evaluate<boolean>(`window.api.invoke("answers:open-source", ${cited})`)
  expect(await open()).toBe(true)
  expect(await opened()).toHaveLength(1)
  const windowsBefore = await windowCount(app, [toolbar, panel])

  // The meeting is discarded, and the answer asked in it goes with it. The core names the answer, and the panel has
  // one quiet line where it was: not its question, which was said in the meeting, nor its line. The other answer stays.
  await core.call("session.discard", {})
  const gone = panel.getByText(ANSWER_GONE)
  await expect(gone).toBeVisible()
  await expect(answers).toHaveCount(1)
  await expect(answers.first()).toContainText(BUDGET)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  const places = await Promise.all([gone.boundingBox(), answers.first().boundingBox()])
  expect(places[0]?.y).toBeLessThan(places[1]?.y ?? 0)
  expect(await windowCount(app, [toolbar, panel])).toBe(windowsBefore)
  // The shell has let go of it too: no window is listed it, and the source it cited is opened no more.
  expect(await panel.evaluate(`window.api.invoke("answers:ids")`)).toEqual([outside])
  expect(await open()).toBe(false)
  expect(await opened()).toHaveLength(1)
  await expect(core.call("answer.get", { answerId: inMeeting })).rejects.toMatchObject({ code: "not_found" })
  core.close()
  // What was asked in the meeting and what was answered are content: no log has a word of them.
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

test("a plain question about who owns an issue is answered from its record, with when it changed hands and who had it before, marked as from the record, and no model is asked", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  const sent = models.requests().length

  // The question asks who owns one issue and no more, so the core writes the line itself from the issue's record: the owner,
  // since when, and the one before. It cites the issue's own text.
  await ask(panel, RECORD_QUESTION)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(RECORD_LINE)).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])
  // No model wrote the line or checked it: in place of a check's word the panel says where it came from, in the green of a
  // line that is confirmed, since the record is its check. No word of a model's check is in the answer.
  const recorded = answer.getByText("From the record", { exact: true })
  await expect(recorded).toBeVisible()
  await expect(recorded).toHaveAttribute("title", RECORD_WHY)
  await expect(recorded).toContainClass("text-emerald-300")
  await expect(answer.getByText("Confirmed", { exact: true })).toHaveCount(0)
  await expect(answer).not.toContainText("Not confirmed")
  await panel.screenshot({ path: test.info().outputPath("line-from-the-record.png"), animations: "disabled" })
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({
    question: RECORD_QUESTION,
    state: "cited",
    lines: [
      {
        n: 1,
        kind: "headline",
        text: RECORD_LINE,
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "confirmed",
        reason: "record"
      }
    ],
    citations: [{ n: 1, source: "linear" }]
  })
  // Nothing was searched, so the provider was sent nothing for it: no question, no check, and not the question to embed.
  expect(models.requests()).toHaveLength(sent)
  core.close()
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor", "ENG-101"])).toEqual([])
})

test("a question general knowledge answers is answered so where the sources say nothing of it, its line marked General knowledge and checked by no model", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  const sent = models.requests().length

  // The stand-in knows what the term means, and says so citing general knowledge. The panel marks the line as such, says
  // under it that the answer rests on none of the user's sources, and lists no source.
  await ask(panel, GENERAL_QUESTION)
  await expect(standing(panel, 0)).toHaveText(`Partial · ${FROM_GENERAL_KNOWLEDGE}`)
  await expect(answer.getByText(GENERAL_LINE)).toBeVisible()
  const marked = answer.getByText("General knowledge", { exact: true })
  await expect(marked).toBeVisible()
  await expect(marked).toHaveAttribute("title", GENERAL_WHY)
  await expect(answer.getByRole("list", { name: "Sources" })).toHaveCount(0)
  await panel.screenshot({ path: test.info().outputPath("general-knowledge.png"), animations: "disabled" })
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({
    question: GENERAL_QUESTION,
    state: "partial",
    lines: [{ n: 1, kind: "headline", text: GENERAL_LINE, citations: [], screenOnly: false, general: true, meeting: false }],
    citations: []
  })
  // The question went to the model once, and its line to no check: there is no source it could be held to.
  const since = models.requests().slice(sent)
  expect(since.filter(({ kind }) => kind === "text")).toMatchObject([{ question: GENERAL_QUESTION, reply: `${GENERAL_LINE} [G]` }])
  expect(since.filter(({ kind }) => kind === "check")).toEqual([])
  core.close()
  expect(loggedOf(home, [GENERAL_LINE])).toEqual([])
})

test("the owner question that names no key is answered from the issue among the excerpts, whose history says when it changed hands and who had it before, and its line is confirmed", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answer = panel.getByRole("article").first()
  const sent = models.requests().length

  // The search finds the issue by its words, and the model is sent it as an excerpt, with no record of it. Of what it is sent,
  // the issue's history alone holds both owners and the day the issue changed hands: the provider's line cites it.
  await ask(panel, BY_NAME)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answer.getByText(OWNER_LINE)).toBeVisible()
  await expect(answer.getByText("Confirmed", { exact: true })).toBeVisible()
  await expect(answer.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])

  // The search by meaning ranks by the stand-in's own vectors, so the issue's number is read from what the model was sent.
  const since = models.requests().slice(sent)
  const asked = since.flatMap((request) => (request.kind === "text" ? [request] : []))
  expect(asked).toHaveLength(1)
  expect(asked[0].excerpts.filter(({ label }) => label.includes("record of the issue"))).toEqual([])
  const issue = asked[0].excerpts.find(({ label }) => label.includes(`title: ${ISSUE_TITLE}`))
  if (issue === undefined) throw new Error("the model was sent no excerpt of the issue")
  expect(asked).toMatchObject([{ question: BY_NAME, reply: `${OWNER_LINE} [E${issue.n}]` }])
  // The line was put to the provider once, with the issue it cites, whose history says what the line says.
  const checks = since.flatMap((request) => (request.kind === "check" ? [request] : []))
  expect(checks).toMatchObject([{ question: BY_NAME, line: OWNER_LINE, cites: [issue.n] }])
  expect(JSON.parse(checks[0].reply)).toMatchObject({ verdict: "SUPPORTED" })
  const [answerId] = await panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
  expect(await core.call("answer.get", { answerId })).toMatchObject({
    question: BY_NAME,
    state: "cited",
    lines: [
      {
        n: 1,
        kind: "headline",
        text: OWNER_LINE,
        citations: [issue.n],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "confirmed",
        reason: "supported"
      }
    ],
    citations: [{ n: issue.n, source: "linear" }]
  })
  core.close()
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})
