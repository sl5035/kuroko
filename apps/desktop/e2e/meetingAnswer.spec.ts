import { expect, type Locator, type Page } from "@playwright/test"
import { homePaths } from "@kuroko/core/client"
import {
  answeringCore,
  connectWhenServed,
  CORE_READY_MS,
  hearingCore,
  loggedOf,
  MODEL_KEY,
  SCRIPTED_LINE,
  showSection,
  startedOnStandInMicrophone,
  test,
  windowAt,
  windowCount
} from "./support"
import { audioInputHeldBack } from "./support/microphone"

/** Long enough for a window to be made, its page loaded and a microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000
/** Long enough for a line of the microphone, which the core holds a second for its echo filter, on a busy machine. */
const LINE_SHOWN_MS = 20_000

/** What the other side asks in a meeting, which the scripted provider answers from the sample workspace with its source. */
const OWNER = "Who owns ENG-101, the billing migration?"
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
const ISSUE_TITLE = "ENG-101 Migrate billing to the new ledger service"
/** What the other side says before that, and what the user says after it: the last line of the meeting is the user's own. */
const BEFORE = "The cutover is on Friday."
const MINE = "let me ask the wombat"
const MEETING_TITLE = "Cutover check-in"
/** A question none of whose words is in the sample workspace: search by meaning still brings its chunks, and none of them answers it. */
const BUDGET = "What is the budget?"
/** What the panel says when the core found nothing of the other side's to take as the question. */
const NOTHING_HEARD =
  "Kuroko heard nothing from the other side in the last two minutes, so there is no question to answer. Type your question instead."
/** What the panel says in the place of an answer that went with the meeting it was asked in. */
const ANSWER_GONE = "An answer that was here is no longer kept: the meeting it was asked in has been erased."
/** What the other side says of the migration, its question about that, whose subject only the line before it names, and what it says next. */
const SLIPPED = "The billing migration slipped again."
const WHO_OWNS_IT = "who owns it"
const NEXT = "next up is the heron count"
/** What the panel says of an answer whose model was sent what the search found, and said that it does not answer. */
const MODEL_SAID_NOT = "Not recorded · The model read what was found and said that the answer is not recorded there."

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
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

/** The button that has the core answer what was heard: the one of the tab the panel shows. */
function answerButton(panel: Page): Locator {
  return panel.getByRole("button", { name: "Answer", exact: true })
}

/** The ids of the answers the shell lists as the app's own. */
function askedByTheApp(panel: Page): Promise<string[]> {
  return panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
}

test("Answer has the core answer the last thing the other side said, shown as heard, and nothing is answered before it is pressed", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  // The question asked before the meeting goes to the model with the chunks nearest it, every chunk of so small a workspace,
  // and no conversation: it is held apart here, and those asked in the meeting are counted from none.
  const sentBefore = () => models.requests().flatMap((request) => (request.kind === "text" && request.question === BUDGET ? [request] : []))
  const sentAsText = () => models.requests().flatMap((request) => (request.kind === "text" && request.question !== BUDGET ? [request] : []))
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")

  // No meeting is live: nothing offers to answer what was heard, and a question is asked as it always was.
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()
  await expect(answerButton(panel)).toHaveCount(0)
  await ask(panel, BUDGET)
  await expect(standing(panel, 0)).toHaveText(MODEL_SAID_NOT)
  const { vectors } = await core.call("health", {})
  expect(sentBefore()).toMatchObject([{ said: [], reply: "NOT_RECORDED" }])
  expect(sentBefore()[0].excerpts).toHaveLength(vectors.embedded)

  // A meeting that a client of the test's own runs and keeps, so its lines need no audio. The other side asks who owns
  // the migration, and the user says something after it: the microphone's line is stored a second late.
  const { meetingId } = await core.call("session.start", { source: "transcript", keep: true, title: MEETING_TITLE })
  const say = (channel: "microphone" | "system", text: string, startMs: number, endMs: number) =>
    core.call("session.transcriptEvent", { kind: "final", channel, text, startMs, endMs })
  await say("system", BEFORE, 0, 1_500)
  await say("system", OWNER, 2_000, 5_000)
  await say("microphone", MINE, 5_500, 6_500)
  const stored = async (): Promise<number> => (await core.call("meetings.get", { meetingId })).lines.length
  await expect.poll(stored, { timeout: LINE_SHOWN_MS }).toBe(3)
  // The meeting is kept, so its lines are a source as they are stored: a search finds the very question among them.
  const searched = async (): Promise<string[]> => (await core.call("search.query", { query: OWNER })).hits.map(({ source }) => source)
  await expect.poll(searched, { timeout: CORE_READY_MS }).toContain("meeting")

  // The meeting is live, so the button is there. A question was heard, and nothing answers it unasked: the panel has
  // the one answer it had, the shell lists no other, and the provider was sent no question.
  await expect(answerButton(panel)).toBeVisible()
  await expect(answers).toHaveCount(1)
  expect(await askedByTheApp(panel)).toHaveLength(1)
  expect(sentAsText()).toEqual([])
  const windowsBefore = await windowCount(app, [toolbar, panel])

  // Pressed, the core takes the last thing the other side said, and never the user's own line after it. The panel
  // shows that question as heard, over the answer and its source, and marks the question that was typed as the user's.
  await answerButton(panel).click()
  const heard = answers.nth(1)
  await expect(standing(panel, 1)).toHaveText("Cited")
  await expect(heard.getByText("Heard", { exact: true })).toBeVisible()
  await expect(heard).toContainText(OWNER)
  await expect(heard).not.toContainText(MINE)
  await expect(heard.getByText(OWNER_LINE)).toBeVisible()
  await expect(heard.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])
  await expect(answers.first().getByText("You", { exact: true })).toBeVisible()
  await expect(answers.first().getByText("Heard", { exact: true })).toHaveCount(0)
  // No window was made for the answer that arrived. That none takes the focus is checked where a screen lets it be read.
  expect(await windowCount(app, [toolbar, panel])).toBe(windowsBefore)
  // The model was sent the meeting's lines as what was said so far: context, not evidence. No excerpt holds one, though a search
  // finds them, and the line cites the issue. The sample's own meeting is a source, so the lines are looked for, not the kind.
  const conversation = [`Them: ${BEFORE}`, `Them: ${OWNER}`, `You: ${MINE}`]
  expect(sentAsText()).toMatchObject([{ question: OWNER, said: conversation, reply: `${OWNER_LINE} [E1]` }])
  expect(sentAsText()[0].excerpts.filter(({ text }) => [BEFORE, OWNER, MINE].some((line) => text.includes(line)))).toEqual([])
  expect(sentAsText()[0].excerpts[0].label).toContain(ISSUE_TITLE)
  await panel.screenshot({ path: test.info().outputPath("heard.png") })

  // The transcript has the button under it as well. Pressed there, the panel goes to the answer once the core has
  // taken the question: an answer is on screen only while its tab is.
  await panel.getByRole("button", { name: "Transcript", exact: true }).click()
  await expect(panel.getByTitle("What to transcribe")).toBeVisible()
  await panel.screenshot({ path: test.info().outputPath("transcript.png") })
  await answerButton(panel).click()
  await expect(standing(panel, 2)).toHaveText("Cited")
  await expect(answers.nth(2).getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.nth(2).getByText(OWNER_LINE)).toBeVisible()
  await expect(panel.getByRole("textbox", { name: "Question" })).toBeVisible()

  // A question typed while the meeting is live is asked in it: the model is sent what was said so far with that one too.
  await ask(panel, OWNER)
  await expect(standing(panel, 3)).toHaveText("Cited")
  await expect(answers.nth(3).getByText("You", { exact: true })).toBeVisible()
  expect(sentAsText()).toMatchObject([{ said: conversation }, { said: conversation }, { question: OWNER, said: conversation }])

  // The meeting is finished and kept. Nothing is heard any more, so the button goes, and the answers asked in it stay.
  await core.call("session.finish", {})
  await expect(answerButton(panel)).toHaveCount(0)
  await expect(answers).toHaveCount(4)

  // The user deletes the meeting in Settings, and the three answers asked in it go with it: each leaves one quiet line
  // in its place, and nothing of what was said. The question asked before the meeting stays, and is all the shell lists.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Meetings")
  await settings.getByRole("button", { name: new RegExp(MEETING_TITLE) }).click()
  await settings.getByRole("button", { name: "Delete this meeting…" }).click()
  await settings.getByRole("button", { name: "Delete meeting" }).click()
  await expect(panel.getByText(ANSWER_GONE)).toHaveCount(3)
  await expect(answers).toHaveCount(1)
  await expect(answers.first()).toContainText(BUDGET)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  expect(await askedByTheApp(panel)).toHaveLength(1)
  core.close()
  // What was said in the meeting and what was answered are content: no log has a word of them.
  expect(loggedOf(home, [BEFORE, MINE, "Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("a question that was heard is asked again in its meeting, also while that meeting is paused, and both answers go when it is erased", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  const sentAsText = () => models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")

  // A meeting of the test's own client that is not kept, in which the other side asks who owns the migration. The core
  // has no key for its model then, so the answer to what was heard fails, and offers to be asked again.
  await core.call("session.start", { source: "transcript", keep: false })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: OWNER, startMs: 0, endMs: 3_000 })
  await core.call("secrets.set", { name: "openai.apiKey", value: null })
  await answerButton(panel).click()
  const again = answers.first().getByRole("button", { name: "Ask again" })
  await expect(again).toBeVisible()
  await expect(answers.first().getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.first()).toContainText(OWNER)
  expect(sentAsText()).toEqual([])

  // The meeting is paused, so the box would ask outside it now, and the key is back. The question is the meeting's
  // line still: asked again, it is put in that meeting, with what was said there, and is marked as heard.
  await core.call("session.pause", {})
  await expect(answerButton(panel)).toHaveCount(0)
  await core.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  await again.click()
  await expect(standing(panel, 1)).toHaveText("Cited")
  await expect(answers.nth(1).getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.nth(1).getByText(OWNER_LINE)).toBeVisible()
  expect(sentAsText()).toMatchObject([{ question: OWNER, said: [`Them: ${OWNER}`] }])
  const asked = await askedByTheApp(panel)
  expect(asked).toHaveLength(2)

  // The meeting is discarded, and nothing the other side said in it stays: both answers leave the panel, the shell
  // lists neither, and the core has neither.
  await core.call("session.discard", {})
  await expect(panel.getByText(ANSWER_GONE)).toHaveCount(2)
  await expect(answers).toHaveCount(0)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  expect(await askedByTheApp(panel)).toEqual([])
  for (const answerId of asked) await expect(core.call("answer.get", { answerId })).rejects.toMatchObject({ code: "not_found" })
  core.close()
  // What was asked in the meeting and what was answered are content: no log has a word of them.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("in a meeting started with Listen the user's own speech is never taken as the question, and a typed question is asked in the meeting and goes with it", async ({
  home,
  stt,
  models,
  launchApp
}) => {
  // Behind a locked screen or under a closed lid macOS starts no audio input: a meeting runs, and nothing is heard in it.
  const hears = !audioInputHeldBack()
  const { app, toolbar } = await startedOnStandInMicrophone(launchApp)
  const hearing = await hearingCore(home, stt)
  const core = await answeringCore(home, models)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  // The question asked before the meeting goes to the model with the chunks nearest it, every chunk of so small a workspace,
  // and no conversation: it is held apart here, and those asked in the meeting are counted from none.
  const sentBefore = () => models.requests().flatMap((request) => (request.kind === "text" && request.question === BUDGET ? [request] : []))
  const sentAsText = () => models.requests().flatMap((request) => (request.kind === "text" && request.question !== BUDGET ? [request] : []))
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")

  // A question asked before the meeting is asked in none.
  await ask(panel, BUDGET)
  await expect(standing(panel, 0)).toHaveText(MODEL_SAID_NOT)
  await expect(answerButton(panel)).toHaveCount(0)
  const { vectors } = await core.call("health", {})
  expect(sentBefore()).toMatchObject([{ said: [], reply: "NOT_RECORDED" }])
  expect(sentBefore()[0].excerpts).toHaveLength(vectors.embedded)

  // Listen starts the shell's own meeting, which is not kept. The panel shows its transcript, with the button under it.
  await toolbar.getByRole("switch", { name: "Don't keep this meeting" }).click()
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(answerButton(panel)).toBeVisible()
  if (hears) {
    // Only the microphone is captured, and the microphone is the user: what the provider says of it is the user's own line.
    await expect.poll(() => stt.heard().streams, { timeout: CAPTURE_READY_MS }).toBe(1)
    stt.say(SCRIPTED_LINE, "final")
    await expect(panel.locator(`span:text-is("You") + div p`)).toHaveText([SCRIPTED_LINE], { timeout: LINE_SHOWN_MS })
    // A line joins the conversation when the core has stored it, which for the microphone is a second after it was said.
    const storedLines = async (): Promise<number[]> => (await core.call("meetings.list", {})).meetings.map(({ lines }) => lines)
    await expect.poll(storedLines, { timeout: LINE_SHOWN_MS }).toEqual([1])
  }

  // The other side said nothing, so there is no question to take: the user's own line never is one. The panel says so
  // where the user is, and nothing else happens: the transcript stays, no answer is added and no model is asked.
  await answerButton(panel).click()
  await expect(panel.getByRole("status")).toHaveText(NOTHING_HEARD)
  await expect(panel.getByTitle("What to transcribe")).toBeVisible()
  await panel.screenshot({ path: test.info().outputPath("nothing-heard.png") })
  expect(await askedByTheApp(panel)).toHaveLength(1)
  expect(sentAsText()).toEqual([])

  // The box is on the Answers tab, with a button of its own. A question typed there is asked in the meeting: the model
  // is sent what was said so far with it, which is the user's line where audio flows.
  await panel.getByRole("button", { name: "Answers", exact: true }).click()
  await expect(answerButton(panel)).toBeVisible()
  await expect(answers).toHaveCount(1)
  await ask(panel, OWNER)
  await expect(standing(panel, 1)).toHaveText("Cited")
  await expect(answers.nth(1).getByText(OWNER_LINE)).toBeVisible()
  expect(sentAsText()).toMatchObject([{ question: OWNER, said: hears ? [`You: ${SCRIPTED_LINE}`] : [] }])

  // Stop erases a meeting that is not kept, and the answer asked in it goes with it. The button goes with the meeting,
  // and the answer asked before it stays.
  await toolbar.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  await expect(answerButton(panel)).toHaveCount(0)
  await expect(panel.getByText(ANSWER_GONE)).toBeVisible()
  await expect(answers).toHaveCount(1)
  await expect(answers.first()).toContainText(BUDGET)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  expect(await askedByTheApp(panel)).toHaveLength(1)
  hearing.close()
  core.close()
  // What was said, asked and answered is content: no log has a word of it.
  expect(loggedOf(home, [SCRIPTED_LINE, "Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("a short question that was heard is asked again as it was heard: searched with the line the other side said before it, whatever it has said since", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  const sentAsText = () => models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  /** Every text the provider was asked to turn into a vector: what a search is asked is one of them. */
  const embedded = () => models.requests().flatMap((request) => (request.kind === "embeddings" ? request.texts : []))
  await toolbar.getByTitle("Answers and chat").click()
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")

  // A meeting of the test's own client that is not kept. The other side names the migration and then asks about "it":
  // only the line before the question says what it is about. The core has no key for its model, so the answer fails.
  await core.call("session.start", { source: "transcript", keep: false })
  const say = (text: string, startMs: number, endMs: number) =>
    core.call("session.transcriptEvent", { kind: "final", channel: "system", text, startMs, endMs })
  await say(SLIPPED, 0, 2_000)
  await say(WHO_OWNS_IT, 2_500, 4_000)
  await core.call("secrets.set", { name: "openai.apiKey", value: null })
  await answerButton(panel).click()
  const again = answers.first().getByRole("button", { name: "Ask again" })
  await expect(again).toBeVisible()
  await expect(answers.first().getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.first()).toContainText(WHO_OWNS_IT)
  expect(sentAsText()).toEqual([])

  // The other side goes on to something else, and the key is back. Asked again, the question is the line it was: the
  // search is asked it with the line before it, and not with what the other side said last, nor with the question twice.
  await say(NEXT, 5_000, 7_000)
  await core.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  await again.click()
  await expect(standing(panel, 1)).toHaveText(MODEL_SAID_NOT)
  await expect(answers.nth(1).getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.nth(1)).toContainText(WHO_OWNS_IT)
  expect(embedded().filter((text) => text.endsWith(WHO_OWNS_IT))).toEqual([`${SLIPPED} ${WHO_OWNS_IT}`])
  // So the search found what the sources hold of the migration, and the model was sent it with the meeting's lines.
  const conversation = [`Them: ${SLIPPED}`, `Them: ${WHO_OWNS_IT}`, `Them: ${NEXT}`]
  expect(sentAsText()).toMatchObject([{ question: WHO_OWNS_IT, said: conversation }])
  expect(sentAsText()[0].excerpts.some(({ text }) => text.includes("billing"))).toBe(true)
  core.close()
  // What was said in the meeting is content: no log has a word of it.
  expect(loggedOf(home, ["billing", "slipped", "heron"])).toEqual([])
})

test("a panel that was made since asks a question that was heard again in its meeting too, and that answer goes with the meeting", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await answeringCore(home, models)
  const sentAsText = () => models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
  await toolbar.getByTitle("Answers and chat").click()
  let panel = await windowAt(app, "#/chat")

  // A meeting of the test's own client that is not kept, in which the answer to what was heard fails for want of a key.
  await core.call("session.start", { source: "transcript", keep: false })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: OWNER, startMs: 0, endMs: 3_000 })
  await core.call("secrets.set", { name: "openai.apiKey", value: null })
  await answerButton(panel).click()
  await expect(panel.getByRole("article").first().getByRole("button", { name: "Ask again" })).toBeVisible()

  // The meeting is paused and the key is back. The panel's window is gone and another is made, which reads the answer
  // back from the core: that says what was asked, and neither where nor how.
  await core.call("session.pause", {})
  await core.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(() => app.windows().some((page) => page.url().endsWith("#/chat"))).toBe(false)
  await toolbar.getByTitle("Answers and chat").click()
  panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  await expect(answers.first()).toContainText(OWNER)

  // Asked again from that window, the question is put in its meeting all the same, with what was said there: the core
  // knows where it was asked. The question is a line of that meeting, and is stored nowhere else.
  await answers.first().getByRole("button", { name: "Ask again" }).click()
  await expect(standing(panel, 1)).toHaveText("Cited")
  await expect(answers.nth(1).getByText(OWNER_LINE)).toBeVisible()
  expect(sentAsText()).toMatchObject([{ question: OWNER, said: [`Them: ${OWNER}`] }])
  const asked = await askedByTheApp(panel)
  expect(asked).toHaveLength(2)

  // The meeting is discarded, and nothing the other side said in it stays: both answers leave the panel, the shell
  // lists neither, and the core has neither.
  await core.call("session.discard", {})
  await expect(panel.getByText(ANSWER_GONE)).toHaveCount(2)
  await expect(answers).toHaveCount(0)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  expect(await askedByTheApp(panel)).toEqual([])
  for (const answerId of asked) await expect(core.call("answer.get", { answerId })).rejects.toMatchObject({ code: "not_found" })
  core.close()
  // What was asked in the meeting and what was answered are content: no log has a word of them.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor"])).toEqual([])
})

test("what the panel says of an Answer that found nothing to answer goes once it holds no more: when the meeting is paused, and when the other side speaks", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await connectWhenServed(homePaths(home).socket)

  // A meeting of the test's own client in which nothing is said yet. Answer, pressed under the transcript, finds no
  // question to take, and the panel says so there.
  await core.call("session.start", { source: "transcript", keep: false })
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await answerButton(panel).click()
  await expect(panel.getByRole("status")).toHaveText(NOTHING_HEARD)

  // The meeting is paused: nothing is heard in it, so nothing is said of what was heard. It is not said again either
  // once the meeting is live again, on neither tab.
  await core.call("session.pause", {})
  await expect(answerButton(panel)).toHaveCount(0)
  await expect(panel.getByText(NOTHING_HEARD)).toHaveCount(0)
  await core.call("session.resume", {})
  await expect(answerButton(panel)).toBeVisible()
  await expect(panel.getByText(NOTHING_HEARD)).toHaveCount(0)

  // Pressed again, it is refused again. Then the other side says something: there is a question to answer now, and the
  // panel says no more that there is none.
  await answerButton(panel).click()
  await expect(panel.getByRole("status")).toHaveText(NOTHING_HEARD)
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: BEFORE, startMs: 0, endMs: 1_500 })
  await expect(panel.getByText(BEFORE, { exact: true })).toBeVisible()
  await expect(panel.getByText(NOTHING_HEARD)).toHaveCount(0)
  await core.call("session.discard", {})
  core.close()
  // What was said in the meeting is content: no log has a word of it.
  expect(loggedOf(home, [BEFORE])).toEqual([])
})
