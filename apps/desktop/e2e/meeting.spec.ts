import { expect, type Locator, type Page } from "@playwright/test"
import { homePaths } from "@kuroko/core/client"
import {
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  hearingCore,
  loggedOf,
  SCRIPTED_LINE,
  startedOnStandInMicrophone,
  test,
  toolbarFitted,
  windowAt
} from "./support"
import { audioInputHeldBack } from "./support/microphone"

/** Long enough for a window to be made, its page loaded and a microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000
/** Long enough for a line of the microphone, which the core holds a second for its echo filter, on a busy machine. */
const LINE_SHOWN_MS = 20_000

/** How the shell says its core is doing, asked over the bridge. Until it is ready the shell starts no meeting. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/** The lines a window shows beside a speaker's name, in the order it shows them. */
function saidBy(window: Page, name: "You" | "Them" | "Echo"): Locator {
  return window.locator(`span:text-is("${name}") + div p`)
}

test("the toolbar, the transcript tab and the Meetings section show a meeting as the core has it, whoever runs it", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const core = await connectWhenServed(homePaths(home).socket)
  const focused = (): Promise<string | undefined> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.getTitle())
  const focusedBefore = await focused()

  // A client of the test's own runs the meeting and says its words itself, as a replay does: no audio is needed.
  await core.call("session.start", { source: "transcript", keep: true, title: "Cutover check-in" })
  const said: string[] = []
  const say = (kind: "partial" | "final", channel: "microphone" | "system", text: string, startMs: number, endMs: number) => {
    said.push(text)
    return core.call("session.transcriptEvent", { kind, channel, text, startMs, endMs })
  }
  await say("final", "system", "the cutover is on friday", 0, 1_500)

  // The toolbar started nothing: it shows a meeting because the core says that one runs, and that it is kept.
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(toolbar.getByRole("button", { name: "Stop", exact: true })).toHaveAttribute("title", "Stop and save the meeting")
  await expect(toolbar.getByText("Not kept")).toHaveCount(0)
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-listening.png") })

  // The panel is made in the middle of the meeting, and asks the core for the lines so far.
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await expect(saidBy(panel, "Them")).toHaveText(["the cutover is on friday"])

  // Words in progress show as they come, and the finished line takes their place.
  await say("partial", "system", "who owns", 2_000, 2_600)
  await expect(saidBy(panel, "Them")).toHaveText(["the cutover is on friday", "who owns"])
  await say("final", "system", "who owns the runbook", 2_000, 3_400)
  await expect(saidBy(panel, "Them")).toHaveText(["the cutover is on friday", "who owns the runbook"])

  // What the microphone only picked up of the other side is an echo: the core keeps it, and the transcript leaves it
  // out. The microphone is the user, whose own line comes a second late, after the echo before it was judged.
  await say("final", "microphone", "the cutover is on friday", 100, 1_600)
  await say("final", "microphone", "i do", 3_600, 4_000)
  await expect(saidBy(panel, "You")).toHaveText(["i do"], { timeout: LINE_SHOWN_MS })
  await expect(saidBy(panel, "Them")).toHaveText(["the cutover is on friday", "who owns the runbook"])
  await panel.screenshot({ path: test.info().outputPath("transcript.png") })
  // Nothing that arrived took the focus from wherever it was.
  expect(await focused()).toBe(focusedBefore)

  // The client finishes its meeting: the toolbar is back to Listen, and the transcript tab has nothing to show.
  expect(await core.call("session.finish", {})).toMatchObject({ lines: 4 })
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  await expect(panel.getByText(/^The live transcript shows here while listening\./)).toBeVisible()

  // The Meetings section lists it under its day, with its title and how many lines it holds, the echo among them.
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await settings.getByRole("button", { name: "Meetings", exact: true }).click()
  await expect(settings.getByRole("heading", { name: "Meetings", exact: true })).toBeVisible()
  await expect(settings.getByRole("heading", { name: "Today" })).toBeVisible()
  const listed = settings.getByRole("button", { name: /Cutover check-in/ })
  await expect(listed).toContainText("4 lines")
  await settings.screenshot({ path: test.info().outputPath("meetings.png") })

  // Opened, it shows every line the core keeps, by speaker, with the echo marked as one.
  await listed.click()
  await expect(saidBy(settings, "Them")).toHaveText(["the cutover is on friday", "who owns the runbook"])
  await expect(saidBy(settings, "Echo")).toHaveText(["the cutover is on friday"])
  await expect(saidBy(settings, "You")).toHaveText(["i do"])
  await settings.screenshot({ path: test.info().outputPath("meeting.png") })

  // Deleting asks first, and says that the search loses the meeting too and that a backup made earlier does not. Then
  // the core has it no more.
  await settings.getByRole("button", { name: "Delete this meeting…" }).click()
  await expect(
    settings.getByText(
      "Delete this meeting? Its lines are erased from Kuroko's database and from search. A backup of the database that Kuroko made before an update can still hold them until newer backups replace it. To erase them there too, delete the files in the backups folder of Kuroko's data folder."
    )
  ).toBeVisible()
  expect((await core.call("meetings.list", {})).meetings).toHaveLength(1)
  await settings.getByRole("button", { name: "Delete meeting" }).click()
  await expect(settings.getByText(/^No meetings yet\./)).toBeVisible()
  expect((await core.call("meetings.list", {})).meetings).toEqual([])
  core.close()
  // The panel and the Meetings section drew those lines. Neither log holds one of them, or a word that is theirs.
  expect(loggedOf(home, said)).toEqual([])
})

test("a meeting that went with its core is over on the toolbar and in the transcript tab once a core runs again", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  const { socket } = homePaths(home)
  const core = await connectWhenServed(socket)

  // A client of the test's own runs a meeting that is not kept, as a replay does, and the windows show it.
  const line = "the runbook has a quokka in it"
  await core.call("session.start", { source: "transcript", keep: false })
  await core.call("session.transcriptEvent", { kind: "final", channel: "system", text: line, startMs: 0, endMs: 1_500 })
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await toolbar.getByTitle("Show the live transcript").click()
  const panel = await windowAt(app, "#/chat")
  await expect(saidBy(panel, "Them")).toHaveText([line])

  // The core's process is killed, so it says nothing more. The core started in its place has no session and has
  // erased the meeting, and says so only when it is asked.
  const killed = await coreProcessId(app)
  process.kill(killed, "SIGKILL")
  await coreProcessId(app, killed)
  const next = await connectWhenServed(socket)
  expect(await next.call("session.get", {})).toEqual({ state: "idle", meetingId: null })
  expect((await next.call("meetings.list", {})).meetings).toEqual([])
  next.close()

  // The windows asked that core where its session stands: the toolbar offers Listen again, and the erased line is gone.
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible({ timeout: CORE_READY_MS })
  await expect(panel.getByText(/^The live transcript shows here while listening\./)).toBeVisible()
  expect(loggedOf(home, [line])).toEqual([])
})

test("Listen starts a meeting that the toolbar follows, kept or not, and Stop leaves one that is kept in the Meetings section with its lines", async ({
  home,
  stt,
  launchApp
}) => {
  // Behind a locked screen or under a closed lid macOS starts no audio input: a meeting runs, and nothing is heard in it.
  const hears = !audioInputHeldBack()
  const { app, toolbar, settings } = await startedOnStandInMicrophone(launchApp)
  const core = await hearingCore(home, stt)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  await settings.getByRole("button", { name: "Meetings", exact: true }).click()
  const noMeetings = settings.getByText(/^No meetings yet\./)
  await expect(noMeetings).toBeVisible()
  const keepSwitch = toolbar.getByRole("switch", { name: "Don't keep this meeting" })
  const stop = toolbar.getByRole("button", { name: "Stop", exact: true })

  // The switch beside Listen says what it means before a meeting is started with it.
  await keepSwitch.click()
  await expect(toolbar.getByText("The next meeting is used live and then erased. Nothing of it can be searched later.")).toBeVisible()
  // The line is on screen, not only on the page: the window has grown to hold it.
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-not-keeping.png") })
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(toolbar.getByText("Not kept", { exact: true })).toBeVisible()
  await expect(stop).toHaveAttribute("title", "Stop and erase the meeting")
  // While it runs the core lists it. The Meetings section does not: it lists the meetings that are over.
  expect((await core.call("meetings.list", {})).meetings).toMatchObject([{ status: "live", keep: false }])
  await expect(noMeetings).toBeVisible()
  await stop.click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  // Stopped, nothing of it is left to list.
  expect((await core.call("meetings.list", {})).meetings).toEqual([])
  await expect(noMeetings).toBeVisible()

  // With the switch off again the next meeting is kept, and the toolbar says so because the core does.
  await expect(keepSwitch).toBeChecked()
  await keepSwitch.click()
  const streamsBefore = stt.heard().streams
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  await expect(stop).toHaveAttribute("title", "Stop and save the meeting")
  await expect(toolbar.getByText("Not kept")).toHaveCount(0)
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-listening.png") })
  const panel = await windowAt(app, "#/chat")

  if (hears) {
    // The capture's frames reach the scripted provider as one stream: only the microphone is captured. What the
    // provider says of them in progress shows under the user's name, and the finished line takes its place.
    await expect.poll(() => stt.heard().streams, { timeout: CAPTURE_READY_MS }).toBe(streamsBefore + 1)
    stt.say("the quokka ships", "partial")
    await expect(saidBy(panel, "You")).toHaveText(["the quokka ships"], { timeout: LINE_SHOWN_MS })
    stt.say(SCRIPTED_LINE, "final")
    await expect(saidBy(panel, "You")).toHaveText([SCRIPTED_LINE], { timeout: LINE_SHOWN_MS })
  } else {
    await expect(panel.getByText("Listening…")).toBeVisible()
  }
  await panel.screenshot({ path: test.info().outputPath("transcript.png") })

  // Stop finishes the meeting, and the Meetings section, which was open all along, lists it.
  await stop.click()
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  const listed = settings.getByRole("button", { name: /Untitled meeting/ })
  await expect(listed).toContainText(hears ? "1 line" : "No lines")
  await expect(settings.getByRole("heading", { name: "Today" })).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("meetings.png") })
  await listed.click()
  if (hears) await expect(saidBy(settings, "You")).toHaveText([SCRIPTED_LINE])
  else await expect(settings.getByText("Nothing was said in this meeting.")).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("meeting.png") })
  core.close()
  // The panel and the Meetings section drew what the provider said. Neither log holds a line of it, or a word that is its own.
  expect(loggedOf(home, ["the quokka ships", SCRIPTED_LINE])).toEqual([])
})

test("a meeting whose speech-to-text key the core is told to forget is paused, says why, and is not resumed while no key is set", async ({
  home,
  stt,
  launchApp
}) => {
  const { toolbar } = await startedOnStandInMicrophone(launchApp)
  const core = await hearingCore(home, stt)
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  await toolbar.getByRole("button", { name: "Listen" }).click()
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()

  // What Remove in Keys has the shell tell the core, of a key the meeting is listening with.
  await core.call("secrets.set", { name: "deepgram.apiKey", value: null })

  await expect(toolbar.getByRole("button", { name: "Resume" })).toBeVisible()
  await expect(
    toolbar.getByText(
      "The speech-to-text key was removed or replaced, so the meeting is paused. Resume to go on with the key that is saved now."
    )
  ).toBeVisible()
  expect(await core.call("session.get", {})).toMatchObject({ state: "paused" })
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-key-removed.png") })

  // Nothing takes the place of the key that is gone: the meeting stays paused, and the toolbar says that a key is needed.
  await toolbar.getByRole("button", { name: "Resume" }).click()
  await expect(toolbar.getByText("Listening needs a speech-to-text key, and none is set up yet.")).toBeVisible()
  expect(await core.call("session.get", {})).toMatchObject({ state: "paused" })
  core.close()
})
