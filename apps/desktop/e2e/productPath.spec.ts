import { expect, type Locator, type Page } from "@playwright/test"
import { homePaths, type CoreConnection } from "@kuroko/core/client"
import {
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  filesHolding,
  loggedOf,
  MODEL_KEY,
  quitApp,
  SAMPLE_WORKSPACE,
  SCRIPTED_KEY,
  SCRIPTED_LINE,
  showSection,
  startedOnStandInMicrophone,
  test,
  toolbarFitted,
  windowAt
} from "./support"
import { audioInputHeldBack } from "./support/microphone"
import type { ScriptedModelServer } from "./support/modelServer"
import type { ScriptedSttServer } from "./support/sttServer"

/** Long enough for a window to be made, its page loaded and a microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000
/** Long enough for a line of the microphone, which the core holds a second for its echo filter, on a busy machine. */
const LINE_SHOWN_MS = 20_000

/** What the other side says in a meeting before it asks, and what the user says after: the last line is the user's own. */
const BEFORE = "the cutover is on friday"
const MINE = "let me ask the wombat"
/** A word of the user's line, and a word of the line the scripted speech-to-text provider says. No source holds either. */
const MINE_WORD = "wombat"
const SCRIPTED_WORD = "quokka"
/**
 * What the other side asks. It names the issue, which brings the tracker's own record among the excerpts: by its
 * words alone the question finds what the chat and the design document say.
 */
const OWNER = "Who owns ENG-101, the billing migration, now?"
/** What the scripted provider answers that with: the owner, and in the form of a changed value whom the owner replaced and when. */
const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
/** The issue that says so, as the tracker titles it. */
const ISSUE_TITLE = "ENG-101 Migrate billing to the new ledger service"
/** A question that says what it is about only with what was said before it. The scripted provider has no reply for it. */
const FOLLOW_UP = "when is it due?"
const MEETING_TITLE = "Cutover check-in"

/** What the panel says of an answer whose model read the excerpts and found no answer in them. */
const MODEL_SAID_SO = "Not recorded · The model read what was found and said that the answer is not recorded there."
/** What the panel says of an answer whose core went before it had ended. */
const INTERRUPTED = "Interrupted · Kuroko's core stopped before the answer had ended. Ask again."
/** What the toolbar and the transcript tab say while the app's own meeting waits for a core. */
const CORE_LOST = "Kuroko's core stopped. The meeting carries on once it is running again."
/** What the toolbar says of the switch beside Listen while it is on. */
const NOT_KEEPING = "The next meeting is used live and then erased. Nothing of it can be searched later."
/** What the panel says in the place of an answer that went with the meeting it was asked in. */
const ANSWER_GONE = "An answer that was here is no longer kept: the meeting it was asked in has been erased."
/** What the transcript tab says while no meeting is in session. */
const NO_MEETING = /^The live transcript shows here while listening\./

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

/** The lines a window shows beside a speaker's name, in the order it shows them. */
function saidBy(window: Page, name: "You" | "Them"): Locator {
  return window.locator(`span:text-is("${name}") + div p`)
}

/** The ids of the answers the shell lists as the app's own. */
function askedByTheApp(panel: Page): Promise<string[]> {
  return panel.evaluate<string[]>(`window.api.invoke("answers:ids")`)
}

/** The text requests the scripted model provider served, in the order they came. */
function sentAsText(models: ScriptedModelServer) {
  return models.requests().flatMap((request) => (request.kind === "text" ? [request] : []))
}

/** The names the core holds a key under, in the protocol's order. */
async function keysHeld(core: CoreConnection): Promise<string[]> {
  const { secrets } = await core.call("secrets.status", {})
  return secrets.filter(({ set }) => set).map(({ name }) => name)
}

/**
 * The sources of the pieces of text a search finds by a word. A search by meaning is left out: it brings its nearest
 * text however far that lies, and so says nothing of whether a word is held.
 */
async function foundByWord(core: CoreConnection, word: string): Promise<string[]> {
  const { hits } = await core.call("search.query", { query: word, legs: ["keyword"] })
  return hits.map(({ source }) => source)
}

/** Has the client that runs a meeting say a finished line in it, as a replay does: such a line needs no audio. */
function say(core: CoreConnection, channel: "microphone" | "system", text: string, startMs: number, endMs: number): Promise<unknown> {
  return core.call("session.transcriptEvent", { kind: "final", channel, text, startMs, endMs })
}

/**
 * Sets the app up to listen and to answer: a client of the test's own names the scripted providers and loads the sample
 * workspace, which no window may, and both keys are typed into Keys. Hands that client back once every chunk has its vector.
 */
async function setUp(home: string, settings: Page, models: ScriptedModelServer, stt: ScriptedSttServer): Promise<CoreConnection> {
  const core = await connectWhenServed(homePaths(home).socket)
  await core.call("settings.set", { changes: { "models.endpoints": { openai: models.url }, "stt.endpoints": { deepgram: stt.url } } })
  const loaded = await core.call("dev.seed", { path: SAMPLE_WORKSPACE })
  await showSection(settings, "Keys")
  for (const [provider, key] of [
    ["OpenAI", MODEL_KEY],
    ["Deepgram", SCRIPTED_KEY]
  ]) {
    const row = settings.getByRole("form", { name: provider })
    await row.getByLabel(`${provider} key`).fill(key)
    await row.getByRole("button", { name: "Save" }).click()
    await expect(row.getByRole("status")).toHaveText("Saved")
  }
  await expect
    .poll(async () => (await core.call("health", {})).vectors, { timeout: CORE_READY_MS })
    .toEqual({ embedded: loaded.chunks, waiting: 0 })
  return core
}

test("on keys typed into Settings, Answer shows what the other side asked in a meeting over its cited answer, and a question typed after it reaches the model with what was said", async ({
  home,
  launchApp,
  models,
  stt
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // The shell hands a key over at once only to a core it has reached itself.
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  const core = await setUp(home, settings, models, stt)
  // The shell alone handed the core its keys, and with them the core can answer, embed and listen.
  expect(await keysHeld(core)).toEqual(["openai.apiKey", "deepgram.apiKey"])
  expect(await core.call("health", {})).toMatchObject({ sttProvider: "deepgram", models: { answer: true, embedding: true } })

  // A client of the test's own runs a meeting that is kept and says its words itself, so the meeting needs no audio.
  // The other side says something and asks who owns the migration, and the user speaks after it.
  const { meetingId } = await core.call("session.start", { source: "transcript", keep: true, title: MEETING_TITLE })
  await say(core, "system", BEFORE, 0, 1_500)
  await say(core, "system", OWNER, 2_000, 5_000)
  await say(core, "microphone", MINE, 5_500, 6_500)
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-in-meeting.png") })

  // The transcript tab shows the lines by speaker. The user's own comes a second late, once the core has stored it.
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await expect(saidBy(panel, "Them")).toHaveText([BEFORE, OWNER])
  await expect(saidBy(panel, "You")).toHaveText([MINE], { timeout: LINE_SHOWN_MS })
  // The meeting is kept, so what is said in it is a source like any other: a search finds the user's line by its word.
  await expect.poll(() => foundByWord(core, MINE_WORD), { timeout: CORE_READY_MS }).toEqual(["meeting"])
  // A question was heard, and nothing answers it unasked: the provider was sent no question.
  expect(sentAsText(models)).toEqual([])

  // Answer has the core take the last thing the other side said, and never the user's line after it. The panel goes
  // to the answer, and shows what was heard while the provider still holds its reply back: the core names it at once.
  const held = models.holdReplies()
  await answerButton(panel).click()
  const answers = panel.getByRole("article")
  const heard = answers.first()
  await held.arrived
  await expect(standing(panel, 0)).toHaveText("Writing…")
  await expect(heard.getByText("Heard", { exact: true })).toBeVisible()
  await expect(heard).toContainText(OWNER)
  await expect(heard).not.toContainText(MINE)
  await expect(heard).not.toContainText(OWNER_LINE)
  // Then the answer comes under it: the provider's line with the chip of its source, that source, and how it ended.
  held.release()
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(heard.getByText("Heard", { exact: true })).toBeVisible()
  await expect(heard.getByText(OWNER_LINE)).toBeVisible()
  await expect(heard.getByRole("button", { name: "Source 1", exact: true })).toBeVisible()
  await expect(heard.getByRole("list", { name: "Sources" }).getByRole("listitem")).toContainText([ISSUE_TITLE])
  await panel.screenshot({ path: test.info().outputPath("heard-answer.png"), animations: "disabled" })
  // The model was sent the question with the meeting's lines as what was said so far, each behind who said it. They are
  // context and no evidence: no excerpt holds a line of the meeting, though a search finds one, and the first is the issue.
  const conversation = [`Them: ${BEFORE}`, `Them: ${OWNER}`, `You: ${MINE}`]
  expect(sentAsText(models)).toMatchObject([{ question: OWNER, said: conversation, reply: `${OWNER_LINE} [E1]` }])
  const [{ excerpts }] = sentAsText(models)
  expect(excerpts.filter(({ text }) => [BEFORE, OWNER, MINE].some((line) => text.includes(line)))).toEqual([])
  expect(excerpts[0].label).toContain(ISSUE_TITLE)
  // The answer's line was checked once, by the question that was heard and the excerpts: nothing else said in the meeting went with it.
  const checks = models.requests().flatMap((request) => (request.kind === "check" ? [request] : []))
  expect(checks).toMatchObject([{ question: OWNER, line: OWNER_LINE, cites: [1] }])
  const [{ message, segments }] = checks
  expect([BEFORE, MINE].filter((said) => message.includes(said) || segments.some(({ text }) => text.includes(said)))).toEqual([])

  // A question typed while the meeting is live is asked in it. By itself it does not say what is due: the model is
  // sent what was said so far with it, the other side's lines as theirs.
  await ask(panel, FOLLOW_UP)
  await expect(standing(panel, 1)).toHaveText(MODEL_SAID_SO)
  await expect(answers.nth(1).getByText("You", { exact: true })).toBeVisible()
  await expect(answers.nth(1)).toContainText(FOLLOW_UP)
  expect(sentAsText(models)).toMatchObject([{ question: OWNER }, { question: FOLLOW_UP, said: conversation }])
  // What the panel shows is what the core holds: the two questions, neither of them the user's own line.
  const stored = await Promise.all((await askedByTheApp(panel)).map((answerId) => core.call("answer.get", { answerId })))
  expect(stored).toMatchObject([
    {
      question: OWNER,
      state: "cited",
      lines: [{ kind: "headline", text: OWNER_LINE, citations: [1] }],
      citations: [{ n: 1, source: "linear" }]
    },
    { question: FOLLOW_UP, state: "not_recorded", reason: "model_said_so", lines: [] }
  ])

  // The meeting is finished and kept, with its three lines. Nothing is heard any more, so the button goes, and the
  // answers asked in the meeting stay.
  expect(await core.call("session.finish", {})).toEqual({ meetingId, lines: 3 })
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  await expect(answerButton(panel)).toHaveCount(0)
  await expect(answers).toHaveCount(2)
  // Every request the provider was sent came with the key that was typed into Keys.
  expect(models.refused()).toBe(0)
  core.close()

  // What was said, asked and answered is content: no log has a word of it. Neither key is in any file of the data
  // folder as it was typed: the vault holds them sealed.
  await quitApp(app)
  expect(loggedOf(home, [BEFORE, MINE, "Theo Brandt", "Maya Okafor", "ENG-101", "billing"])).toEqual([])
  expect(filesHolding(home, MODEL_KEY)).toEqual([])
  expect(filesHolding(home, SCRIPTED_KEY)).toEqual([])
})

test("when the core is killed in a meeting, the next one has the vault's keys and the answers that were given, another client's meeting is cut off and the app's own is carried on", async ({
  home,
  launchApp,
  models,
  stt
}) => {
  const { socket } = homePaths(home)
  // Behind a locked screen or under a closed lid macOS starts no audio input: a meeting runs, and nothing is heard in it.
  const hears = !audioInputHeldBack()
  // The app's own meeting is started with Listen further down, so the app is on Chromium's stand-in microphone.
  const { app, toolbar, settings } = await startedOnStandInMicrophone(launchApp)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const first = await setUp(home, settings, models, stt)

  // A meeting of the test's own client that is kept, in which the other side asks who owns the migration. Answer
  // puts that to the core, and its answer is on screen.
  const { meetingId } = await first.call("session.start", { source: "transcript", keep: true, title: MEETING_TITLE })
  await say(first, "system", BEFORE, 0, 1_500)
  await say(first, "system", OWNER, 2_000, 5_000)
  await toolbar.getByTitle("Show the live transcript").click()
  let panel = await windowAt(app, "#/chat")
  await expect(saidBy(panel, "Them")).toHaveText([BEFORE, OWNER])
  await answerButton(panel).click()
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(panel.getByRole("article").first().getByText(OWNER_LINE)).toBeVisible()

  // The core is killed under the meeting and under a second answer, whose reply the provider holds back. The panel
  // says of that answer at once that the core stopped, and the answer before it stays as it was.
  const held = models.holdReplies()
  await ask(panel, OWNER)
  await held.arrived
  await expect(standing(panel, 1)).toHaveText("Writing…")
  const firstPid = await coreProcessId(app)
  first.close()
  process.kill(firstPid, "SIGKILL")
  await expect(standing(panel, 1)).toHaveText(INTERRUPTED)
  await expect(standing(panel, 0)).toHaveText("Cited")
  held.release()

  // The core started in its place has no session: the meeting was its client's, which went with the core, and is left
  // cut off with its lines. The toolbar and the transcript tab asked that core, and show no meeting any more.
  await expect.poll(() => coreState(panel), { timeout: CORE_READY_MS }).toBe("ready")
  const second = await connectWhenServed(socket)
  const secondPid = await coreProcessId(app, firstPid)
  expect(second.hello.pid).toBe(secondPid)
  expect(await second.call("session.get", {})).toEqual({ state: "idle", meetingId: null })
  expect((await second.call("meetings.list", {})).meetings).toMatchObject([{ meetingId, status: "interrupted", keep: true, lines: 2 }])
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible({ timeout: CORE_READY_MS })
  await expect(answerButton(panel)).toHaveCount(0)
  await panel.getByRole("button", { name: "Transcript", exact: true }).click()
  await expect(panel.getByText(NO_MEETING)).toBeVisible()
  await panel.getByRole("button", { name: "Answers", exact: true }).click()

  // That core holds no key of its own: the shell has handed it the vault's again, and it answers. The question is put
  // with the button of the answer that went with the first core, and nothing is typed, in Settings or anywhere.
  await expect.poll(() => keysHeld(second), { timeout: CORE_READY_MS }).toEqual(["openai.apiKey", "deepgram.apiKey"])
  await panel.getByRole("article").nth(1).getByRole("button", { name: "Ask again" }).click()
  await expect(standing(panel, 2)).toHaveText("Cited")
  await expect(panel.getByRole("article").nth(2).getByText(OWNER_LINE)).toBeVisible()
  expect(models.refused()).toBe(0)
  // The Meetings section lists the meeting that was cut off as the core has it: over, with the lines it had.
  await showSection(settings, "Meetings")
  await expect(settings.getByRole("button", { name: new RegExp(MEETING_TITLE) })).toContainText("Cut off · 2 lines")

  // The earlier answer never left the screen, and the core has it: a panel that is made again reads all three back
  // from the core, the first with its line and its source, which the core's store names by its kind.
  await expect(standing(panel, 0)).toHaveText("Cited")
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (window.webContents.getURL().endsWith("#/chat")) window.destroy()
  })
  await expect.poll(() => app.windows().some((page) => page.url().endsWith("#/chat"))).toBe(false)
  await toolbar.getByTitle("Answers and chat").click()
  panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  await expect(answers).toHaveCount(3)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first()).toContainText(OWNER)
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  await expect(answers.first().getByRole("list", { name: "Sources" }).getByText("linear", { exact: true })).toBeVisible()
  await expect(standing(panel, 1)).toHaveText(INTERRUPTED)
  await expect(standing(panel, 2)).toHaveText("Cited")
  const stored = await Promise.all((await askedByTheApp(panel)).map((answerId) => second.call("answer.get", { answerId })))
  expect(stored).toMatchObject([
    { question: OWNER, state: "cited", lines: [{ text: OWNER_LINE }] },
    { question: OWNER, state: "failed", error: "interrupted", lines: [] },
    { question: OWNER, state: "cited", lines: [{ text: OWNER_LINE }] }
  ])

  // The app's own meeting is another matter. Listen starts one that is kept, which takes the speech-to-text key the
  // vault handed over, and where audio flows its frames reach the scripted provider as a stream of the second core's.
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  const [own] = (await second.call("meetings.list", {})).meetings
  expect(own).toMatchObject({ status: "live", keep: true })
  if (hears) await expect.poll(() => stt.heard().streams, { timeout: CAPTURE_READY_MS }).toBe(1)
  // When that core is killed, the toolbar and the transcript tab say that the meeting waits for the next one.
  second.close()
  process.kill(secondPid, "SIGKILL")
  await Promise.all([expect(toolbar.getByText(CORE_LOST)).toBeVisible(), expect(panel.getByText(CORE_LOST)).toBeVisible()])

  // The third core is handed the keys before it is asked to carry the meeting on, which it could not do without the
  // one it listens with. It says that the same meeting is live again, and so do the toolbar and the transcript tab.
  const third = await connectWhenServed(socket)
  expect(third.hello.pid).toBe(await coreProcessId(app, secondPid))
  const session = (): Promise<unknown> => third.call("session.get", {})
  await expect.poll(session, { timeout: CORE_READY_MS }).toEqual({ state: "live", meetingId: own.meetingId })
  await expect(toolbar.getByText(CORE_LOST)).toHaveCount(0)
  await expect(panel.getByText(CORE_LOST)).toHaveCount(0)
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(toolbar.getByRole("button", { name: "Stop", exact: true })).toHaveAttribute("title", "Stop and save the meeting")
  if (hears) {
    // The capture ran on while no core did. Its frames reach the provider again, as a stream of the third core's under
    // the same key, and what the provider says of them is a line of the meeting that is carried on.
    await expect.poll(() => stt.heard().streams, { timeout: CAPTURE_READY_MS }).toBe(2)
    expect(stt.streams()).toMatchObject([{ authorization: `Token ${SCRIPTED_KEY}` }, { authorization: `Token ${SCRIPTED_KEY}` }])
    stt.say(SCRIPTED_LINE, "final")
    await expect(saidBy(panel, "You")).toHaveText([SCRIPTED_LINE], { timeout: LINE_SHOWN_MS })
  }

  // Stop finishes it, and the core keeps both meetings: the app's own as finished, and the other as it was cut off.
  await toolbar.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  expect((await third.call("meetings.list", {})).meetings).toMatchObject([
    { meetingId: own.meetingId, status: "finished", keep: true, lines: hears ? 1 : 0 },
    { meetingId, status: "interrupted", keep: true, lines: 2 }
  ])
  third.close()
  // What was said, asked and answered is content: no log has a word of it.
  expect(loggedOf(home, [BEFORE, SCRIPTED_LINE, "Theo Brandt", "Maya Okafor", "ENG-101", "billing"])).toEqual([])
})

test("a meeting started with Don't keep leaves nothing in the core once it is stopped: no meeting, no word of it and not the answer asked in it, which the panel says", async ({
  home,
  launchApp,
  models,
  stt
}) => {
  // Behind a locked screen or under a closed lid macOS starts no audio input: a meeting runs, and nothing is heard in it.
  const hears = !audioInputHeldBack()
  const { app, toolbar, settings } = await startedOnStandInMicrophone(launchApp)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await setUp(home, settings, models, stt)

  // The switch beside Listen says what it means, and Listen then starts a meeting the core says is not kept. It
  // listens with the key that was typed into Keys: without one the core refuses a meeting that takes audio.
  await toolbar.getByRole("switch", { name: "Don't keep this meeting" }).click()
  await expect(toolbar.getByText(NOT_KEEPING)).toBeVisible()
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(toolbar.getByText("Not kept", { exact: true })).toBeVisible()
  await expect(toolbar.getByRole("button", { name: "Stop", exact: true })).toHaveAttribute("title", "Stop and erase the meeting")
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-not-kept.png") })
  const { meetings } = await core.call("meetings.list", {})
  expect(meetings).toMatchObject([{ status: "live", keep: false }])
  const [{ meetingId }] = meetings
  const panel = await windowAt(app, "#/chat")
  const answers = panel.getByRole("article")
  if (hears) {
    // Only the microphone is captured, and the microphone is the user. Its frames reach the scripted provider as one
    // stream, under the key from the vault, and what the provider says of them is the user's own line.
    await expect.poll(() => stt.heard().streams, { timeout: CAPTURE_READY_MS }).toBe(1)
    expect(stt.streams()).toMatchObject([{ authorization: `Token ${SCRIPTED_KEY}` }])
    stt.say(SCRIPTED_LINE, "final")
    await expect(saidBy(panel, "You")).toHaveText([SCRIPTED_LINE], { timeout: LINE_SHOWN_MS })
    // A line joins the conversation when the core has stored it, which for the microphone is a second after it was said.
    const storedLines = async (): Promise<number[]> => (await core.call("meetings.list", {})).meetings.map(({ lines }) => lines)
    await expect.poll(storedLines, { timeout: LINE_SHOWN_MS }).toEqual([1])
  } else {
    await expect(panel.getByText("Listening…")).toBeVisible()
  }

  // A question typed while the meeting is live is asked in it: the model is sent what was said so far with it, which
  // is the user's line where audio flows, and the core keeps the answer with the meeting.
  await panel.getByRole("button", { name: "Answers", exact: true }).click()
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  expect(sentAsText(models)).toMatchObject([{ question: OWNER, said: hears ? [`You: ${SCRIPTED_LINE}`] : [] }])
  const [answerId] = await askedByTheApp(panel)
  expect(await core.call("answer.get", { answerId })).toMatchObject({ question: OWNER, state: "cited", lines: [{ text: OWNER_LINE }] })
  // A meeting that is not kept is no source, not even while it runs: no search finds a word that was said in it.
  expect(await foundByWord(core, SCRIPTED_WORD)).toEqual([])

  // Stop erases the meeting. The core holds nothing of it: it lists no meeting and has none under that id, no search
  // finds the word that was said, and the answer that was asked in it is gone.
  await toolbar.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  expect((await core.call("meetings.list", {})).meetings).toEqual([])
  await expect(core.call("meetings.get", { meetingId })).rejects.toMatchObject({ code: "not_found" })
  expect(await foundByWord(core, SCRIPTED_WORD)).toEqual([])
  await expect(core.call("answer.get", { answerId })).rejects.toMatchObject({ code: "not_found" })
  // The panel says where the answer went, in the place it had, and shows nothing of it. The shell lists it no more.
  await expect(panel.getByText(ANSWER_GONE)).toBeVisible()
  await expect(answers).toHaveCount(0)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  await expect(answerButton(panel)).toHaveCount(0)
  expect(await askedByTheApp(panel)).toEqual([])
  await panel.screenshot({ path: test.info().outputPath("answer-gone.png"), animations: "disabled" })
  await panel.getByRole("button", { name: "Transcript", exact: true }).click()
  await expect(panel.getByText(NO_MEETING)).toBeVisible()
  // The Meetings section has nothing to list either, and says that it lists a meeting that is kept.
  await showSection(settings, "Meetings")
  await expect(settings.getByText("No meetings yet. A meeting you keep is listed here once it has ended.")).toBeVisible()
  core.close()
  // What was said, asked and answered is content: no log has a word of it.
  expect(loggedOf(home, [SCRIPTED_LINE, "Theo Brandt", "Maya Okafor", "ENG-101", "billing"])).toEqual([])
})

test("when the core is killed in a meeting that is not kept, the answers asked in it leave the panel that showed them once the next core has erased them: what was heard in another client's meeting, and what was typed in the app's own", async ({
  home,
  launchApp,
  models,
  stt
}) => {
  const { socket } = homePaths(home)
  // The app's own meeting is started with Listen further down, so the app is on Chromium's stand-in microphone.
  const { app, toolbar, settings } = await startedOnStandInMicrophone(launchApp)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const first = await setUp(home, settings, models, stt)

  // A meeting of the test's own client that is not kept, in which the other side asks who owns the migration. Answer
  // puts that to the core, and the panel shows what was heard over its answer.
  await first.call("session.start", { source: "transcript", keep: false })
  await say(first, "system", OWNER, 0, 4_000)
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await expect(saidBy(panel, "Them")).toHaveText([OWNER])
  await answerButton(panel).click()
  const answers = panel.getByRole("article")
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText("Heard", { exact: true })).toBeVisible()
  await expect(answers.first()).toContainText(OWNER)
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  const [heard] = await askedByTheApp(panel)
  expect(await first.call("answer.get", { answerId: heard })).toMatchObject({ question: OWNER, state: "cited" })

  // The core is killed under that meeting. The one started in its place erases what a dead core left of a meeting that
  // is not kept before it serves anyone, the answer with it, and tells nobody: asked, it has neither.
  const firstPid = await coreProcessId(app)
  first.close()
  process.kill(firstPid, "SIGKILL")
  const secondPid = await coreProcessId(app, firstPid)
  const second = await connectWhenServed(socket)
  expect(second.hello.pid).toBe(secondPid)
  expect((await second.call("meetings.list", {})).meetings).toEqual([])
  await expect(second.call("answer.get", { answerId: heard })).rejects.toMatchObject({ code: "not_found" })
  // The panel is the window that showed the answer, and it asks each core that is ready for what it shows. It says where
  // the answer went and shows nothing of it, not its question, which the other side said. The shell lists it no more.
  const gone = panel.getByText(ANSWER_GONE)
  await expect(gone).toBeVisible({ timeout: CORE_READY_MS })
  await expect(answers).toHaveCount(0)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  expect(await askedByTheApp(panel)).toEqual([])

  // The app's own meeting is started with Listen and Don't keep, on the key the shell handed the second core from the
  // vault. A question typed while it is live is asked in it, and that core keeps its answer with the meeting.
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible({ timeout: CORE_READY_MS })
  await toolbar.getByRole("switch", { name: "Don't keep this meeting" }).click()
  await expect(toolbar.getByText(NOT_KEEPING)).toBeVisible()
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  const [own] = (await second.call("meetings.list", {})).meetings
  expect(own).toMatchObject({ status: "live", keep: false })
  // The box asks in a meeting only while the panel has heard that one is live, which is when it offers Answer.
  await panel.getByRole("button", { name: "Answers", exact: true }).click()
  await expect(answerButton(panel)).toBeVisible()
  await ask(panel, OWNER)
  await expect(standing(panel, 0)).toHaveText("Cited")
  await expect(answers.first().getByText(OWNER_LINE)).toBeVisible()
  const [typed] = await askedByTheApp(panel)
  expect(await second.call("answer.get", { answerId: typed })).toMatchObject({ question: OWNER, state: "cited" })

  // That core is killed under the meeting, which waits. The third core has erased it, and the answer with it, and the
  // shell begins another in its place that is not kept either: the meeting the question was asked in is no more.
  second.close()
  process.kill(secondPid, "SIGKILL")
  await expect(toolbar.getByText(CORE_LOST)).toBeVisible()
  const third = await connectWhenServed(socket)
  expect(third.hello.pid).toBe(await coreProcessId(app, secondPid))
  await expect(third.call("meetings.get", { meetingId: own.meetingId })).rejects.toMatchObject({ code: "not_found" })
  await expect(third.call("answer.get", { answerId: typed })).rejects.toMatchObject({ code: "not_found" })
  await expect.poll(async () => (await third.call("session.get", {})).state, { timeout: CORE_READY_MS }).toBe("live")
  const begunAgain = (await third.call("meetings.list", {})).meetings
  expect(begunAgain).toMatchObject([{ status: "live", keep: false }])
  expect(begunAgain[0].meetingId).not.toBe(own.meetingId)
  // The same panel says of this answer too where it went, under what it says of the first, and the shell lists neither.
  await expect(gone).toHaveCount(2, { timeout: CORE_READY_MS })
  await expect(gone.last()).toBeVisible()
  await expect(answers).toHaveCount(0)
  await expect(panel.locator("body")).not.toContainText(OWNER)
  await expect(panel.locator("body")).not.toContainText(OWNER_LINE)
  expect(await askedByTheApp(panel)).toEqual([])

  // Stop erases the meeting that was begun in the erased one's place, and the core is left with no meeting at all.
  await toolbar.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  expect((await third.call("meetings.list", {})).meetings).toEqual([])
  third.close()
  // What was asked and answered is content: no log has a word of it.
  expect(loggedOf(home, ["Theo Brandt", "Maya Okafor", "ENG-101", "billing"])).toEqual([])
})
