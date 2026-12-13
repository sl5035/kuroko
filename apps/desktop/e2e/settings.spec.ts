import { expect, type ElectronApplication, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import { AUDIO_CHANNEL_SYSTEM, AUDIO_SAMPLE_RATE_HZ, type AudioFrame } from "@kuroko/protocol"
import type { CaptureState } from "../src/shared/capture"
import type { MeetingReply } from "../src/shared/ipc"
import {
  answeringCore,
  closeSettings,
  connectWhenServed,
  CORE_READY_MS,
  coreProcessId,
  filesHolding,
  focusedWindow,
  hearingCore,
  loggedOf,
  MODEL_KEY,
  quitApp,
  SAMPLE_WORKSPACE,
  SETTINGS_TITLE,
  showSection,
  startedOnStandInMicrophone,
  test,
  windowAt
} from "./support"
import { audioInputHeldBack } from "./support/microphone"
import { LISTED_MODELS } from "./support/modelServer"
import { focusHeldBack } from "./support/screen"
import { SHORTCUTS_IN_TEST, type ShortcutsInTest } from "./support/shortcuts"

/** Nobody's key: no provider is ever sent it. */
const MADE_UP_KEY = "made-up-anthropic-key-for-the-settings-0123456789"
/** Notes whose longer words no log has of its own, so one that is found there came from the notes. */
const NOTES = "my wombat squad owns the quokka rollout"
const LATER_NOTES = "the numbat crew minds the bilby burrow"
/** A question the scripted model provider answers from the sample workspace, with a line that cites its source. */
const USAGE_QUESTION = "Who owns ENG-101, the billing migration?"
/** The page asks a running core again every five seconds: long enough for that to have happened twice over. */
const ASKED_AGAIN_MS = 15_000
/** How long each frame is that a test's own client sends as the other side's audio. */
const FRAME_MS = 100
/** How many of them it sends, 90 seconds in all: a length that reads in minutes, at a cost above the least that is shown. */
const HEARD_FRAMES = 900
/** As long as the shell waits for a listing of the microphones, from the making of its window. */
const LISTED_MS = 10_000
/** Long enough for a meeting's capture window to be made, its page loaded and the microphone opened in it, on a busy machine. */
const CAPTURE_READY_MS = 20_000
/** The words of General's switch that asks macOS to leave Kuroko's windows out of screen captures. */
const CAPTURE_HIDING_SWITCH = "Ask macOS to leave Kuroko out of screen captures"
/** Nobody's Notion token, typed into the form that adds a source and never sent: no Notion stand-in exists. */
const NOTION_TOKEN = "made-up-notion-token-for-the-consent-form"
/** How Notion's notice begins, and the agreement to it that the form asks for before it sends. */
const NOTION_NOTICE = /^Kuroko copies to this Mac the text of the pages you choose/
const NOTION_AGREEMENT = "I agree that Kuroko reads, keeps and sends what this notice describes."

/**
 * One more person for a copy of the sample workspace, whose full name is alike Ines Calder's and nobody else's, in a source
 * that knows no Ines Calder: the one pair of the sample's people whose names are alike.
 */
const INEZ = {
  source: "gdrive",
  objectId: "gdrive:user:7009",
  sourceVersion: "2026-10-02T00:00:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-02T00:00:00.000Z",
  actorRef: null,
  visibility: "public",
  kind: "person",
  op: "upsert",
  payload: {
    url: null,
    createdAt: "2026-10-02T00:00:00.000Z",
    displayName: "Inez Calder",
    handle: "inez",
    email: "inez@elsewhere.example",
    bot: false
  }
}

/** The roles a row of Usage can be of, in the order the section lists them, each under its name there. */
const USAGE_ROLES: ReadonlyArray<{ role: string; label: string }> = [
  { role: "answer.fast", label: "Fast answers" },
  { role: "answer.deep", label: "Deep answers" },
  { role: "classify", label: "Classifying" },
  { role: "extract", label: "Reading for search" },
  { role: "embed", label: "Embedding" }
]

/** What a core counts of the calls for one role on one day, as much of it as Usage shows. */
interface Used {
  calls: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  costUsd: number | null
}

/** Two days of one role as one. A cost the core does not know adds nothing, and the sum is unknown only when both are. */
function added(one: Used, other: Used): Used {
  return {
    calls: one.calls + other.calls,
    inputTokens: one.inputTokens + other.inputTokens,
    cachedTokens: one.cachedTokens + other.cachedTokens,
    outputTokens: one.outputTokens + other.outputTokens,
    costUsd: one.costUsd === null ? other.costUsd : one.costUsd + (other.costUsd ?? 0)
  }
}

/** The cells of a row of Usage after its name, as the section has to write them: the counts, then the cost to a hundredth of a cent. */
function cellsOf({ calls, inputTokens, cachedTokens, outputTokens, costUsd }: Used): string[] {
  const counts = [calls, inputTokens, cachedTokens, outputTokens].map((count) => count.toLocaleString("en-US"))
  if (costUsd === null) return [...counts, "Unknown"]
  return [...counts, costUsd > 0 && costUsd < 0.0001 ? "< $0.0001" : `$${costUsd.toFixed(4)}`]
}

/** What a core counts of the streams opened at one provider on one day, as much of it as Usage shows. */
interface Streamed {
  streams: number
  audioMs: number
  openMs: number
  costUsd: number | null
}

/** A length under an hour as a speech row of Usage has to write it: the minutes, then the seconds in two digits. */
function inDigits(ms: number): string {
  return `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1_000) % 60).padStart(2, "0")}`
}

/** The cells of a speech row of Usage after its provider's name, as the section has to write them: the streams, both lengths, the cost. */
function speechCellsOf({ streams, audioMs, openMs, costUsd }: Streamed): string[] {
  const counts = [streams.toLocaleString("en-US"), inDigits(audioMs), inDigits(openMs)]
  if (costUsd === null) return [...counts, "Unknown"]
  return [...counts, costUsd > 0 && costUsd < 0.0001 ? "< $0.0001" : `$${costUsd.toFixed(4)}`]
}

/** The titles of the app's windows as the shell has them, which is what their frames show. */
function windowTitles(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.getTitle()))
}

/**
 * Whether macOS is asked to leave each of the toolbar's, the panel's and the settings window's windows out of screen
 * captures, by the page each shows. A window on the capture page is none of them: it is never shown.
 */
function leftOutOfCaptures(app: ElectronApplication): Promise<Record<string, boolean>> {
  return app.evaluate(({ BrowserWindow }) =>
    Object.fromEntries(
      BrowserWindow.getAllWindows().flatMap((window): Array<[string, boolean]> => {
        const page = /#\/(main|chat|settings)$/.exec(window.webContents.getURL())?.[1]
        return page === undefined ? [] : [[page, window.isContentProtected()]]
      })
    )
  )
}

/** Where the capture stands, asked over the channel the Diagnostics section asks on. */
function captureState(window: Page): Promise<CaptureState> {
  return window.evaluate<CaptureState>(`window.api.invoke("capture:state")`)
}

/** Asks for a control of the meeting over the bridge, as the toolbar's buttons do. */
function meeting(window: Page, control: "start" | "discard", options?: { keep: boolean }): Promise<MeetingReply> {
  return window.evaluate<MeetingReply>(`window.api.invoke("meeting:${control}", ${JSON.stringify(options)})`)
}

/**
 * Has the settings page keep what it shows from now on in `window.statesShown`, oldest first: each state, with
 * "| facts" after it while the page lists what the core says of itself. A page that was loaded again would have lost it.
 */
const KEEP_STATES_SHOWN = `void (() => {
  const shown = () => {
    const state = document.querySelector('[role="status"]')?.innerText.replace(/\\s+/g, " ") ?? null
    return document.querySelector("dl") ? state + " | facts" : state
  }
  window.statesShown = [shown()]
  const keep = () => {
    if (window.statesShown.at(-1) !== shown()) window.statesShown.push(shown())
  }
  new MutationObserver(keep).observe(document.body, { subtree: true, childList: true, characterData: true })
})()`

/** What a section says over what it holds while the core that went is started again. */
const CORE_STARTED_AGAIN = "Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs."

/**
 * Kills the app's core, and the one started in its place once that one serves: the second exit is followed by two
 * seconds in which no core runs, which is long enough for a test to type something into a section.
 */
async function coreKilledTwice(app: ElectronApplication, home: string): Promise<void> {
  const first = await coreProcessId(app)
  process.kill(first, "SIGKILL")
  const second = await coreProcessId(app, first)
  const served = await connectWhenServed(homePaths(home).socket)
  served.close()
  process.kill(second, "SIGKILL")
}

test("the settings window shows what the core is doing, follows it through a restart, and closes without quitting the app", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // What the window has to show is asked of the core by a client of the test's own.
  const client = await connectWhenServed(homePaths(home).socket)
  const { coreVersion } = await client.call("health", {})
  client.close()

  // Nothing opens the window but the user: until the gear is clicked there is the toolbar alone.
  expect(await windowTitles(app)).not.toContain(SETTINGS_TITLE)
  const gear = toolbar.getByRole("button", { name: "Settings" })
  const [settings] = await Promise.all([app.waitForEvent("window"), gear.click()])
  expect(settings.url()).toMatch(/#\/settings$/)

  // The window opens on the first section its sidebar lists. What the core is doing is in the last one.
  await expect(settings.getByRole("heading", { name: "Keys", exact: true })).toBeVisible()
  await showSection(settings, "Diagnostics")
  await expect(settings.getByRole("status")).toHaveText("Running")
  await expect(settings.getByText(coreVersion, { exact: true })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Open the log folder" })).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("settings.png") })

  // An ordinary window under its own title, which the page's title has not replaced. It is hidden from screen
  // capture as the overlay is, and does not float over the other apps as the overlay does.
  const made = await app.evaluate(({ BrowserWindow }, title) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === title)
    return window && { hiddenFromCapture: window.isContentProtected(), floating: window.isAlwaysOnTop(), resizable: window.isResizable() }
  }, SETTINGS_TITLE)
  expect(made).toEqual({ hiddenFromCapture: true, floating: false, resizable: true })

  // There is only ever one: asked for again, no second window is made.
  await toolbar.evaluate(`window.api.invoke("windows:show-settings")`)
  expect((await windowTitles(app)).filter((title) => title === SETTINGS_TITLE)).toHaveLength(1)

  // While the window is in sight the page asks the core again by itself, so the uptime it shows moves on. Whether it
  // stops out of sight cannot be seen from here: Playwright holds every page it drives in sight.
  const uptime = settings.locator('dt:text-is("Uptime") + dd')
  const uptimeShown = await uptime.textContent()
  await expect.poll(() => uptime.textContent(), { timeout: ASKED_AGAIN_MS }).not.toBe(uptimeShown)

  const loadedAt = await settings.evaluate(`performance.timeOrigin`)
  await settings.evaluate(KEEP_STATES_SHOWN)
  process.kill(await coreProcessId(app), "SIGKILL")
  // "Starting…" shows between the two for as long as the new core takes to answer, which can be less than a frame.
  // What a core said of itself goes when that core does: the list comes back only with the next core's own answer.
  await expect
    .poll(() => settings.evaluate(`window.statesShown.filter((shown) => shown !== "Starting…")`), { timeout: CORE_READY_MS })
    .toEqual(["Running | facts", "Restarting The core stopped unexpectedly. Kuroko is starting it again.", "Running", "Running | facts"])
  // The core that was started in the first one's place answers for itself, in the page that was there all along.
  await expect(settings.getByText(coreVersion, { exact: true })).toBeVisible()
  expect(await settings.evaluate(`performance.timeOrigin`)).toBe(loadedAt)

  // Closing the window closes that window: the toolbar stays, and the gear opens the settings again.
  await closeSettings(app, settings)
  expect(await windowTitles(app)).not.toContain(SETTINGS_TITLE)
  await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
  const [reopened] = await Promise.all([app.waitForEvent("window"), gear.click()])
  await showSection(reopened, "Diagnostics")
  await expect(reopened.getByRole("status")).toHaveText("Running")
})

// Behind a locked screen or a screen saver no window of any app takes the focus, whatever the code does. So this is a
// test of its own, skipped there: nothing else that is checked of the settings window waits behind it.
test("the settings window takes the focus when the user opens it", async ({ launchApp }) => {
  test.skip(focusHeldBack(), "the Mac's screen is locked or its screen saver is up, and no window takes the focus then")
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])

  // It is shown a moment after it is made, and has the focus from then on.
  await expect.poll(() => focusedWindow(app)).toBe(SETTINGS_TITLE)
})

test("the Keys, Models and Notes sections show what the core holds, and what is saved in them is what the core then holds", async ({
  home,
  models,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  // What the sections have to show, and what became of what they saved, is asked of the core by a client of the test's own.
  const client = await connectWhenServed(homePaths(home).socket)
  // Before the made-up key is saved, Anthropic's address is the scripted provider's, to which its client adds `/v1/models`
  // itself: a section that asked for Anthropic's models by itself would send the key there, and never to Anthropic.
  await client.call("settings.set", { changes: { "models.endpoints": { anthropic: new URL(models.url).origin } } })
  const status = settings.getByRole("status")
  const save = settings.getByRole("button", { name: "Save" })

  // Keys is where the window opens, as the first section the sidebar lists: a row for each provider under what its key
  // is for, and no key set.
  await expect(settings.getByRole("navigation", { name: "Settings" }).getByRole("button")).toHaveText([
    "Keys",
    "General",
    "Models",
    "Notes",
    "Key terms",
    "Sources",
    "People",
    "Meetings",
    "Calendar",
    "Usage",
    "Activity",
    "Diagnostics"
  ])
  await expect(settings.getByRole("heading", { name: "Keys", exact: true })).toBeVisible()
  const answers = settings.getByRole("region", { name: "Answers" })
  const speech = settings.getByRole("region", { name: "Speech-to-text" })
  await expect(answers.getByRole("heading", { level: 3 })).toHaveText(["OpenAI", "Anthropic"])
  await expect(speech.getByRole("heading", { level: 3 })).toHaveText(["AssemblyAI", "Deepgram"])
  await expect(status).toHaveText(["Not set", "Not set", "Not set", "Not set"])
  await expect(speech.getByText(/^Opt out of model training in your AssemblyAI account/)).toBeVisible()

  // With no key for a model that answers, Models says so, and where one goes.
  await showSection(settings, "Models")
  const noAnswerKey = settings.getByText(
    "No key for a model that answers is set yet, so Kuroko answers only a plain question about one issue, from the record. Add one under Keys."
  )
  await expect(noAnswerKey).toBeVisible()

  // What the shell will not take as a key is not saved, and the row says why in the shell's own words.
  await showSection(settings, "Keys")
  const anthropic = settings.getByRole("form", { name: "Anthropic" })
  const field = anthropic.getByLabel("Anthropic key")
  await field.fill("no key is written with an é")
  await anthropic.getByRole("button", { name: "Save" }).click()
  await expect(anthropic.getByRole("alert")).toHaveText(
    "Kuroko can't use that as a key. Paste it again as your provider shows it: 1,024 characters at most, on one line."
  )
  await expect(anthropic.getByRole("status")).toHaveText("Not set")

  // A key that is saved is marked so because the core says that it holds it, and the page has nothing of it after that.
  await field.fill(MADE_UP_KEY)
  await anthropic.getByRole("button", { name: "Save" }).click()
  await expect(anthropic.getByRole("status")).toHaveText("Saved")
  await expect(anthropic.getByRole("alert")).toHaveCount(0)
  await expect(field).toHaveValue("")
  expect(await settings.content()).not.toContain(MADE_UP_KEY)
  const held = (await client.call("secrets.status", {})).secrets.filter(({ set }) => set)
  expect(held.map(({ name }) => name)).toEqual(["anthropic.apiKey"])
  await settings.screenshot({ path: test.info().outputPath("keys.png") })

  // Models has a row for every role the core has and one for the embedding model, each left to the core.
  await showSection(settings, "Models")
  const rows = ["Fast answers", "Deep answers", "Classifying", "Reading for search", "Embedding"]
  await expect(settings.getByRole("group").getByRole("heading")).toHaveText(rows)
  for (const row of rows) await expect(settings.getByRole("group", { name: row }).getByLabel("Provider")).toHaveValue("default")
  // The section asked the core which keys it holds before this question was put, so that answer is in by now.
  await settings.evaluate(`window.api.core.call("secrets.status", {})`)
  await expect(noAnswerKey).toHaveCount(0)

  // A role that is given a provider is not saved before it has a model.
  const fast = settings.getByRole("group", { name: "Fast answers" })
  await expect(status).toHaveText("Saved")
  await fast.getByLabel("Provider").selectOption({ label: "Anthropic" })
  await expect(status).toHaveText("Fast answers has a provider and no model. Type the model's name, or choose Default.")
  await expect(save).toBeDisabled()
  // A name the protocol does not take is refused on its way to the core, which the section says by the error's code.
  await fast.getByLabel("Model", { exact: true }).fill("claude made up")
  await expect(status).toHaveText("Not saved yet")
  await save.click()
  await expect(settings.getByRole("alert")).toHaveText("Kuroko can't use that value. Check what you entered, then try again.")
  expect((await client.call("settings.get", {})).settings["models.roles"]["answer.fast"]).toBeNull()
  // With a name it does take, the role is what the core then holds, beside the roles that were not touched.
  await fast.getByLabel("Model", { exact: true }).fill("claude-made-up-5")
  await save.click()
  await expect(status).toHaveText("Saved")
  await expect(settings.getByRole("alert")).toHaveCount(0)
  expect((await client.call("settings.get", {})).settings["models.roles"]).toEqual({
    "answer.fast": { provider: "anthropic", model: "claude-made-up-5", effort: "low" },
    "answer.deep": null,
    classify: null,
    extract: null
  })
  await settings.getByRole("heading", { name: "Models", exact: true }).scrollIntoViewIfNeeded()
  await settings.screenshot({ path: test.info().outputPath("models.png") })

  // Notes are saved when their field is left, by a press on Save as by any other way out of it.
  await showSection(settings, "Notes")
  const notes = settings.getByLabel("Background notes")
  await expect(notes).toHaveValue("")
  await expect(settings.getByText("0 of 4,000 characters")).toBeVisible()
  await notes.fill(NOTES)
  await expect(status).toHaveText("Not saved yet")
  // The caret is in the field, so the press leaves it, and that saves: the save switches Save off before the press is
  // over. What the button sends by itself is checked where a save has failed and the caret is not in the field.
  await save.click()
  await expect(status).toHaveText("Saved")
  expect((await client.call("settings.get", {})).settings["answer.notes"]).toBe(NOTES)
  await notes.fill(LATER_NOTES)
  await notes.blur()
  await expect(status).toHaveText("Saved")
  expect((await client.call("settings.get", {})).settings["answer.notes"]).toBe(LATER_NOTES)
  await settings.screenshot({ path: test.info().outputPath("notes.png") })
  // Notes that another client changes are shown as the core then holds them, without being asked for.
  await client.call("settings.set", { changes: { "answer.notes": NOTES } })
  await expect(notes).toHaveValue(NOTES)
  client.close()

  // A core that goes is said to be away, over what was read of it. The section is itself again once a core runs, with
  // nothing asked of it: the notes are in the database the next core opens.
  process.kill(await coreProcessId(app), "SIGKILL")
  await expect(
    settings.getByText("Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs.")
  ).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("notes-core-away.png") })
  await expect(notes).toHaveValue(NOTES)
  await expect(settings.getByText(/^Kuroko's core is /)).toHaveCount(0, { timeout: CORE_READY_MS })
  await notes.fill(LATER_NOTES)
  await save.click()
  await expect(status).toHaveText("Saved")
  const next = await connectWhenServed(homePaths(home).socket)
  expect((await next.call("settings.get", {})).settings["answer.notes"]).toBe(LATER_NOTES)
  next.close()

  // The notes are the core's to keep, in its database: no log has a word of them. The key is sealed, and nowhere as it was typed.
  expect(loggedOf(home, [NOTES, LATER_NOTES])).toEqual([])
  await quitApp(app)
  expect(filesHolding(home, MADE_UP_KEY)).toEqual([])
  // Nothing went to Anthropic's address, a listing of its models or any other request: the scripted provider takes the test's
  // own key alone, and would have counted one that came with this key as refused.
  expect(models.listings()).toBe(0)
  expect(models.refused()).toBe(0)
})

test("General's switch has macOS leave the toolbar, the panel and the settings window out of screen captures or not, and only the installed app can start at login", async ({
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // The panel's window is made the first time it is shown.
  await toolbar.getByTitle("Answers and chat").click()
  await windowAt(app, "#/chat")
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "General")

  // On from the start, for each window the user sees. The window that General's list of the microphones makes is on the
  // capture page, and is left as it is: it is never shown, and lives no longer than its listing.
  const hiding = settings.getByRole("switch", { name: CAPTURE_HIDING_SWITCH })
  await expect(hiding).toHaveAttribute("aria-checked", "true")
  await expect(settings.getByText(/^On: Kuroko asks macOS to leave its windows out of screenshots/)).toBeVisible()
  expect(await leftOutOfCaptures(app)).toEqual({ main: true, chat: true, settings: true })
  await settings.screenshot({ path: test.info().outputPath("general.png") })

  await hiding.click()
  await expect(hiding).toHaveAttribute("aria-checked", "false")
  await expect(settings.getByText(/^Off: Kuroko's windows show in screenshots/)).toBeVisible()
  await expect.poll(() => leftOutOfCaptures(app)).toEqual({ main: false, chat: false, settings: false })
  await hiding.click()
  await expect(hiding).toHaveAttribute("aria-checked", "true")
  await expect.poll(() => leftOutOfCaptures(app)).toEqual({ main: true, chat: true, settings: true })

  // A copy that runs from its source folder never asks macOS for a login item, so its switch can't be flipped.
  await expect(settings.getByText("Only the installed Kuroko can start at login. This copy runs from its source folder.")).toBeVisible()
  await expect(settings.getByRole("switch", { name: "Start Kuroko when you log in" })).toBeDisabled()
})

test("General lists the stand-in microphones by name, and a meeting's capture runs on the one chosen there", async ({
  home,
  stt,
  launchApp
}) => {
  const { toolbar, settings } = await startedOnStandInMicrophone(launchApp)
  await showSection(settings, "General")

  // The list is in once it can be asked for again: Default first, then each microphone of Chromium's stand-in by its name.
  // The listing opens none of them, so a list that came without the names offers Default alone, and fails here.
  const microphone = settings.getByRole("combobox", { name: "Microphone", exact: true })
  await expect(settings.getByRole("button", { name: "List again" })).toBeEnabled({ timeout: LISTED_MS })
  const offered = await microphone.locator("option").allTextContents()
  expect(offered[0]).toMatch(/^Default: /)
  expect(offered.length).toBeGreaterThan(1)
  expect(offered.slice(1).filter((label) => !label.startsWith("Fake "))).toEqual([])
  await settings.screenshot({ path: test.info().outputPath("general-microphones.png") })

  // What is chosen is the microphone's id, which the shell saves.
  const chosen = (await microphone.locator("option").nth(1).getAttribute("value")) ?? ""
  await microphone.selectOption(chosen)
  await expect(microphone).toHaveValue(chosen)
  expect(await settings.evaluate<string>(`window.api.invoke("settings:get").then((saved) => saved.audioDeviceId)`)).toBe(chosen)

  // The listing's own window is no capture of the shell's: nothing captures until a meeting starts.
  expect((await captureState(settings)).stage).toBe("idle")
  await hearingCore(home, stt)
  await expect.poll(() => meeting(toolbar, "start", { keep: false }), { timeout: CORE_READY_MS, intervals: [100] }).toEqual({ ok: true })
  await expect.poll(async () => (await captureState(settings)).stage).not.toBe("idle")
  // A capture that starts opens the microphone by the id it was given and no other, so its frames come from the one chosen.
  // Behind a locked screen or a closed lid macOS starts no audio input, and no frame comes.
  if (!audioInputHeldBack()) {
    await expect.poll(async () => (await captureState(settings)).microphone.frames, { timeout: CAPTURE_READY_MS }).toBeGreaterThan(0)
    expect((await captureState(settings)).stage).toBe("running")
  }
  expect(await meeting(toolbar, "discard")).toEqual({ ok: true })
})

test("the speech-to-text provider chosen in General is what the core then holds, and Automatic leaves the choice to the core", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  const client = await connectWhenServed(homePaths(home).socket)
  const held = async (): Promise<string | null> => (await client.call("settings.get", {})).settings["stt.provider"]
  await showSection(settings, "General")

  const provider = settings.getByLabel("Speech-to-text provider", { exact: true })
  await expect(provider).toHaveValue("automatic")
  await provider.selectOption("deepgram")
  await expect.poll(held).toBe("deepgram")
  await expect(provider).toHaveValue("deepgram")
  // No key is saved for it, and the section says what that does to a meeting.
  await expect(
    settings.getByText("No Deepgram key is saved, so a meeting can't listen. Add one under Keys, or choose Automatic.")
  ).toBeVisible()

  await provider.selectOption("automatic")
  await expect.poll(held).toBeNull()
  await expect(provider).toHaveValue("automatic")
  client.close()
})

test("a shortcut recorded in General holds every global shortcut back while it is recorded, and runs its action once it is saved", async ({
  launchApp
}) => {
  // The app's shortcuts are registered with a stand-in, never with this Mac, which also notes whether they are held back.
  const shortcutsInTest = test.info().outputPath("shortcutsInTest.cjs")
  fs.writeFileSync(shortcutsInTest, SHORTCUTS_IN_TEST)
  const app = await launchApp(process.env, [], [shortcutsInTest])
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "General")
  const heldBack = (): Promise<boolean> => app.evaluate(() => (globalThis as unknown as ShortcutsInTest).shortcutsSuspendedInTest)
  const toolbarShown = (): Promise<boolean> =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((window) => window.webContents.getURL().endsWith("#/main") && window.isVisible())
    )

  // While the row records, the keys pressed are the window's alone: no shortcut of the app's takes them.
  const row = settings.getByRole("group", { name: "Hide or show Kuroko" })
  await expect(row.getByRole("status")).toHaveText("None")
  expect(await heldBack()).toBe(false)
  await row.getByRole("button", { name: "Record" }).click()
  await expect(row.getByRole("status")).toHaveText("Press the keys, or Esc to stop")
  await expect.poll(heldBack).toBe(true)

  // The keys are saved as they are pressed, and the hold ends with the recording.
  await settings.keyboard.press("Control+Alt+KeyK")
  await expect(row.getByRole("status")).toHaveText("⌃⌥K")
  await expect.poll(heldBack).toBe(false)
  const saved = `window.api.invoke("settings:get").then((shell) => shell.shortcuts.toggleAll)`
  expect(await settings.evaluate<string>(saved)).toBe("Control+Alt+K")

  // Pressed in any app, the keys now hide the toolbar, with every other window of Kuroko's.
  await expect.poll(toolbarShown).toBe(true)
  await app.evaluate(
    (_electron, accelerator) => (globalThis as unknown as ShortcutsInTest).pressShortcutInTest(accelerator),
    "Control+Alt+K"
  )
  await expect.poll(toolbarShown).toBe(false)
})

test("Models asks OpenAI for its models only when its button is pressed, and offers the ones listed in the model's field", async ({
  home,
  models,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // OpenAI's requests go to the scripted provider, under the key it takes, as they do for a core that answers.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", { changes: { "models.endpoints": { openai: models.url } } })
  await client.call("secrets.set", { name: "openai.apiKey", value: MODEL_KEY })
  client.close()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Models")

  // A row given OpenAI asks nothing by itself: the request takes the key to the provider, which only a press may have done.
  const fast = settings.getByRole("group", { name: "Fast answers" })
  await fast.getByLabel("Provider").selectOption({ label: "OpenAI" })
  const show = fast.getByRole("button", { name: "Show OpenAI's models" })
  await expect(show).toBeVisible()
  expect(models.listings()).toBe(0)
  expect(models.refused()).toBe(0)

  // Pressed, it asks once, and the model's field offers each model listed, through the list the field names.
  await show.click()
  const field = fast.getByLabel("Model", { exact: true })
  await expect(field).toHaveAttribute("list", /.+/)
  const offered = settings.locator(`datalist[id="${await field.getAttribute("list")}"] > option`)
  await expect(offered).toHaveCount(LISTED_MODELS.length)
  for (const [place, id] of LISTED_MODELS.entries()) await expect(offered.nth(place)).toHaveAttribute("value", id)
  expect(models.listings()).toBe(1)
  expect(models.refused()).toBe(0)
  expect(models.requests()).toEqual([])
})

test("the Sources section lists a source once the core holds it and keeps it through a restart, and the Usage section says that no model was called, no stream opened and nothing paused", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  // What the sections have to show is asked of the core by a client of the test's own, which also loads the source.
  const client = await connectWhenServed(homePaths(home).socket)

  // With nothing connected, the section says so, and that a source is added below.
  await showSection(settings, "Sources")
  await expect(settings.getByText("No source is connected yet. Add one below.", { exact: true })).toBeVisible()
  await settings.screenshot({ path: test.info().outputPath("sources-none.png") })

  // The section was open all along: it asks the core again by itself, and lists the sample workspace once it is loaded.
  await client.call("dev.seed", { path: SAMPLE_WORKSPACE })
  const { accounts } = await client.call("sources.list", {})
  expect(accounts).toHaveLength(1)
  const [{ label, source: kind, events, chunks, streams }] = accounts
  // The sample holds more than one of each, so what the section says of them is in the plural.
  expect(Math.min(events, chunks, streams.length)).toBeGreaterThan(1)
  const source = settings.getByRole("region", { name: label, exact: true })
  await expect(source).toBeVisible({ timeout: ASKED_AGAIN_MS })
  await expect(source.getByText(kind, { exact: true })).toBeVisible()
  await expect(source.getByRole("status")).toHaveText("Connected")
  await expect(source.getByText(`${events.toLocaleString("en-US")} events · ${chunks.toLocaleString("en-US")} chunks`)).toBeVisible()
  await expect(source.getByText(/could not be read/)).toHaveCount(0)
  // Each stream is a row, with the time of day the core read it through, by this Mac's clock as the page reads it.
  await expect(source.getByRole("rowheader")).toHaveText(streams.map(({ stream }) => stream))
  const readAt = streams.map(({ lastOkAt }) => {
    if (lastOkAt === null) throw new Error("the load left a stream that was not read through")
    const [time, half] = new Date(lastOkAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).split(/\s/)
    return new RegExp(`, ${time}\\s${half}$`)
  })
  await expect(source.getByRole("cell")).toHaveText(readAt)
  await expect(settings.getByText(/^No source is connected yet/)).toHaveCount(0)
  await settings.screenshot({ path: test.info().outputPath("sources.png") })

  // No model was called: the core holds no key, and loading a source asks no model without one. No meeting was run either.
  await showSection(settings, "Usage")
  await expect(settings.getByText("No model was called in the last seven days.")).toBeVisible()
  await expect(settings.getByText("No speech-to-text stream was opened in the last seven days.")).toBeVisible()
  const { usage, speech } = await client.call("usage.summary", {})
  expect(usage).toEqual([])
  expect(speech).toEqual([])
  // So nothing counted toward the cap or beside it, and with no embedding model there is nothing for the cap to pause.
  await expect(
    settings.getByText("Kuroko may spend $5.00 in any 24 hours on work it does by itself. In the last 24 hours that work cost $0.0000.", {
      exact: true
    })
  ).toBeVisible()
  await expect(
    settings.getByText("Not counted toward that: answers and searches you asked for cost $0.0000, and speech-to-text $0.0000.", {
      exact: true
    })
  ).toBeVisible()
  await expect(
    settings.getByText(
      "What Kuroko did by itself in the last 24 hours is under the cap. The cap holds that work: embedding new and changed items and reading what people write and say for search, judging the other side's questions and preparing their suggestions while suggestions are on, and searching further for an answer. None of it runs on a model Kuroko has no price for.",
      { exact: true }
    )
  ).toBeVisible()
  expect(await client.call("usage.budget", {})).toEqual({
    capUsd: 5,
    unpromptedUsd: 0,
    unpricedCalls: 0,
    askedUsd: 0,
    speechUsd: 0,
    paused: null
  })
  await settings.screenshot({ path: test.info().outputPath("usage.png") })
  // The section asks the core again by itself, the cap with the rest, so a cap set while it is open is the one it shows.
  await client.call("settings.set", { changes: { "cost.dailyCapUsd": 10 } })
  await expect(
    settings.getByText("Kuroko may spend $10.00 in any 24 hours on work it does by itself. In the last 24 hours that work cost $0.0000.", {
      exact: true
    })
  ).toBeVisible({ timeout: ASKED_AGAIN_MS })
  client.close()

  // A core that goes is said to be away, over the source that was read of it. The section is itself again once a core
  // runs, with nothing asked of it: the source is in the database the next core opens.
  await showSection(settings, "Sources")
  await expect(source).toBeVisible()
  process.kill(await coreProcessId(app), "SIGKILL")
  await expect(
    settings.getByText("Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs.")
  ).toBeVisible()
  await expect(source.getByRole("rowheader")).toHaveText(streams.map(({ stream }) => stream))
  await settings.screenshot({ path: test.info().outputPath("sources-core-away.png") })
  await expect(settings.getByText(/^Kuroko's core is /)).toHaveCount(0, { timeout: CORE_READY_MS })
  await expect(source.getByRole("status")).toHaveText("Connected")
})

test("the form that adds a source asks for Notion's consent before anything is sent, also when Enter is pressed, and forgets it with the token", async ({
  home,
  launchApp,
  linear
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  // Nothing plays Notion's part, so a client of the test's own sends its requests to Linear's stand-in, which answers each with
  // a 404: a form that sent anyway fails the test on this Mac, and nothing reaches Notion.
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("settings.set", { changes: { "sources.endpoints": { notion: linear.url } } })
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Sources")

  // With Notion chosen, its notice stands above the token's field, and the box that agrees to it is described by it and not ticked.
  const adding = settings.getByRole("form", { name: "Add a source" })
  const chosen = adding.getByRole("combobox", { name: "Source", exact: true })
  await chosen.selectOption({ label: "Notion" })
  const notice = adding.getByText(NOTION_NOTICE)
  const tokenField = adding.getByLabel("Notion token", { exact: true })
  const agreement = adding.getByRole("checkbox", { name: NOTION_AGREEMENT, exact: true })
  const add = adding.getByRole("button", { name: "Add", exact: true })
  await expect(notice).toBeVisible()
  const places = await Promise.all([notice.boundingBox(), tokenField.boundingBox()])
  expect(places[0]?.y).toBeLessThan(places[1]?.y ?? 0)
  await expect(agreement).not.toBeChecked()
  await expect(agreement).toHaveAccessibleDescription(await notice.innerText())
  await settings.screenshot({ path: test.info().outputPath("sources-notion-notice.png") })

  // A token alone sends nothing, by the button or by Enter in its field: the token stays where it was typed, and nothing is said.
  await tokenField.fill(NOTION_TOKEN)
  await expect(add).toBeDisabled()
  // Chromium sends no form by Enter while its button is disabled, so the attribute is taken off in the page: Enter then reaches
  // the form's own handler, which is what must refuse. React sets the attribute again only once the tick changes it.
  await add.evaluate((button: { removeAttribute(name: string): void }) => button.removeAttribute("disabled"))
  await expect(add).toBeEnabled()
  await tokenField.press("Enter")
  await expect(tokenField).toHaveValue(NOTION_TOKEN)
  await expect(adding.getByRole("alert")).toHaveCount(0)
  await agreement.check()
  await expect(add).toBeEnabled()

  // A consent given for one source is none for another: choosing Linear and then Notion again drops the token and the tick.
  await chosen.selectOption({ label: "Linear" })
  await chosen.selectOption({ label: "Notion" })
  await expect(tokenField).toHaveValue("")
  await expect(agreement).not.toBeChecked()
  await expect(add).toBeDisabled()

  // Nothing was sent, so the core holds no account. Searched once the app has quit, so that what it writes as it quits is
  // searched too: no file of the data folder holds what was typed.
  expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
  client.close()
  await quitApp(app)
  expect(filesHolding(home, NOTION_TOKEN)).toEqual([])
})

test("the People section suggests two people whose full names are alike, joins them on Same person and parts them on Undo, and shows what the core then holds", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  // What the section has to show is asked of the core by a client of the test's own, which also loads the workspace.
  const client = await connectWhenServed(homePaths(home).socket)
  const suggested = settings.getByRole("region", { name: "Suggested", exact: true })
  const joined = settings.getByRole("region", { name: "Joined by you", exact: true })

  // With no source there is nobody to suggest, and nobody was joined.
  await showSection(settings, "People")
  await expect(suggested.getByText("No suggestions.", { exact: true })).toBeVisible()
  await expect(joined.getByText("You have joined nobody.", { exact: true })).toBeVisible()

  // A copy of the sample workspace with Inez Calder in it, which goes with the data folder. The core suggests her once, to
  // be joined to Ines Calder, beside the sample's two GitHub logins, each its owner's first initial and surname.
  const workspace = path.join(home, "workspace")
  fs.cpSync(SAMPLE_WORKSPACE, workspace, { recursive: true })
  fs.appendFileSync(path.join(workspace, "people.jsonl"), `${JSON.stringify(INEZ)}\n`)
  await client.call("dev.seed", { path: workspace })
  const listed = await client.call("people.list", {})
  const others = listed.suggestions.filter(({ person }) => person.name !== "Inez Calder")
  expect(listed.suggestions.filter(({ person }) => person.name === "Inez Calder")).toMatchObject([
    { person: { identities: [{ source: "gdrive", name: "Inez Calder" }] }, into: { name: "Ines Calder" } }
  ])
  expect(others).toHaveLength(2)
  expect(listed.merges).toEqual([])

  // The section was open all along: it asks the core again by itself, and shows the two in one row once they are there.
  const row = suggested.getByRole("listitem").filter({ hasText: "Inez Calder" })
  await expect(row).toHaveCount(1, { timeout: ASKED_AGAIN_MS })
  await expect(row.getByText("Inez Calder (gdrive)", { exact: true })).toBeVisible()
  await expect(row.getByText(/^Ines Calder \((Slack, Linear|Linear, Slack)\)$/)).toBeVisible()
  await expect(suggested.getByRole("listitem")).toHaveCount(listed.suggestions.length)
  await settings.screenshot({ path: test.info().outputPath("people.png") })

  // Same person joins Inez to Ines, and the row is then under Joined by you, as the core holds it.
  await row.getByRole("button", { name: "Same person" }).click()
  await expect(joined.getByText("Inez Calder on gdrive is Ines Calder", { exact: true })).toBeVisible()
  await expect(joined.getByRole("listitem")).toHaveCount(1)
  await expect(row).toHaveCount(0)
  await expect(suggested.getByRole("listitem")).toHaveCount(others.length)
  const merged = await client.call("people.list", {})
  expect(merged.merges).toMatchObject([{ identity: { source: "gdrive", name: "Inez Calder" }, into: { name: "Ines Calder" } }])
  expect(merged.merges[0].into.identities.map(({ source }) => source).toSorted()).toEqual(["gdrive", "linear", "slack"])
  expect(merged.suggestions).toEqual(others)
  await settings.screenshot({ path: test.info().outputPath("people-joined.png") })

  // Undo parts them again: the row is back under Suggested, and the core holds what it held before the join.
  await joined.getByRole("button", { name: "Undo" }).click()
  await expect(joined.getByText("You have joined nobody.", { exact: true })).toBeVisible()
  await expect(row).toHaveCount(1)
  await expect(settings.getByRole("alert")).toHaveCount(0)
  expect(await client.call("people.list", {})).toEqual(listed)
  client.close()

  // The suggestions are made from names, and no log has one of them.
  expect(loggedOf(home, ["Inez Calder", "Ines Calder"])).toEqual([])
})

test("the Usage section lists what the model calls used under each column, by role, for today and for the last seven days", async ({
  home,
  launchApp,
  models
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  // The calls are made for a client of the test's own, on the scripted provider and none other: a vector for every
  // chunk of the sample workspace, one question answered from it, and the one line of that answer checked.
  const client = await answeringCore(home, models)
  const { answerId } = await client.call("answer.ask", { question: USAGE_QUESTION })
  await expect.poll(async () => (await client.call("answer.get", { answerId })).state, { timeout: CORE_READY_MS }).toBe("cited")

  // A core counts by the day and the role. Every call it counted is today's, so both periods have to show them all.
  const { usage } = await client.call("usage.summary", {})
  const rows = USAGE_ROLES.flatMap(({ role, label }) => {
    const days: Used[] = usage.filter((day) => day.role === role)
    return days.length === 0 ? [] : [{ label, cells: cellsOf(days.reduce(added)) }]
  })
  expect(rows.map(({ label }) => label)).toEqual(["Fast answers", "Classifying", "Embedding"])
  // The answer showed one line, which was checked once: a check sent twice would count two calls here and in the section alike.
  expect(usage.filter(({ role }) => role === "classify").map(({ calls }) => calls)).toEqual([1])
  // What the answer's model used differs from column to column, so a number under another column's name is found.
  expect(new Set(rows[0].cells).size).toBe(rows[0].cells.length)

  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Usage")
  await expect(settings.getByRole("columnheader")).toHaveText(["Role", "Calls", "Tokens in", "Cached", "Tokens out", "Cost"])
  for (const period of ["Today", "Last seven days"]) {
    // A period is its name over a row for each role that was called, and a row is the role's name before its numbers.
    const shown = settings.getByRole("rowgroup").filter({ has: settings.getByRole("rowheader", { name: period, exact: true }) })
    await expect(shown.getByRole("rowheader")).toHaveText([period, ...rows.map(({ label }) => label)])
    for (const { label, cells } of rows) {
      const row = shown.getByRole("row").filter({ has: settings.getByRole("rowheader", { name: label, exact: true }) })
      await expect(row.getByRole("cell")).toHaveText(cells)
    }
  }
  await expect(settings.getByText("No model was called in the last seven days.")).toHaveCount(0)
  await settings.screenshot({ path: test.info().outputPath("usage-by-role.png") })
  client.close()
})

test("the Usage section lists what a meeting's speech-to-text stream came to under each column, by provider, for today and for the last seven days", async ({
  home,
  launchApp,
  stt
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  // The meeting is run by a client of the test's own, which sends the other side's audio itself. The shell follows only
  // a meeting it started, so no capture runs, and a core that holds no model key calls no model.
  const client = await hearingCore(home, stt)
  await client.call("session.start", { source: "audio", keep: false })
  const samples = new Int16Array((FRAME_MS * AUDIO_SAMPLE_RATE_HZ) / 1_000)
  const frame = (index: number): AudioFrame => ({ channel: AUDIO_CHANNEL_SYSTEM, firstSample: index * samples.length, samples })
  // The first frame goes alone: a stream keeps only five seconds of the audio that waits for its connection, and the
  // provider has that frame's bytes only once the stream is sending.
  client.sendAudio(frame(0))
  await expect.poll(() => stt.heard().audioBytes, { timeout: CORE_READY_MS }).toBe(3_200)
  for (let index = 1; index < HEARD_FRAMES; index += 1) client.sendAudio(frame(index))
  // The scripted provider answers the end of a stream at once, so the finish waits for no last words.
  await client.call("session.finish", {})
  // What the row says the stream was sent is what the provider was sent: 900 frames of 3,200 bytes.
  expect(stt.heard()).toEqual({ streams: 1, audioBytes: 2_880_000 })

  const { usage, speech } = await client.call("usage.summary", {})
  expect(usage).toEqual([])
  expect(speech).toMatchObject([{ provider: "deepgram", streams: 1, audioMs: 90_000 }])
  // How long the stream was open and what it cost are the core's to say: the test runs on the real clock, and a stream
  // opened after the last day the core's price for it is known to hold has no cost.
  const cells = speechCellsOf(speech[0])
  // The four differ, so a number under another column's name is found.
  expect(new Set(cells).size).toBe(cells.length)

  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Usage")
  // No model was called, so the section has the one table, and every column header in it is of the streams.
  await expect(settings.getByText("No model was called in the last seven days.")).toBeVisible()
  await expect(settings.getByRole("columnheader")).toHaveText(["Speech-to-text", "Streams", "Audio sent", "Time open", "Cost"])
  for (const period of ["Today", "Last seven days"]) {
    // A period is its name over a row for each provider a stream was opened at, and a row is the provider's name before its numbers.
    const shown = settings.getByRole("rowgroup").filter({ has: settings.getByRole("rowheader", { name: period, exact: true }) })
    await expect(shown.getByRole("rowheader")).toHaveText([period, "Deepgram"])
    const row = shown.getByRole("row").filter({ has: settings.getByRole("rowheader", { name: "Deepgram", exact: true }) })
    await expect(row.getByRole("cell")).toHaveText(cells)
  }
  await expect(settings.getByText("No speech-to-text stream was opened in the last seven days.")).toHaveCount(0)
  await settings.screenshot({ path: test.info().outputPath("usage-speech.png") })
  client.close()
})

test("the Key terms section starts switched off, and what is switched and saved in it is what the core then holds and what a meeting's stream is sent", async ({
  home,
  launchApp,
  stt
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Settings" })).toBeVisible()
  // Each meeting is run by a client of the test's own, which sends one frame of the other side's audio itself: the shell
  // follows only a meeting it started, so no capture runs. The core holds no source, so the only terms are the user's own.
  const client = await hearingCore(home, stt)
  const samples = new Int16Array((FRAME_MS * AUDIO_SAMPLE_RATE_HZ) / 1_000)
  const frame: AudioFrame = { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 0, samples }
  const meeting = async (): Promise<void> => {
    const before = stt.heard().audioBytes
    await client.call("session.start", { source: "audio", keep: false })
    client.sendAudio(frame)
    // A client says what a stream is to listen for before it sends the stream any audio, so the provider has it by now.
    await expect.poll(() => stt.heard().audioBytes, { timeout: CORE_READY_MS }).toBe(before + 3_200)
    await client.call("session.finish", {})
  }
  const asked = (): string[][][] => stt.streams().map((stream) => stream.keyterms)

  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Key terms")
  const toggle = settings.getByRole("switch", { name: "Send key terms" })
  // As the app ships: off, and a meeting's stream is asked to listen for nothing.
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  await expect(settings.getByText("Off: no name is sent.")).toBeVisible()
  await meeting()
  expect(asked()).toEqual([[]])

  // What is typed is saved as a term to a line, each with no space around it and one between its words.
  await settings.getByRole("textbox", { name: "Your own terms" }).fill("Tallybrook\n  Quoll   Ledger \n\nOkapi census")
  await settings.getByRole("button", { name: "Save" }).click()
  await expect(settings.getByText("Saved", { exact: true })).toBeVisible()
  // Not to be switched on while a list cannot be saved: what is typed into Never send would not go with the switch.
  const neverSend = settings.getByRole("textbox", { name: "Never send" })
  const tooShort = "“Q” is too short to save: a term has at least 2 characters. Lengthen it or take it out."
  await neverSend.fill("Q")
  await expect(settings.getByRole("alert")).toHaveText(tooShort)
  await expect(toggle).toBeDisabled()
  // Switched on over a term that was typed into Never send and not saved: the term goes to the core with the switch, in
  // the one call, so no stream can be opened meanwhile on the blocked terms the core held before.
  await neverSend.fill("okapi")
  await expect(settings.getByText("Not saved yet")).toBeVisible()
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "true")
  await expect(settings.getByText("Saved", { exact: true })).toBeVisible()
  expect((await client.call("settings.get", {})).settings).toMatchObject({
    "stt.keyterms": true,
    "stt.ownTerms": ["Tallybrook", "Quoll Ledger", "Okapi census"],
    "stt.blockedTerms": ["okapi"]
  })
  await meeting()
  // One list, at the stream's opening: the user's own terms without the one that holds a blocked word.
  expect(asked()).toEqual([[], [["Tallybrook", "Quoll Ledger"]]])

  // A list that cannot be saved never keeps the terms from being switched off.
  await neverSend.fill("Q")
  await expect(settings.getByRole("alert")).toHaveText(tooShort)
  await expect(toggle).toBeEnabled()
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  await meeting()
  expect(asked()).toEqual([[], [["Tallybrook", "Quoll Ledger"]], []])
  await settings.screenshot({ path: test.info().outputPath("key-terms.png") })
  client.close()
})

test("notes that were typed are saved when the settings window is closed, and when Kuroko quits, with the caret still in the field", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const gear = toolbar.getByRole("button", { name: "Settings" })
  const [settings] = await Promise.all([app.waitForEvent("window"), gear.click()])
  // What became of the notes is asked of the core by a client of the test's own.
  const client = await connectWhenServed(homePaths(home).socket)
  const notesHeld = async (): Promise<string> => (await client.call("settings.get", {})).settings["answer.notes"]

  // The field is never left, and Save never pressed: closing the window is all that happens to what was typed.
  await showSection(settings, "Notes")
  await expect(settings.getByLabel("Background notes")).toHaveValue("")
  await settings.getByLabel("Background notes").fill(NOTES)
  await expect(settings.getByRole("status")).toHaveText("Not saved yet")
  expect(await notesHeld()).toBe("")
  await closeSettings(app, settings)
  await expect.poll(notesHeld).toBe(NOTES)
  client.close()

  // The window that is opened next shows them, and what is typed over them goes to the core as Kuroko quits.
  const [reopened] = await Promise.all([app.waitForEvent("window"), gear.click()])
  await showSection(reopened, "Notes")
  await expect(reopened.getByLabel("Background notes")).toHaveValue(NOTES)
  await reopened.getByLabel("Background notes").fill(LATER_NOTES)
  await expect(reopened.getByRole("status")).toHaveText("Not saved yet")
  await quitApp(app)

  // The core of the next run opens the database the first one closed.
  await launchApp()
  const next = await connectWhenServed(homePaths(home).socket)
  expect((await next.call("settings.get", {})).settings["answer.notes"]).toBe(LATER_NOTES)
  next.close()
  expect(loggedOf(home, [NOTES, LATER_NOTES])).toEqual([])
})

test("notes typed while no core runs stay as typed when their section is left, and Save sends them once a core runs", async ({
  home,
  launchApp
}) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  await showSection(settings, "Notes")
  const notes = settings.getByLabel("Background notes")
  await expect(notes).toHaveValue("")

  await coreKilledTwice(app, home)
  await expect(settings.getByText(CORE_STARTED_AGAIN)).toBeVisible()
  await notes.fill(NOTES)
  // Leaving the section leaves the field, and the save that makes is answered at once: no core runs.
  await showSection(settings, "Models")
  await showSection(settings, "Notes")

  // The section has the notes of the core to show once one runs, and over them what was typed, with why it is not saved.
  await expect(settings.getByText(CORE_STARTED_AGAIN)).toHaveCount(0, { timeout: CORE_READY_MS })
  await expect(notes).toHaveValue(NOTES)
  await expect(settings.getByRole("status")).toHaveText("Not saved yet")
  await expect(settings.getByRole("alert")).toHaveText("Kuroko's core is not running right now. Try again in a moment.")
  // The caret is not in the field, so the press does not leave it and only the button can send the notes: a press that
  // left the field would save them by that, whatever the button did.
  await expect(notes).not.toBeFocused()
  await settings.getByRole("button", { name: "Save" }).click()
  await expect(settings.getByRole("status")).toHaveText("Saved")
  await expect(settings.getByRole("alert")).toHaveCount(0)
  const client = await connectWhenServed(homePaths(home).socket)
  expect((await client.call("settings.get", {})).settings["answer.notes"]).toBe(NOTES)
  client.close()
})

test("a key typed into the Keys section while no core runs is still in its field once a core runs", async ({ home, launchApp }) => {
  const app = await launchApp()
  const toolbar = await app.firstWindow()
  const [settings] = await Promise.all([app.waitForEvent("window"), toolbar.getByRole("button", { name: "Settings" }).click()])
  // Keys is shown only once no core runs, so nothing has told this window yet which keys are held.
  await showSection(settings, "Diagnostics")
  await expect(settings.getByRole("status")).toHaveText("Running")

  await coreKilledTwice(app, home)
  await showSection(settings, "Keys")
  await expect(settings.getByText("A key you save now is sealed all the same, and reaches the core when it starts.")).toBeVisible()
  const deepgram = settings.getByRole("form", { name: "Deepgram" })
  await deepgram.getByLabel("Deepgram key").fill(MADE_UP_KEY)

  // The core that is started next says which keys it holds. The row then says so, and has what was typed into it.
  await expect(deepgram.getByRole("status")).toHaveText("Not set", { timeout: CORE_READY_MS })
  await expect(deepgram.getByLabel("Deepgram key")).toHaveValue(MADE_UP_KEY)
  await expect(deepgram.getByRole("button", { name: "Save" })).toBeEnabled()
})
