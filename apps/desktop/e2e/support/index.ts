import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connectCore, homePaths, type CoreConnection } from "@kuroko/core/client"
import { launchEnvironment, launches } from "./launches"
import { linearStandInServer, type LinearStandInServer } from "./linearServer"
import { standInMicrophone, toneWav, UNSANDBOXED_AUDIO_SERVICE } from "./microphone"
import { scriptedModelServer, type ScriptedModelServer } from "./modelServer"
import { slackStandInServer, type SlackStandInServer } from "./slackServer"
import { scriptedSttServer, type ScriptedSttServer } from "./sttServer"

export { openedWithStandInKey, sealedWithStandInKey } from "./keychain"
export { filesHolding } from "./scan"

const APP_FOLDER = path.resolve(__dirname, "../..")
/** The sample workspace, which a core loads only through a development method. */
export const SAMPLE_WORKSPACE = path.resolve(APP_FOLDER, "../../fixtures/workspaces/small")
const CORE_SERVICE_NAME = "Kuroko Core"
/** Long enough for the second that passes before a first restart, and for a core to start after it. */
export const CORE_READY_MS = 15_000
/** Longer than a quit takes that waits its five seconds for the core and then kills it. */
const QUIT_MS = 15_000
/**
 * Has Chromium seal with a stand-in for the key it keeps in the Keychain. Every launch is given it: no test may read
 * or write the keychain of whoever runs the tests.
 */
const MOCK_KEYCHAIN = "--use-mock-keychain"

interface AppFixtures {
  /** A data folder of the test's own. It is removed when the test is over, however the test ended. */
  home: string
  /**
   * Starts the app on that folder, with the test's own variables unless others are given, any switches for Chromium
   * and any modules Electron is to load first, and quits it when the test is over, also when it is still starting then.
   */
  launchApp(env?: NodeJS.ProcessEnv, switches?: string[], loadedFirst?: string[]): Promise<ElectronApplication>
  /** A speech-to-text provider of the test's own, on this Mac. It is closed when the test is over. */
  stt: ScriptedSttServer
  /** A model provider of the test's own, on this Mac, which takes `MODEL_KEY` and no other. It is closed when the test is over. */
  models: ScriptedModelServer
  /** A stand-in for Linear of the test's own, on this Mac, which serves the made-up workspace. It is closed when the test is over. */
  linear: LinearStandInServer
  /** A stand-in for Slack of the test's own, on this Mac, which serves the made-up workspace. It is closed when the test is over. */
  slack: SlackStandInServer
}

/** A line for the scripted provider to say. No log may hold a word of it. */
export const SCRIPTED_LINE = "the quokka ships on friday"

/** The key a core is handed for the scripted provider, which is nobody's key. */
export const SCRIPTED_KEY = "made-up-key-for-the-scripted-provider"

/** The key the scripted model provider takes, which is nobody's key either. It has no shape a logger cuts short, as `sk-` is. */
export const MODEL_KEY = "made-up-key-for-the-scripted-model-provider"

/** The key a Linear account of a test is given, which is nobody's key: the stand-in reads none. */
export const LINEAR_KEY = "made-up-key-for-the-linear-stand-in"

/** The token the form is given for Slack: the stand-in accepts any, and the connector one of the form it reads. */
export const SLACK_TOKEN = "xoxp-made-up-token-for-the-slack-stand-in"

/** The shortest word of a line that is looked for in the logs by itself: a log has "the" and "is" in lines of its own. */
const SHORTEST_TELLING_WORD = 5

/** A text's words in lower case, each between two spaces, so that a phrase is found in it only as whole words. */
function wordsOf(text: string): string {
  return ` ${(text.toLowerCase().match(/[a-z]+/g) ?? []).join(" ")} `
}

/**
 * What the app's two logs hold of lines said in a meeting: a line that is there word for word, and any of its longer
 * words, wherever it is. A test says lines whose longer words no log has of its own, so what is found is a transcript's.
 */
export function loggedOf(home: string, lines: readonly string[]): string[] {
  const logs = ["shell.log", "core.log"].map((log) => fs.readFileSync(path.join(homePaths(home).logsDir, log), "utf8").toLowerCase())
  const words = logs.map(wordsOf)
  const whole = lines.filter((line) => words.some((log) => log.includes(wordsOf(line))))
  const telling = lines.flatMap((line) => line.split(" ")).filter((word) => word.length >= SHORTEST_TELLING_WORD)
  return [...new Set([...whole, ...telling.filter((word) => logs.some((log) => log.includes(word.toLowerCase())))])]
}

/** A test that gets its data folder and its app from here, so that neither outlives it. */
export const test = base.extend<AppFixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  home: async ({}, use) => {
    // A short path, resolved: the folder holds the core's Unix socket, whose path length is limited.
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kk-e2e-"))
    try {
      await use(home)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  stt: async ({}, use) => {
    const { stt, close } = await scriptedSttServer()
    try {
      await use(stt)
    } finally {
      await close()
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  models: async ({}, use) => {
    const { models, close } = await scriptedModelServer(MODEL_KEY)
    try {
      await use(models)
    } finally {
      await close()
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  linear: async ({}, use) => {
    const { linear, close } = await linearStandInServer()
    try {
      await use(linear)
    } finally {
      await close()
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  slack: async ({}, use) => {
    const { slack, close } = await slackStandInServer()
    try {
      await use(slack)
    } finally {
      await close()
    }
  },
  launchApp: async ({ home }, use) => {
    const launched = launches(quitApp)
    try {
      await use((env = process.env, switches = [], loadedFirst = []) => {
        // Electron loads a module before the app only when it is named ahead of the app's folder.
        const args = [...loadedFirst.flatMap((module) => ["--require", module]), APP_FOLDER, MOCK_KEYCHAIN, ...switches]
        return launched.note(electron.launch({ args, env: launchEnvironment(env, home) }))
      })
    } finally {
      await launched.quitAll()
    }
  }
})

/**
 * Quits the app and waits for it to go. An app still there after `QUIT_MS` is killed and reported: closing alone
 * waits without end, and a test that never returns from it leaves its data folder behind.
 */
export async function quitApp(app: ElectronApplication): Promise<void> {
  let killed = false
  const overdue = setTimeout(() => {
    killed = true
    app.process().kill("SIGKILL")
  }, QUIT_MS)
  try {
    await app.close()
  } finally {
    clearTimeout(overdue)
  }
  if (killed) throw new Error(`the app had not quit ${QUIT_MS} ms after it was asked to, and was killed`)
}

type LaunchApp = AppFixtures["launchApp"]

/** Has the settings window show a section, by the name the sidebar lists it under. */
export async function showSection(settings: Page, name: string): Promise<void> {
  await settings.getByRole("button", { name, exact: true }).click()
  await expect(settings.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible()
}

/** The title of the settings window's frame, by which the shell's own list of windows tells it from the others. */
export const SETTINGS_TITLE = "Kuroko Settings"

/** Closes the settings window as its close button does, and waits until its page has gone. */
export async function closeSettings(app: ElectronApplication, settings: Page): Promise<void> {
  await Promise.all([
    settings.waitForEvent("close"),
    app.evaluate(
      ({ BrowserWindow }, title) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.getTitle() === title)
          ?.close(),
      SETTINGS_TITLE
    )
  ])
}

/** The title of the window of the app's that has the focus, or undefined while none of them has it. */
export function focusedWindow(app: ElectronApplication): Promise<string | undefined> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.getTitle())
}

/**
 * How many windows the shell has, shown or not, once the shell has answered each of `pages` a request made now: it takes
 * a page's requests in their order, so what a page asked of it before is done.
 */
export async function windowCount(app: ElectronApplication, pages: Page[]): Promise<number> {
  await Promise.all(pages.map((page) => page.evaluate(`window.api.invoke("windows:state")`)))
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
}

/**
 * That number, and which of the windows has the focus. Behind a locked screen none ever reads as having it: only a test
 * that has seen a window read so, and is skipped where none can, learns anything from this.
 */
export async function windowsAndFocus(app: ElectronApplication, pages: Page[]): Promise<{ windows: number; focused: string | undefined }> {
  return { windows: await windowCount(app, pages), focused: await focusedWindow(app) }
}

/**
 * The app on Chromium's stand-in microphone, set to listen to the microphone alone, with its settings window open on
 * Diagnostics. `asksTheShell` leaves Chromium's stand-in for asking the user out, so that a request is put to the shell.
 */
export async function startedOnStandInMicrophone(
  launchApp: LaunchApp,
  { asksTheShell = false } = {}
): Promise<{ app: ElectronApplication; toolbar: Page; settings: Page }> {
  const tone = base.info().outputPath("tone.wav")
  fs.writeFileSync(tone, toneWav())
  const unsandboxed = base.info().outputPath("unsandboxedAudioService.cjs")
  fs.writeFileSync(unsandboxed, UNSANDBOXED_AUDIO_SERVICE)
  const app = await launchApp(process.env, standInMicrophone(tone, asksTheShell), [unsandboxed])
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  await toolbar.evaluate(`window.api.invoke("settings:update", { audioSource: "microphone" })`)
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Diagnostics")
  return { app, toolbar, settings }
}

/**
 * Waits until the toolbar's window holds all its page draws. The page asks the shell for a window of its size each time
 * that changes, so what it has just come to show can lie outside the window for a moment, where nobody sees it.
 */
export async function toolbarFitted(toolbar: Page): Promise<void> {
  const fits = `(() => {
    const drawn = document.getElementById("root")?.firstElementChild?.getBoundingClientRect()
    return drawn !== undefined && Math.ceil(drawn.width) <= window.innerWidth && Math.ceil(drawn.height) <= window.innerHeight
  })()`
  await expect.poll(() => toolbar.evaluate<boolean>(fits)).toBe(true)
}

/** The window of the app's that shows the page whose address ends so, once the shell has made it. */
export async function windowAt(app: ElectronApplication, ending: string): Promise<Page> {
  let found: Page | undefined
  await expect.poll(() => (found = app.windows().find((page) => page.url().endsWith(ending))) !== undefined).toBe(true)
  if (found === undefined) throw new Error(`the app has no window at an address that ends ${ending}`)
  return found
}

/** Connects as a client of its own, as soon as a core serves the socket; the connection has what that core said in its hello. */
export async function connectWhenServed(socketPath: string): Promise<CoreConnection> {
  let client: CoreConnection | undefined
  await expect(async () => {
    client = await connectCore({ socketPath, client: "kuroko-e2e" })
  }).toPass({ timeout: CORE_READY_MS, intervals: [50] })
  if (client === undefined) throw new Error(`no core served ${socketPath}`)
  return client
}

/**
 * Sets the app's core up to hear, as a client of its own: a made-up key for Deepgram, and the scripted provider's
 * address in place of Deepgram's. No window can change that address, and the key is one the vault never held.
 */
export async function hearingCore(home: string, stt: ScriptedSttServer): Promise<CoreConnection> {
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("secrets.set", { name: "deepgram.apiKey", value: SCRIPTED_KEY })
  await client.call("settings.set", { changes: { "stt.provider": "deepgram", "stt.endpoints": { deepgram: stt.url } } })
  return client
}

/**
 * Sets the app's core up to answer from the sample workspace, or from a copy of it, as a client of its own: the scripted
 * provider's address in place of OpenAI's, the key that provider takes, which the vault never held, and a vector for every chunk.
 */
export async function answeringCore(home: string, models: ScriptedModelServer, workspace = SAMPLE_WORKSPACE): Promise<CoreConnection> {
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", { changes: { "models.endpoints": { openai: models.url } } })
  await client.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  const loaded = await client.call("dev.seed", { path: workspace })
  await expect
    .poll(async () => (await client.call("health", {})).vectors, { timeout: CORE_READY_MS })
    .toEqual({ embedded: loaded.chunks, waiting: 0 })
  return client
}

/**
 * Has a source of a workspace folder delete an object: writes the removal a read of that source would bring, dated a
 * second after the object's last version, at the end of the source's file there, which `file` names.
 */
export function deletedAtItsSource(workspace: string, file: string, objectId: string): void {
  const events = path.join(workspace, file)
  const versions = fs
    .readFileSync(events, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { objectId: string; occurredAt: string })
    .filter((event) => event.objectId === objectId)
  const last = versions.reduce((latest, version) => (version.occurredAt > latest.occurredAt ? version : latest))
  const occurredAt = new Date(Date.parse(last.occurredAt) + 1_000).toISOString()
  const removal = { ...last, sourceVersion: occurredAt, occurredAt, op: "tombstone", via: "poll", actorRef: null, payload: null }
  fs.appendFileSync(events, `${JSON.stringify(removal)}\n`)
}

/** The id of the core's process: Electron lists it among the app's own, under the name the shell gave it. */
export async function coreProcessId(app: ElectronApplication, former?: number): Promise<number> {
  let found: number | undefined
  // Electron lists a process a moment after it starts, and drops one a moment after it has gone.
  await expect(async () => {
    const listed = await app.evaluate(({ app: electronApp }) =>
      electronApp.getAppMetrics().map(({ pid, type, name }) => ({ pid, type, name }))
    )
    const cores = listed.filter(({ type, name }) => type === "Utility" && name === CORE_SERVICE_NAME).map(({ pid }) => pid)
    expect(cores, `the processes named ${CORE_SERVICE_NAME} among ${JSON.stringify(listed)}`).toHaveLength(1)
    expect(cores[0]).not.toBe(former)
    found = cores[0]
  }).toPass({ timeout: CORE_READY_MS, intervals: [50] })
  if (found === undefined) throw new Error(`Electron lists no process named ${CORE_SERVICE_NAME}`)
  return found
}
