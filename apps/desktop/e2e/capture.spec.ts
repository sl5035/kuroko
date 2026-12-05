import { expect, type ElectronApplication, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import type { CaptureState } from "../src/shared/capture"
import type { MeetingReply } from "../src/shared/ipc"
import {
  CORE_READY_MS,
  hearingCore,
  loggedOf,
  SCRIPTED_KEY,
  SCRIPTED_LINE,
  startedOnStandInMicrophone as started,
  test,
  toolbarFitted
} from "./support"
import { audioInputHeldBack, heardAs } from "./support/microphone"

/** A frame is 20 ms of audio at 16 kHz: 320 samples, fifty times a second. */
const FRAME_SAMPLES = 320
/** Long enough for a window to be made, its page loaded and a microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000
/**
 * Whether this is a hosted runner. It has no audio hardware, and Chromium's stand-in for it runs behind real time
 * there, with breaks in the sound: 23 frames a second were seen, and the stand-in microphone's 440 Hz measured 457.
 */
const ON_HOSTED_RUNNER = Boolean(process.env.CI)

/** Asks for a control of the meeting over the bridge, as the toolbar's buttons do. A capture runs only in a meeting. */
function meeting(window: Page, control: "start" | "finish" | "discard", options?: { keep: boolean }): Promise<MeetingReply> {
  return window.evaluate<MeetingReply>(`window.api.invoke("meeting:${control}", ${JSON.stringify(options)})`)
}

/** How the shell says its core is doing, asked over the bridge. */
function coreState(window: Page): Promise<string> {
  return window.evaluate<string>(`window.api.invoke("core:state").then((status) => status.state)`)
}

/**
 * Starts a meeting as soon as the shell has its core, and gives the page of the capture window the shell makes for
 * it. Until then a start is refused with nothing left running, so asking again starts no second meeting.
 */
async function meetingStarted(app: ElectronApplication, toolbar: Page, keep: boolean): Promise<Page> {
  const made = app.waitForEvent("window")
  await expect.poll(() => meeting(toolbar, "start", { keep }), { timeout: CORE_READY_MS, intervals: [100] }).toEqual({ ok: true })
  return made
}

/** The windows that show the capture page, as the shell has them: whether each is on screen, and its renderer's process. */
function captureWindows(app: ElectronApplication): Promise<Array<{ visible: boolean; focused: boolean; pid: number }>> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter((window) => window.webContents.getURL().endsWith("/capture.html"))
      .map((window) => ({ visible: window.isVisible(), focused: window.isFocused(), pid: window.webContents.getOSProcessId() }))
  )
}

/** Whether each window's process, and that of Chromium's audio service, runs in a sandbox, as Electron tells it. */
function sandboxed(app: ElectronApplication): Promise<{ windows: boolean[]; audioService: boolean[] }> {
  return app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const processes = electronApp.getAppMetrics()
    const inSandbox = (pid: number): boolean => processes.some((process) => process.pid === pid && process.sandboxed === true)
    return {
      windows: BrowserWindow.getAllWindows().map((window) => inSandbox(window.webContents.getOSProcessId())),
      audioService: processes
        .filter((process) => process.serviceName === "audio.mojom.AudioService")
        .map((process) => inSandbox(process.pid))
    }
  })
}

/** Where the capture stands, asked over the channel the Diagnostics section asks on. */
function captureState(window: Page): Promise<CaptureState> {
  return window.evaluate<CaptureState>(`window.api.invoke("capture:state")`)
}

/** What a page is told when it asks whether it may use the microphone, which the shell's permission check answers. */
function microphonePermission(window: Page): Promise<string> {
  return window.evaluate<string>(`navigator.permissions.query({ name: "microphone" }).then((status) => status.state)`)
}

/** Kills the process of the capture window's page, and gives the page of the window the shell makes in its place. */
async function killed(app: ElectronApplication, pid: number): Promise<Page> {
  const [remade] = await Promise.all([app.waitForEvent("window"), Promise.resolve(process.kill(pid, "SIGKILL"))])
  expect(remade.url()).toMatch(/\/capture\.html$/)
  return remade
}

/**
 * Follows the microphone's channel in the window `since` was a look at, for `frames` frames that came after that look,
 * and says how fast they came. Each began where the one before it ended, or this fails: the last sample moved a frame for each.
 */
async function followed(window: Page, frames: number, since: CaptureState): Promise<{ framesPerSecond: number; state: CaptureState }> {
  // The count begins at a frame of that window, so after one that came since that look: a window's first frame lies
  // wherever its page's clock had got to, which is a gap after the frames of a window before it.
  let first = since
  await expect
    .poll(async () => (first = await captureState(window)).microphone.frames, { timeout: CAPTURE_READY_MS, intervals: [50] })
    .toBeGreaterThan(since.microphone.frames)
  const startedAt = Date.now()
  let last = first
  await expect
    .poll(async () => (last = await captureState(window)).microphone.frames - first.microphone.frames, {
      timeout: CAPTURE_READY_MS,
      intervals: [50]
    })
    .toBeGreaterThanOrEqual(frames)
  const seconds = (Date.now() - startedAt) / 1_000
  const passedOn = last.microphone.frames - first.microphone.frames
  expect(last.microphone.gaps).toBe(first.microphone.gaps)
  expect((last.microphone.lastSample ?? 0) - (first.microphone.lastSample ?? 0)).toBe(passedOn * FRAME_SAMPLES)
  return { framesPerSecond: passedOn / seconds, state: last }
}

test("a meeting's capture has a window of its own that is never shown, is made again when its process is killed, and goes when the meeting stops", async ({
  home,
  stt,
  launchApp
}) => {
  const { app, toolbar, settings } = await started(launchApp)
  const microphoneAccess = (): Promise<string> =>
    app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus("microphone"))
  const accessBefore = await microphoneAccess()

  // Nothing captures until a meeting is started: there is no window for it, and nothing about it in the settings.
  expect(await captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")
  await expect(settings.getByRole("heading", { name: "Capture" })).toHaveCount(0)

  // The toolbar's Listen asks the shell for a meeting. A core that holds no key refuses it: the toolbar says why,
  // and nothing is left running. The click also opens the panel, which is the window made here.
  await expect.poll(() => coreState(toolbar), { timeout: CORE_READY_MS }).toBe("ready")
  await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Listen" }).click()])
  await expect(toolbar.getByText("Listening needs a speech-to-text key, and none is set up yet.")).toBeVisible()
  // The key is to be set in the settings window, so the toolbar offers the way there: to the one window there is.
  await toolbarFitted(toolbar)
  await toolbar.screenshot({ path: test.info().outputPath("toolbar-refused.png") })
  await toolbar.getByRole("button", { name: "Open Settings" }).click()
  await expect(toolbar.getByText("Listening needs a speech-to-text key, and none is set up yet.")).toHaveCount(0)
  expect(app.windows().filter((page) => page.url().endsWith("#/settings"))).toHaveLength(1)
  expect(await captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")

  // With a key the core accepts it, and the toolbar shows a meeting that runs because the core says that one does.
  await hearingCore(home, stt)
  const [capturePage] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Listen" }).click()])
  expect(capturePage.url()).toMatch(/\/capture\.html$/)
  await expect(toolbar.getByRole("button", { name: "Pause" })).toBeVisible()
  const [made] = await captureWindows(app)
  expect(made).toMatchObject({ visible: false, focused: false })
  expect((await captureState(settings)).stage).not.toBe("idle")
  await expect(settings.getByRole("heading", { name: "Capture" })).toBeVisible()
  await expect(settings.locator('dt:text-is("Window restarts") + dd')).toHaveText("0")

  // The shell's check gives the microphone to the capture window and to no window on screen. With Chromium's stand-in
  // for asking the user, a request itself is never put to the shell, so the check is what there is to see here.
  expect(await microphonePermission(capturePage)).toBe("granted")
  expect(await microphonePermission(toolbar)).toBe("denied")
  expect(await microphonePermission(settings)).toBe("denied")
  // And what the capture page is offered is the stand-in, not this Mac's microphone.
  const inputs = await capturePage.evaluate<string[]>(
    `navigator.mediaDevices.enumerateDevices().then((devices) => devices.filter((device) => device.kind === "audioinput").map((device) => device.label))`
  )
  expect(inputs.length).toBeGreaterThan(0)
  expect(inputs.filter((label) => !label.startsWith("Fake "))).toEqual([])

  // The window's process is killed: the shell makes the window again, as hidden as the first, and counts it.
  await killed(app, made.pid)
  await expect.poll(async () => (await captureState(settings)).restarts).toBe(1)
  const [remade] = await captureWindows(app)
  expect(remade).toMatchObject({ visible: false, focused: false })
  expect(remade.pid).not.toBe(made.pid)
  expect(await captureWindows(app)).toHaveLength(1)
  await expect(settings.locator('dt:text-is("Window restarts") + dd')).toHaveText("1")

  // Stopped from the toolbar, the meeting's capture has no window left, and the settings say nothing of it any more.
  await toolbar.getByRole("button", { name: "Stop", exact: true }).click()
  await expect.poll(() => captureWindows(app)).toEqual([])
  await expect(toolbar.getByRole("button", { name: "Listen" })).toBeVisible()
  expect(await captureState(settings)).toMatchObject({ stage: "idle", restarts: 1 })
  await expect(settings.getByRole("heading", { name: "Capture" })).toHaveCount(0)
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  // Nobody was asked for the microphone, so nobody answered.
  expect(await microphoneAccess()).toBe(accessBefore)
})

test("a meeting sends the microphone's frames fifty times a second, one after the other, to the core, which stores what its provider says of them", async ({
  home,
  stt,
  launchApp
}) => {
  test.skip(audioInputHeldBack(), "the Mac's screen is locked or its lid is closed, and macOS then starts no audio input")
  test.skip(ON_HOSTED_RUNNER, "a hosted runner plays the stand-in microphone behind real time and with breaks in the sound")
  const { app, toolbar, settings } = await started(launchApp)
  const core = await hearingCore(home, stt)
  const said: string[] = []
  core.on("session.transcript", (line) => {
    if (line.final) said.push(`${line.channel}: ${line.text}`)
  })
  await core.subscribe(["session.transcript"])

  await meetingStarted(app, toolbar, true)
  await expect.poll(async () => (await captureState(settings)).stage, { timeout: CAPTURE_READY_MS }).toBe("running")
  const [made] = await captureWindows(app)

  // About fifty frames a second, each beginning where the one before it ended, and nothing of the other channel.
  const steady = await followed(settings, 150, await captureState(settings))
  expect(steady.framesPerSecond).toBeGreaterThan(40)
  expect(steady.framesPerSecond).toBeLessThan(60)
  expect(steady.state).toMatchObject({ stage: "running", restarts: 0, system: { frames: 0, lastSample: null, gaps: 0 } })
  expect(steady.state.microphone.gaps).toBe(0)
  await expect(settings.locator('dt:text-is("State") + dd')).toHaveText("Running")
  await expect(settings.locator('dt:text-is("Microphone") + dd')).toHaveText(/^Frames [\d,]+, last sample [\d,]+, gaps 0$/)
  await expect(settings.locator('dt:text-is("System audio") + dd')).toHaveText("No frames yet")
  await settings.screenshot({ path: test.info().outputPath("capture.png") })

  // The frames went on to the core over the shell's connection, and from there to the one provider the core was
  // given, as one stream: only the microphone is captured, and the channel is the speaker.
  await expect.poll(() => stt.heard().audioBytes, { timeout: CAPTURE_READY_MS }).toBeGreaterThan(32_000)
  // The stream came with the key the core was handed, and says how its audio is to be read. Read so, what it was
  // last sent is the tone the stand-in microphone plays, at its pitch: sound and not silence, every rate told truly.
  expect(stt.streams()).toMatchObject([
    { authorization: `Token ${SCRIPTED_KEY}`, parameters: { encoding: "linear16", sample_rate: "16000" } }
  ])
  await expect.poll(() => stt.streams().map((stream) => heardAs(stream.lastSecond)), { timeout: CAPTURE_READY_MS }).toEqual(["the tone"])
  // The audio service read the tone's file, which its sandbox refuses it: this launch runs it outside one. That is
  // all the stand-in microphone costs: the toolbar's window, the settings window and the capture's keep their own.
  expect(await sandboxed(app)).toEqual({ windows: [true, true, true], audioService: [false] })
  stt.say(SCRIPTED_LINE, "final")
  await expect.poll(() => said, { timeout: CAPTURE_READY_MS }).toEqual([`microphone: ${SCRIPTED_LINE}`])
  expect(stt.heard().streams).toBe(1)

  // The window's process is killed. Once the shell has made the window again it counts nothing more of the killed
  // one, so the frames counted from then on come from the new window, further on the same clock.
  await killed(app, made.pid)
  let remade = await captureState(settings)
  await expect.poll(async () => (remade = await captureState(settings)).restarts, { timeout: CAPTURE_READY_MS }).toBe(1)
  const resumed = await followed(settings, 50, remade)
  expect(resumed.state).toMatchObject({ stage: "running", restarts: 1 })
  expect(resumed.state.microphone.lastSample).toBeGreaterThan(remade.microphone.lastSample ?? 0)

  expect(await meeting(toolbar, "finish")).toEqual({ ok: true })
  await expect.poll(() => captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")
  // The meeting is the core's to keep, with the line that was said in it. Neither log holds a word of that line.
  const { meetings } = await core.call("meetings.list", {})
  expect(meetings).toMatchObject([{ status: "finished", keep: true }])
  const kept = await core.call("meetings.get", { meetingId: meetings[0].meetingId })
  expect(kept.lines).toMatchObject([{ channel: "microphone", text: SCRIPTED_LINE, echo: false }])
  expect(loggedOf(home, [SCRIPTED_LINE])).toEqual([])
})

// Without Chromium's stand-in for asking the user, each request is put to the shell, which is what answers it.
test("the shell refuses the microphone to a window on screen that asks for it, and gives it to the capture window", async ({
  home,
  stt,
  launchApp
}) => {
  const { app, toolbar, settings } = await started(launchApp, { asksTheShell: true })
  const asked = (window: Page): Promise<string> =>
    window.evaluate<string>(
      `navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => { stream.getTracks().forEach((track) => track.stop()); return "granted" }, (err) => err.name)`
    )
  /** What the shell's log says each request was answered with, in the order the shell answered them. */
  const answers = (): string[] =>
    fs.readFileSync(path.join(homePaths(home).logsDir, "shell.log"), "utf8").match(/\[permissions\] request (refused|granted) .*/g) ?? []
  const refusals = [
    '[permissions] request refused {"permission":"media","window":"main"}',
    '[permissions] request refused {"permission":"media","window":"settings"}'
  ]
  const granted = '[permissions] request granted {"permission":"media","window":"capture"}'

  expect(await asked(toolbar)).toBe("NotAllowedError")
  expect(await asked(settings)).toBe("NotAllowedError")
  await expect.poll(answers).toEqual(refusals)

  // The capture page asks as soon as it is told to start, and the next request the shell answers is that one,
  // which it grants. Its log is where that shows behind a locked screen, where no input then comes to run on.
  await hearingCore(home, stt)
  await meetingStarted(app, toolbar, false)
  await expect.poll(() => answers()[refusals.length], { timeout: CAPTURE_READY_MS }).toBe(granted)
  // A refusal would have ended the capture at once, with no source. Granted, it runs wherever macOS starts an input.
  if (audioInputHeldBack()) expect((await captureState(settings)).stage).not.toBe("idle")
  else await expect.poll(async () => (await captureState(settings)).stage, { timeout: CAPTURE_READY_MS }).toBe("running")
  // Nothing but the capture window was granted anything, and nothing more was refused.
  expect(answers().filter((answer) => answer !== granted)).toEqual(refusals)
  expect(await meeting(toolbar, "discard")).toEqual({ ok: true })
  await expect.poll(() => captureWindows(app)).toEqual([])
})
