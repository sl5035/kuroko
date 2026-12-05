import { expect, type ElectronApplication, type Page } from "@playwright/test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import type { CaptureState } from "../src/shared/capture"
import type { MeetingReply } from "../src/shared/ipc"
import { CORE_READY_MS, hearingCore, SCRIPTED_LINE, test } from "./support"

/** A frame is 20 ms of audio at 16 kHz: 320 samples, fifty times a second. */
const FRAME_SAMPLES = 320
/** Long enough for a window to be made, its page loaded and a microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000

/** One second of a 440 Hz tone as a WAV file: 16-bit mono at 48 kHz, which Chromium's stand-in microphone plays round and round. */
function toneWav(): Buffer {
  const rate = 48_000
  const samples = Buffer.alloc(rate * 2)
  for (let index = 0; index < rate; index++)
    samples.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * index) / rate)), index * 2)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + samples.length, 4)
  header.write("WAVEfmt ", 8, "ascii")
  header.writeUInt32LE(16, 16)
  // PCM, one channel, the rate, bytes a second, bytes a sample frame, bits a sample.
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(samples.length, 40)
  return Buffer.concat([header, samples])
}

/**
 * Chromium's stand-in for the microphone, fed from a file, so that no real device is opened. With it goes Chromium's
 * stand-in for asking the user, which grants every request itself, unless the request is to be put to the shell.
 */
function standInMicrophone(tone: string, asksTheShell: boolean): string[] {
  const microphone = ["--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${tone}`]
  return asksTheShell ? microphone : [...microphone, "--use-fake-ui-for-media-stream"]
}

/**
 * Whether macOS starts no audio input just now, which it does not behind a locked screen or under a closed lid.
 * Chromium's audio service sets up the Mac's own input before it opens even its stand-in microphone, and waits
 * for that without end, so a capture then never gets as far as its first frame.
 */
function audioInputHeldBack(): boolean {
  const registry = (...args: string[]): string => execFileSync("/usr/sbin/ioreg", args, { encoding: "utf8" })
  const locked = registry("-r", "-d", "1", "-n", "Root", "-k", "IOConsoleLocked").includes('"IOConsoleLocked" = Yes')
  const lidClosed = registry("-r", "-d", "4", "-k", "AppleClamshellState").includes('"AppleClamshellState" = Yes')
  return locked || lidClosed
}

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

/** Where the capture stands, asked over the channel the Diagnostics section asks on. */
function captureState(window: Page): Promise<CaptureState> {
  return window.evaluate<CaptureState>(`window.api.invoke("capture:state")`)
}

/** What a page is told when it asks whether it may use the microphone, which the shell's permission check answers. */
function microphonePermission(window: Page): Promise<string> {
  return window.evaluate<string>(`navigator.permissions.query({ name: "microphone" }).then((status) => status.state)`)
}

type LaunchApp = (env?: NodeJS.ProcessEnv, switches?: string[]) => Promise<ElectronApplication>

/**
 * The app on Chromium's stand-in microphone, set to listen to the microphone alone, with its settings window open.
 * `asksTheShell` leaves Chromium's stand-in for asking the user out, so that a request is put to the shell.
 */
async function started(launchApp: LaunchApp, { asksTheShell = false } = {}) {
  const tone = test.info().outputPath("tone.wav")
  fs.writeFileSync(tone, toneWav())
  const app = await launchApp(process.env, standInMicrophone(tone, asksTheShell))
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  await toolbar.evaluate(`window.api.invoke("settings:update", { audioSource: "microphone" })`)
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await expect(settings.getByRole("heading", { name: "Diagnostics" })).toBeVisible()
  return { app, toolbar, settings }
}

/** Kills the process of the capture window's page, and gives the page of the window the shell makes in its place. */
async function killed(app: ElectronApplication, pid: number): Promise<Page> {
  const [remade] = await Promise.all([app.waitForEvent("window"), Promise.resolve(process.kill(pid, "SIGKILL"))])
  expect(remade.url()).toMatch(/\/capture\.html$/)
  return remade
}

/**
 * Follows the microphone's channel for `frames` more frames and says how fast they came. Every one of them began where
 * the one before it ended, or this fails: the last sample moved on by exactly a frame for each frame counted.
 */
async function followed(window: Page, frames: number): Promise<{ framesPerSecond: number; state: CaptureState }> {
  // The count begins at a frame: a channel's first one lies wherever the page's clock had got to.
  let first = await captureState(window)
  await expect
    .poll(async () => (first = await captureState(window)).microphone.lastSample, { timeout: CAPTURE_READY_MS, intervals: [50] })
    .not.toBeNull()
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
  await expect(toolbar.getByText("Speech-to-text is not set up yet, so listening can't start.")).toBeVisible()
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
  const steady = await followed(settings, 150)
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
  await expect.poll(() => said, { timeout: CAPTURE_READY_MS }).toEqual([`microphone: ${SCRIPTED_LINE}`])
  expect(stt.heard().streams).toBe(1)

  // The window's process is killed. The frames come again from the window made in its place, further on the same clock.
  await killed(app, made.pid)
  await expect
    .poll(async () => (await captureState(settings)).microphone.frames, { timeout: CAPTURE_READY_MS })
    .toBeGreaterThan(steady.state.microphone.frames)
  const resumed = await followed(settings, 50)
  expect(resumed.state).toMatchObject({ stage: "running", restarts: 1 })
  expect(resumed.state.microphone.lastSample).toBeGreaterThan(steady.state.microphone.lastSample ?? 0)

  expect(await meeting(toolbar, "finish")).toEqual({ ok: true })
  await expect.poll(() => captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")
  // The meeting is the core's to keep, with the line that was said in it. Neither log holds a word of that line.
  const { meetings } = await core.call("meetings.list", {})
  expect(meetings).toMatchObject([{ status: "finished", keep: true }])
  const kept = await core.call("meetings.get", { meetingId: meetings[0].meetingId })
  expect(kept.lines).toMatchObject([{ channel: "microphone", text: SCRIPTED_LINE, echo: false }])
  for (const log of ["shell.log", "core.log"]) {
    expect(fs.readFileSync(path.join(homePaths(home).logsDir, log), "utf8")).not.toContain("quokka")
  }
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
  const refusals = (): string[] =>
    fs.readFileSync(path.join(homePaths(home).logsDir, "shell.log"), "utf8").match(/\[permissions\] request refused .*/g) ?? []

  expect(await asked(toolbar)).toBe("NotAllowedError")
  expect(await asked(settings)).toBe("NotAllowedError")
  expect(refusals()).toEqual([
    '[permissions] request refused {"permission":"media","window":"main"}',
    '[permissions] request refused {"permission":"media","window":"settings"}'
  ])

  // The capture page asks as soon as it is told to start. A refusal would end the capture at once, with no source.
  await hearingCore(home, stt)
  await meetingStarted(app, toolbar, false)
  if (audioInputHeldBack()) {
    await settings.waitForTimeout(2_000)
    expect((await captureState(settings)).stage).toBe("starting")
  } else {
    await expect.poll(async () => (await captureState(settings)).stage, { timeout: CAPTURE_READY_MS }).toBe("running")
  }
  expect(refusals()).toHaveLength(2)
  expect(await meeting(toolbar, "discard")).toEqual({ ok: true })
  await expect.poll(() => captureWindows(app)).toEqual([])
})
