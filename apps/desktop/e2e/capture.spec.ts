import { expect, type ElectronApplication, type Page } from "@playwright/test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import { DEVELOPMENT_CAPTURE } from "../src/main/capture/development"
import type { CaptureState } from "../src/shared/capture"
import { test } from "./support"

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

/** Raises one of the events by which a run from the source tree starts and stops a capture, inside the main process. */
function raise(app: ElectronApplication, event: string): Promise<void> {
  return app.evaluate(({ app: electronApp }, name) => void electronApp.emit(name), event)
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

test("a capture has a window of its own that is never shown, is made again when its process is killed, and goes when the capture stops", async ({
  launchApp
}) => {
  const { app, toolbar, settings } = await started(launchApp)
  const microphoneAccess = (): Promise<string> =>
    app.evaluate(({ systemPreferences }) => systemPreferences.getMediaAccessStatus("microphone"))
  const accessBefore = await microphoneAccess()

  // Nothing captures until a capture is started: there is no window for it, and nothing about it in the settings.
  expect(await captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")
  await expect(settings.getByRole("heading", { name: "Capture" })).toHaveCount(0)

  const [capturePage] = await Promise.all([app.waitForEvent("window"), raise(app, DEVELOPMENT_CAPTURE.start)])
  expect(capturePage.url()).toMatch(/\/capture\.html$/)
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

  // Stopped, the capture has no window left, and the settings say nothing of it any more.
  await raise(app, DEVELOPMENT_CAPTURE.stop)
  await expect.poll(() => captureWindows(app)).toEqual([])
  expect(await captureState(settings)).toMatchObject({ stage: "idle", restarts: 1 })
  await expect(settings.getByRole("heading", { name: "Capture" })).toHaveCount(0)
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  // Nobody was asked for the microphone, so nobody answered.
  expect(await microphoneAccess()).toBe(accessBefore)
})

test("a capture sends the microphone's frames fifty times a second, one after the other, and goes on after its window's process is killed", async ({
  launchApp
}) => {
  test.skip(audioInputHeldBack(), "the Mac's screen is locked or its lid is closed, and macOS then starts no audio input")
  const { app, settings } = await started(launchApp)

  await Promise.all([app.waitForEvent("window"), raise(app, DEVELOPMENT_CAPTURE.start)])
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

  // The window's process is killed. The frames come again from the window made in its place, further on the same clock.
  await killed(app, made.pid)
  await expect
    .poll(async () => (await captureState(settings)).microphone.frames, { timeout: CAPTURE_READY_MS })
    .toBeGreaterThan(steady.state.microphone.frames)
  const resumed = await followed(settings, 50)
  expect(resumed.state).toMatchObject({ stage: "running", restarts: 1 })
  expect(resumed.state.microphone.lastSample).toBeGreaterThan(steady.state.microphone.lastSample ?? 0)

  await raise(app, DEVELOPMENT_CAPTURE.stop)
  await expect.poll(() => captureWindows(app)).toEqual([])
  expect((await captureState(settings)).stage).toBe("idle")
})

// Without Chromium's stand-in for asking the user, each request is put to the shell, which is what answers it.
test("the shell refuses the microphone to a window on screen that asks for it, and gives it to the capture window", async ({
  home,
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
  await Promise.all([app.waitForEvent("window"), raise(app, DEVELOPMENT_CAPTURE.start)])
  if (audioInputHeldBack()) {
    await settings.waitForTimeout(2_000)
    expect((await captureState(settings)).stage).toBe("starting")
  } else {
    await expect.poll(async () => (await captureState(settings)).stage, { timeout: CAPTURE_READY_MS }).toBe("running")
  }
  expect(refusals()).toHaveLength(2)
  await raise(app, DEVELOPMENT_CAPTURE.stop)
  await expect.poll(() => captureWindows(app)).toEqual([])
})
