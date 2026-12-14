import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { DoctorCheck } from "@kuroko/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"

type Handler = (event: unknown, ...args: unknown[]) => unknown

// Electron's ipcMain, reduced to keeping the handlers it is given, and its dialog, which answers what the test chose in it.
const fake = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  listeners: new Map<string, Handler>(),
  /** The paths the next dialog answers with: none is a dialog that was cancelled. */
  chosen: [] as string[],
  /** Each dialog that was opened, with what it was opened with. */
  dialogs: [] as unknown[][]
}))
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => fake.handlers.set(channel, handler),
    on: (channel: string, listener: Handler) => fake.listeners.set(channel, listener)
  },
  dialog: {
    showOpenDialog: async (...opened: unknown[]) => {
      fake.dialogs.push(opened)
      return { canceled: fake.chosen.length === 0, filePaths: fake.chosen }
    }
  }
}))

import { registerIpc } from "../src/main/bridge"
import { sourceRequests } from "../src/main/bridge/sources"
import { vaultRequests } from "../src/main/bridge/vault"
import { SettingsStore } from "../src/main/services/settings"
import { folderLabel } from "../src/main/sources/folder"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault } from "../src/main/vault/vault"
import type { CaptureState } from "../src/shared/capture"
import {
  EVENT_CHANNELS,
  INVOKE_CHANNELS,
  SEND_CHANNELS,
  type DiagnosticsExportReply,
  type GoogleConnectReply,
  type MeetingReply,
  type MeetingStartOptions,
  type ScreenAskReply,
  type SourceConnectReply,
  type SourceCredentialReply,
  type SourceRemoveReply,
  type SourceSecrets
} from "../src/shared/ipc"
import type { MeetingNotice } from "../src/shared/meeting"
import type { SetupFacts, SetupLink, SoundCheckReply } from "../src/shared/setup"
import { DEFAULT_SHORTCUTS, type LoginItemState, type MicrophoneAccess, type MicrophonesReply } from "../src/shared/types"

const NO_FRAMES = { frames: 0, lastSample: null, gaps: 0 }
const MADE_UP_KEY = "sk-made-up-key-a-window-sends"
const SOURCE_SECRET = "source.01JABCDEFGHJKMNPQRSTVWXYZ0.token"
const ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ0"
const MADE_UP_TOKEN = "made-up-token-a-window-sends"

/** Stands in for Electron's safeStorage: what it seals holds no stretch of the key. `available` is the test's to turn off. */
function standInKeychain() {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  const keychain = {
    available: true,
    isAsyncEncryptionAvailable: () => Promise.resolve(keychain.available),
    encryptStringAsync: (value: string) => Promise.resolve(flipped(Buffer.from(value))),
    decryptStringAsync: (sealed: Buffer) => Promise.resolve({ result: flipped(sealed).toString(), shouldReEncrypt: false })
  }
  return keychain
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  fake.handlers.clear()
  fake.listeners.clear()
  fake.chosen = []
  fake.dialogs.length = 0
  vi.restoreAllMocks()
})

/**
 * The bridge's handlers over real settings, with `invoke` calling one as the panel's own top-level frame does, and `invokeFrom`
 * as the top-level frame of the window it names does: the panel's, the settings window's, or the setup guide's.
 */
function bridge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-bridge-"))
  dirs.push(dir)
  const settings = new SettingsStore(path.join(dir, "settings.json"))
  const frame = {}
  const panel = { mainFrame: frame }
  const settingsWindow = { mainFrame: {} }
  const setupWindow = { mainFrame: {} }
  /** The window whose page is the panel, as the window manager hands it over by its kind. */
  const panelWindow = { title: "Made-up panel window" }
  const windows = Object.assign(new EventEmitter(), {
    kindOf: (contents: unknown) =>
      contents === panel ? "chat" : contents === settingsWindow ? "settings" : contents === setupWindow ? "setup" : null,
    get: (kind: string) => (kind === "chat" ? panelWindow : null),
    broadcast: vi.fn(),
    showSettings: vi.fn(),
    showSetup: vi.fn()
  })
  /** The meeting controller, as much as the bridge uses: its controls, which answer as the test says, and its one listener. */
  const meeting = {
    reply: { ok: true } as MeetingReply,
    start: vi.fn(async (_options: MeetingStartOptions) => meeting.reply),
    pause: vi.fn(async () => meeting.reply),
    resume: vi.fn(async () => meeting.reply),
    finish: vi.fn(async () => meeting.reply),
    discard: vi.fn(async () => meeting.reply),
    say: (_notice: MeetingNotice): void => {},
    onNotice: (listener: (notice: MeetingNotice) => void) => {
      meeting.say = listener
    }
  }
  /** What the shell does for answers, each as the test says: the ids of this run's, a screen question and a source to open. */
  const answers = { ids: vi.fn(() => ["a1", "a2"]) }
  const askAboutScreen = vi.fn(async (_question: string): Promise<ScreenAskReply> => ({ ok: true, answerId: "a3" }))
  const screenReplies = { take: vi.fn((): ScreenAskReply[] => [{ ok: true, answerId: "a4" }]) }
  const openSource = vi.fn(async (_citation: { answerId: string; n: number }) => true)
  const logs = { reveal: vi.fn() }
  const core = { status: { state: "stopped", reason: null } }
  const relay = { call: vi.fn(async () => ({ ok: false, error: { code: "unavailable" } })) }
  /** The capture manager, as much as the bridge uses: where it stands, which the test sets, and its one listener. */
  const capture = {
    standing: { stage: "idle", microphone: NO_FRAMES, system: NO_FRAMES, restarts: 0 } as CaptureState,
    state: () => capture.standing,
    say: (): void => {},
    onStatus: (listener: () => void) => {
      capture.say = listener
    }
  }
  const keychain = standInKeychain()
  const vaultFile = path.join(dir, "vault.json")
  const vault = new Vault(vaultFile, { box: keychainBox(keychain), logger: { warn: () => {} } })
  /** The shell's accounts of sources, as much as the bridge uses: what a window asks of them, each answered as the test says. */
  const sources = {
    connected: { ok: true, accountId: ACCOUNT } as SourceConnectReply,
    connect: vi.fn(async (_request: { source: string; label?: string; secrets: SourceSecrets; options?: unknown }) => sources.connected),
    replaced: { ok: true, saved: true, inUse: true } as SourceCredentialReply,
    replaceCredential: vi.fn(async (_request: { accountId: string; secrets: SourceSecrets }) => sources.replaced),
    removed: { ok: true } as SourceRemoveReply,
    remove: vi.fn(async (_request: { accountId: string }) => sources.removed)
  }
  /** The app's login item, as much as the bridge uses: each ask of macOS kept, and what macOS says, which the test sets. */
  const loginItem = {
    status: "not-registered" as LoginItemState,
    set: vi.fn((_openAtLogin: boolean): void => {}),
    state: () => loginItem.status
  }
  /**
   * The shell's lister of the microphones and its ask of macOS for one, as much as the bridge uses: each listing and each ask
   * counted, and answered as the test says.
   */
  const microphones = {
    reply: { ok: false, access: "unknown" } as MicrophonesReply,
    list: vi.fn(async () => microphones.reply),
    access: "not-determined" as MicrophoneAccess,
    allow: vi.fn(async () => microphones.access)
  }
  /** The shell's global shortcuts, as much as the bridge uses: each hold asked for or ended, kept. */
  const shortcuts = { recording: vi.fn((_on: boolean): void => {}) }
  /** The sign-in with Google, as much as the bridge uses: it answers as the test says, and opens nothing. */
  const signInToGoogle = {
    signedIn: { ok: true, accountId: ACCOUNT } as GoogleConnectReply,
    connect: vi.fn(async (_request: { clientId: string; clientSecret: string }) => signInToGoogle.signedIn)
  }
  /** The shell's own checks, as much as the bridge uses: each run counted, and answered with what the test says they found. */
  const doctor = {
    checks: [
      { id: "disk", status: "ok", code: "disk_ok", fields: { freeBytes: 120_000_000_000, neededBytes: 5_000_000_000 } }
    ] as DoctorCheck[],
    shellChecks: vi.fn(async () => doctor.checks)
  }
  /** The shell's diagnostics export, as much as the bridge uses: each export counted, and answered as the test says. */
  const diagnostics = {
    reply: { ok: true, name: "kuroko-diagnostics-2026-12-08T14-03-22Z.zip" } as DiagnosticsExportReply,
    export: vi.fn(async () => diagnostics.reply)
  }
  /**
   * What the setup guide asks of the shell, as much as the bridge uses: each ask counted, and answered as the test says. No
   * page is opened, no microphone, and macOS is asked nothing.
   */
  const setup = {
    known: { finished: false, microphone: "not-determined", screen: "not-determined", systemAudio: "never" } as SetupFacts,
    facts: vi.fn(() => setup.known),
    finish: vi.fn((): void => {}),
    opened: true,
    open: vi.fn(async (_link: SetupLink) => setup.opened),
    soundCheck: {
      reply: { ok: true } as SoundCheckReply,
      start: vi.fn(() => setup.soundCheck.reply),
      stop: vi.fn((): void => {})
    },
    screen: "denied" as MicrophoneAccess,
    allowScreen: vi.fn(async () => setup.screen)
  }
  const deps = {
    settings,
    windows,
    meeting,
    logs,
    core,
    relay,
    answers,
    askAboutScreen,
    screenReplies,
    openSource,
    capture,
    vault,
    sources,
    loginItem,
    microphones,
    shortcuts,
    signInToGoogle,
    doctor,
    diagnostics,
    setup
  }
  registerIpc(deps as never)
  const senders = { chat: panel, settings: settingsWindow, setup: setupWindow }
  const invokeFrom = async (kind: keyof typeof senders, channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = fake.handlers.get(channel)
    if (!handler) throw new Error(`The bridge has no handler for ${channel}`)
    const sender = senders[kind]
    return handler({ sender, senderFrame: sender.mainFrame }, ...args)
  }
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => invokeFrom("chat", channel, ...args)
  return { ...deps, vaultFile, keychain, invoke, invokeFrom, frame, panelWindow }
}

describe("what the bridge answers", () => {
  it("is every channel the contract lists, and no other", () => {
    bridge()
    expect([...fake.handlers.keys()].sort()).toEqual([...INVOKE_CHANNELS].sort())
    expect([...fake.listeners.keys()].sort()).toEqual([...SEND_CHANNELS].sort())
  })

  // A window starts a meeting, never a capture: of the capture it is only told.
  it("is nothing that starts or stops the audio capture", () => {
    const ofTheCapture = (channel: string): boolean => channel.startsWith("capture:")
    expect([...INVOKE_CHANNELS, ...SEND_CHANNELS].filter(ofTheCapture)).toEqual(["capture:state"])
    expect(EVENT_CHANNELS.filter(ofTheCapture)).toEqual(["capture:state"])
  })
})

describe("what a window is told", () => {
  // The shell's settings hold no key: the keys are the vault's, and a window asks the core which of them exist.
  it("of the settings: each one, and the shortcuts that could not be bound", async () => {
    const { settings, invoke } = bridge()
    settings.update({ audioSource: "system" })
    const view = await invoke("settings:get")
    expect(view).toEqual({ ...settings.get(), shortcutConflicts: [] })
    expect(Object.keys(view as object).sort()).toEqual([
      "audioDeviceId",
      "audioSource",
      "autoLaunch",
      "setupFinished",
      "shortcutConflicts",
      "shortcuts",
      "stealth"
    ])
  })

  it("of the audio capture: where it stands and what each channel has passed on, when it asks", async () => {
    const { capture, invoke } = bridge()
    expect(await invoke("capture:state")).toEqual({ stage: "idle", microphone: NO_FRAMES, system: NO_FRAMES, restarts: 0 })
    capture.standing = { stage: "running", microphone: { frames: 50, lastSample: 15_999, gaps: 0 }, system: NO_FRAMES, restarts: 1 }
    expect(await invoke("capture:state")).toEqual(capture.standing)
  })

  // Each frame is counted and none is announced: fifty a second would be told to every window.
  it("of the audio capture again each time it says something of itself, in every window", () => {
    const { windows, capture } = bridge()
    expect(windows.broadcast).not.toHaveBeenCalled()

    capture.standing = { stage: "starting", microphone: NO_FRAMES, system: NO_FRAMES, restarts: 0 }
    capture.say()

    expect(windows.broadcast).toHaveBeenCalledExactlyOnceWith("capture:state", capture.standing)
  })

  // A capture's source that fails, or a core that goes away in a meeting, is nothing the core can tell a window of.
  it("of a meeting what the shell itself has to say, in every window", () => {
    const { windows, meeting } = bridge()

    meeting.say({ code: "source_failed", source: "microphone", failure: "denied", reopening: false })
    meeting.say({ code: "meeting_ended", kept: true, reason: "core_stopped" })

    expect(windows.broadcast.mock.calls).toEqual([
      ["meeting:notice", { code: "source_failed", source: "microphone", failure: "denied", reopening: false }],
      ["meeting:notice", { code: "meeting_ended", kept: true, reason: "core_stopped" }]
    ])
  })

  // The shell keeps the ids for the run and no answer: a window that is made again reads each one from the core.
  it("of the answers of this run: their ids, and nothing a window sends says which", async () => {
    const { answers, invoke } = bridge()
    expect(await invoke("answers:ids", "another-run")).toEqual(["a1", "a2"])
    expect(answers.ids).toHaveBeenCalledExactlyOnceWith()
  })

  // A shortcut's question is no window's: what came of it waits in the shell, and is taken from there.
  it("of the questions about the screen that the shell asked by itself: what came of each, taken as it is handed over", async () => {
    const { screenReplies, invoke } = bridge()
    expect(await invoke("answers:screen-replies", "all of them")).toEqual([{ ok: true, answerId: "a4" }])
    expect(screenReplies.take).toHaveBeenCalledExactlyOnceWith()
  })
})

describe("what a window asks the shell to do for an answer", () => {
  it("is to ask about the screen: the question goes on as it was sent, and the window is answered with the answer's id", async () => {
    const { askAboutScreen, invoke } = bridge()

    expect(await invoke("answers:ask-screen", "What does this error mean?")).toEqual({ ok: true, answerId: "a3" })

    expect(askAboutScreen).toHaveBeenCalledExactlyOnceWith("What does this error mean?")
  })

  it("is answered in the shell's own words when the screen could not be captured", async () => {
    const { askAboutScreen, invoke } = bridge()
    askAboutScreen.mockResolvedValueOnce({ ok: false, message: "Kuroko could not capture your screen." })

    expect(await invoke("answers:ask-screen", "What is on my screen?")).toEqual({
      ok: false,
      message: "Kuroko could not capture your screen."
    })
  })

  // A picture of the screen is taken only for a question that can be asked.
  it.each([[undefined], [null], [""], [42], ["x".repeat(2_001)], [{ question: "What?" }]])(
    "takes no picture of the screen for %j, which is no question the core would take",
    async (input) => {
      const { askAboutScreen, invoke } = bridge()

      expect(await invoke("answers:ask-screen", input)).toEqual({ ok: false, error: { code: "invalid_params" } })

      expect(askAboutScreen).not.toHaveBeenCalled()
    }
  )

  it("is to open a source, by the answer's id and the source's number, and is answered whether it was opened", async () => {
    const { openSource, invoke } = bridge()

    expect(await invoke("answers:open-source", { answerId: "a1", n: 2 })).toBe(true)
    openSource.mockResolvedValueOnce(false)
    expect(await invoke("answers:open-source", { answerId: "a1", n: 9 })).toBe(false)

    expect(openSource.mock.calls).toEqual([[{ answerId: "a1", n: 2 }], [{ answerId: "a1", n: 9 }]])
  })

  // The address is the shell's to find, among those the core sent: one a window sends is not even looked at.
  it("never takes an address from a window: one sent with the request is dropped, and one sent alone opens nothing", async () => {
    const { openSource, invoke } = bridge()

    expect(await invoke("answers:open-source", { answerId: "a1", n: 2, url: "https://planted.invalid/" })).toBe(true)
    expect(openSource).toHaveBeenCalledExactlyOnceWith({ answerId: "a1", n: 2 })
    for (const input of [
      "https://planted.invalid/",
      { url: "https://planted.invalid/" },
      { answerId: "a1" },
      { answerId: "a1", n: 0 },
      undefined
    ]) {
      expect(await invoke("answers:open-source", input)).toBe(false)
    }
    expect(openSource).toHaveBeenCalledOnce()
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { answers, askAboutScreen, openSource } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("answers:ids")?.(stranger)).rejects.toThrow("Untrusted IPC sender")
    await expect(fake.handlers.get("answers:ask-screen")?.(stranger, "What is on my screen?")).rejects.toThrow("Untrusted IPC sender")
    await expect(fake.handlers.get("answers:open-source")?.(stranger, { answerId: "a1", n: 1 })).rejects.toThrow("Untrusted IPC sender")

    expect(answers.ids).not.toHaveBeenCalled()
    expect(askAboutScreen).not.toHaveBeenCalled()
    expect(openSource).not.toHaveBeenCalled()
  })
})

describe("a meeting's controls", () => {
  it("each reach the controller, and answer a window with what the controller answers", async () => {
    const { meeting, invoke } = bridge()

    expect(await invoke("meeting:start", { keep: false })).toEqual({ ok: true })
    expect(meeting.start).toHaveBeenCalledExactlyOnceWith({ keep: false })
    for (const control of ["pause", "resume", "finish", "discard"] as const) {
      expect(await invoke(`meeting:${control}`, "nothing a window sends counts")).toEqual({ ok: true })
      expect(meeting[control]).toHaveBeenCalledExactlyOnceWith()
    }
  })

  // The core's own words for the refusal are a developer's: a window gets the code, and the key of words to show.
  it("answer with the core's code and message key when the core refuses, and do not reject", async () => {
    const { meeting, invoke } = bridge()
    meeting.reply = { ok: false, error: { code: "not_configured", messageKey: "stt.noKey" } }

    expect(await invoke("meeting:start", { keep: true })).toEqual({ ok: false, error: { code: "not_configured", messageKey: "stt.noKey" } })
    expect(await invoke("meeting:finish")).toEqual({ ok: false, error: { code: "not_configured", messageKey: "stt.noKey" } })
  })

  it("start nothing for what is not a choice between keeping the meeting and not", async () => {
    const { meeting, invoke } = bridge()

    for (const input of [undefined, null, "keep", {}, { keep: "yes" }, { keep: 1 }, [true]]) {
      expect(await invoke("meeting:start", input)).toEqual({ ok: false, error: { code: "invalid_params" } })
    }
    expect(meeting.start).not.toHaveBeenCalled()
    // And nothing else a window sends with the choice reaches the controller.
    await invoke("meeting:start", { keep: true, continues: "another-meeting", source: "transcript" })
    expect(meeting.start).toHaveBeenCalledExactlyOnceWith({ keep: true })
  })

  // The core matches the meeting to the event a cue was clicked for, so a window may name it, and only as the core takes one.
  it("start one with the calendar event a window names, whole, and nothing for an event the core would not take", async () => {
    const { meeting, invoke } = bridge()
    const event = { accountId: "acct-google", eventId: "evt-made-up-1" }

    for (const refused of [
      "evt",
      { accountId: "acct-google" },
      { ...event, title: "Planted title" },
      { accountId: "acct-google", eventId: "e".repeat(1_025) }
    ]) {
      expect(await invoke("meeting:start", { keep: true, event: refused })).toEqual({ ok: false, error: { code: "invalid_params" } })
    }
    expect(meeting.start).not.toHaveBeenCalled()

    expect(await invoke("meeting:start", { keep: true, event, continues: "another-meeting" })).toEqual({ ok: true })
    expect(meeting.start).toHaveBeenLastCalledWith({ keep: true, event })
    const longest = { accountId: "acct-google", eventId: "e".repeat(1_024) }
    expect(await invoke("meeting:start", { keep: false, event: longest })).toEqual({ ok: true })
    expect(meeting.start).toHaveBeenLastCalledWith({ keep: false, event: longest })
    expect(meeting.start).toHaveBeenCalledTimes(2)
  })

  it("are refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { meeting, frame } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }
    // The capture window is none of the windows the bridge answers, so its page starts no meeting either.
    const capturePage = { sender: { mainFrame: frame }, senderFrame: frame }

    for (const control of ["start", "pause", "resume", "finish", "discard"] as const) {
      await expect(fake.handlers.get(`meeting:${control}`)?.(stranger, { keep: true })).rejects.toThrow("Untrusted IPC sender")
      await expect(fake.handlers.get(`meeting:${control}`)?.(capturePage, { keep: true })).rejects.toThrow("Untrusted IPC sender")
      expect(meeting[control]).not.toHaveBeenCalled()
    }
  })
})

describe("what a window asks the shell to show", () => {
  it("is the settings window as it is, for the toolbar's gear", async () => {
    const { windows, invoke } = bridge()
    expect(await invoke("windows:show-settings")).toBeUndefined()
    expect(windows.showSettings).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("is the settings window on Keys, for a button that leads to where a key is added", async () => {
    const { windows, invoke } = bridge()
    expect(await invoke("windows:show-settings", "keys")).toBeUndefined()
    expect(windows.showSettings).toHaveBeenCalledExactlyOnceWith("keys")
  })

  // A window names a section and nothing else: what is not one opens the settings as they are.
  it("is the settings window as it is when a window names a section there is no asking for", async () => {
    const { windows, invoke } = bridge()
    await invoke("windows:show-settings", "diagnostics")
    await invoke("windows:show-settings", { section: "keys" })
    expect(windows.showSettings.mock.calls).toEqual([[null], [null]])
  })

  it("is the setup guide, for the link in Settings", async () => {
    const { windows, invokeFrom } = bridge()
    expect(await invokeFrom("settings", "windows:show-setup")).toBeUndefined()
    expect(windows.showSetup).toHaveBeenCalledExactlyOnceWith()
  })

  // The guide opens with the focus, over other apps: no window that shows what a model wrote can have it opened.
  it.each(["chat", "setup"] as const)("is no setup guide for the %s window, which is refused", async (kind) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { windows, invokeFrom } = bridge()

    await expect(invokeFrom(kind, "windows:show-setup")).rejects.toThrow("windows:show-setup answers the settings window alone")
    expect(windows.showSetup).not.toHaveBeenCalled()
  })

  // Which folder is the shell's to say: a window that named one could have any folder opened.
  it("is the log folder, and nothing a window sends says which folder that is", async () => {
    const { logs, invoke } = bridge()
    expect(await invoke("logs:reveal", "/Users/someone/Documents")).toBeUndefined()
    expect(logs.reveal).toHaveBeenCalledExactlyOnceWith()
  })
})

describe("the shell's own checks", () => {
  it("are run for the settings window, which is answered what they found, whatever it sends", async () => {
    const { doctor, invokeFrom } = bridge()
    doctor.checks = [
      { id: "disk", status: "unknown", code: "disk_unknown", fields: {} },
      { id: "microphone", status: "fail", code: "denied", fields: {} }
    ]

    expect(await invokeFrom("settings", "doctor:shell", { keys: true })).toEqual(doctor.checks)
    expect(doctor.shellChecks).toHaveBeenCalledExactlyOnceWith()
  })

  // Diagnostics alone lists them, at a press in the window only the user opens: no other window has a use for them.
  it("are run for no other window, which is refused before any is run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { doctor, invoke } = bridge()

    await expect(invoke("doctor:shell")).rejects.toThrow("doctor:shell answers the settings window alone")
    expect(doctor.shellChecks).not.toHaveBeenCalled()
  })
})

describe("a diagnostics export", () => {
  it("is written for the settings window, which is answered what the exporter answers, whatever it sends", async () => {
    const { diagnostics, invokeFrom } = bridge()
    diagnostics.reply = { ok: false, message: "Kuroko couldn't write the diagnostics zip (ENOSPC). Try again." }

    expect(await invokeFrom("settings", "diagnostics:export", "/Users/someone/Documents")).toEqual(diagnostics.reply)
    expect(diagnostics.export).toHaveBeenCalledExactlyOnceWith()
  })

  // It shows Finder over whatever is in front: that comes of a press in the window only the user opens, as macOS's prompts do.
  it("is written for no other window, which is refused before anything is written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { diagnostics, invoke } = bridge()

    await expect(invoke("diagnostics:export")).rejects.toThrow("diagnostics:export answers the settings window alone")
    expect(diagnostics.export).not.toHaveBeenCalled()
  })
})

describe("settings:update from a window", () => {
  it("changes the settings the window has a control for", async () => {
    const { settings, invoke } = bridge()
    const view = await invoke("settings:update", { audioSource: "system", audioDeviceId: "usb-microphone" })
    const changed = { audioSource: "system", audioDeviceId: "usb-microphone" }
    expect(settings.get()).toMatchObject(changed)
    expect(view).toMatchObject(changed)
  })

  // Each of these reached the shell before: it turned content protection off, added a login item, took a key
  // from every other app, and replaced the instructions the model is given.
  it("changes no other setting, whatever the window sends", async () => {
    const { settings, invoke } = bridge()
    const before = settings.get()
    await invoke("settings:update", {
      stealth: false,
      autoLaunch: true,
      shortcuts: { chat: "CommandOrControl+C" },
      prompts: [{ id: "default", title: "Planted", content: "Planted instructions." }],
      autoAnswer: "questions",
      ownKey: { baseUrl: "https://example.invalid/v1", model: "planted", key: "" }
    })
    expect(settings.get()).toEqual(before)
  })

  it("refuses a value the setting cannot hold, and keeps what was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings, invoke } = bridge()
    await expect(invoke("settings:update", { audioSource: 42 })).rejects.toThrow("Invalid audioSource")
    await expect(invoke("settings:update", { audioDeviceId: 7 })).rejects.toThrow("Invalid audioDeviceId")
    expect(settings.get()).toMatchObject({ audioSource: "both", audioDeviceId: "" })
  })

  // Only the user opens the settings window, and it shows no model's output: the switches of General are there alone.
  it("changes hiding from screen capture and starting at login when the settings window asks", async () => {
    const { settings, invokeFrom } = bridge()
    const view = await invokeFrom("settings", "settings:update", { stealth: false, autoLaunch: true })
    expect(settings.get()).toMatchObject({ stealth: false, autoLaunch: true })
    expect(view).toMatchObject({ stealth: false, autoLaunch: true })
  })

  it("refuses the settings window a value hiding from screen capture cannot hold, and keeps what was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings, invokeFrom } = bridge()
    await expect(invokeFrom("settings", "settings:update", { stealth: "no" })).rejects.toThrow("Invalid stealth")
    expect(settings.get().stealth).toBe(true)
  })
})

describe("settings:update from the setup guide", () => {
  it("changes what every window may change, and the shortcuts, which its step of shortcuts sets", async () => {
    const { settings, invokeFrom } = bridge()
    const view = await invokeFrom("setup", "settings:update", { audioSource: "system", shortcuts: { toggleAll: "Control+Alt+H" } })
    const changed = { audioSource: "system", shortcuts: { ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+H" } }
    expect(settings.get()).toMatchObject(changed)
    expect(view).toMatchObject(changed)
  })

  // The guide has no switch for either, and no way to mark itself finished but its own request.
  it("changes neither hiding from screen capture nor starting at login, nor whether the guide was finished", async () => {
    const { settings, loginItem, invokeFrom } = bridge()
    const before = settings.get()
    await invokeFrom("setup", "settings:update", { stealth: false, autoLaunch: true, setupFinished: true })
    expect(settings.get()).toEqual(before)
    expect(loginItem.set).not.toHaveBeenCalled()
  })

  it("refuses keys the recorder does not write, and keeps what was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings, invokeFrom } = bridge()
    await expect(invokeFrom("setup", "settings:update", { shortcuts: { chat: "K" } })).rejects.toThrow("Invalid shortcuts")
    expect(settings.get().shortcuts).toEqual(DEFAULT_SHORTCUTS)
  })
})

describe("the shortcuts the settings window sets", () => {
  // A hand-edited file may hold a form the recorder never writes: a change names its actions, and the others stay as they are.
  it("change the actions it names, and leave the others' keys as the store holds them", async () => {
    const { settings, invokeFrom } = bridge()
    settings.update({ shortcuts: { ...DEFAULT_SHORTCUTS, chat: "CmdOrCtrl+J" } })
    const view = await invokeFrom("settings", "settings:update", { shortcuts: { toggleAll: "Control+Alt+K" } })
    const shortcuts = { ...DEFAULT_SHORTCUTS, chat: "CmdOrCtrl+J", toggleAll: "Control+Alt+K" }
    expect(settings.get().shortcuts).toEqual(shortcuts)
    expect(view).toMatchObject({ shortcuts })
  })

  it("clear an action's keys when it is sent nothing", async () => {
    const { settings, invokeFrom } = bridge()
    settings.update({ shortcuts: { ...DEFAULT_SHORTCUTS, chat: "CmdOrCtrl+J", toggleAll: "Control+Alt+K" } })
    await invokeFrom("settings", "settings:update", { shortcuts: { toggleAll: "" } })
    expect(settings.get().shortcuts).toEqual({ ...DEFAULT_SHORTCUTS, chat: "CmdOrCtrl+J" })
  })

  it("are refused when one is not keys the recorder writes, and leave what was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings, invokeFrom } = bridge()
    await expect(invokeFrom("settings", "settings:update", { shortcuts: { toggleAll: "Control+Alt+K", chat: "K" } })).rejects.toThrow(
      "Invalid shortcuts"
    )
    expect(settings.get().shortcuts).toEqual(DEFAULT_SHORTCUTS)
  })
})

describe("the global shortcuts held back while a shortcut is recorded", () => {
  it("are held back at the settings window's start of a recording, and let go at its end", async () => {
    const { shortcuts, invokeFrom } = bridge()
    await invokeFrom("settings", "shortcuts:record", true)
    await invokeFrom("settings", "shortcuts:record", false)
    expect(shortcuts.recording.mock.calls).toEqual([[true], [false]])
  })

  it("are held back and let go for the setup guide, whose step of shortcuts records as General does", async () => {
    const { shortcuts, invokeFrom } = bridge()
    await invokeFrom("setup", "shortcuts:record", true)
    await invokeFrom("setup", "shortcuts:record", false)
    expect(shortcuts.recording.mock.calls).toEqual([[true], [false]])
  })

  // A hold turns every shortcut off: that is for the two windows a press of the user's is made in, never the panel, which
  // shows what a model wrote.
  it("are held back for no other window, which is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { shortcuts, invoke } = bridge()
    await expect(invoke("shortcuts:record", true)).rejects.toThrow("shortcuts:record answers the settings window and the setup guide alone")
    expect(shortcuts.recording).not.toHaveBeenCalled()
  })

  it("are held back for nothing but true or false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { shortcuts, invokeFrom } = bridge()
    await expect(invokeFrom("settings", "shortcuts:record", "yes")).rejects.toThrow("Invalid recording: expected true or false")
    expect(shortcuts.recording).not.toHaveBeenCalled()
  })

  // Its page runs no cleanup when it goes, or when it loads again, as Reload in Electron's own menu has it do.
  it.each([
    ["goes", "destroyed"],
    ["loses its process", "render-process-gone"],
    ["loads again", "did-start-loading"]
  ])("are let go when the settings window's page %s", (_what, event) => {
    const { shortcuts, windows } = bridge()
    const contents = new EventEmitter()
    windows.emit("created", "settings", contents)
    contents.emit(event)
    expect(shortcuts.recording).toHaveBeenCalledExactlyOnceWith(false)
  })

  it.each([
    ["goes", "destroyed"],
    ["loses its process", "render-process-gone"],
    ["loads again", "did-start-loading"]
  ])("are let go when the setup guide's page %s, and its sound check ends with it", (_what, event) => {
    const { shortcuts, setup, windows } = bridge()
    const contents = new EventEmitter()
    windows.emit("created", "setup", contents)
    contents.emit(event)
    expect(shortcuts.recording).toHaveBeenCalledExactlyOnceWith(false)
    expect(setup.soundCheck.stop).toHaveBeenCalledOnce()
  })

  // The check is the guide's: the settings window going leaves one that runs as it is.
  it("leave the guide's sound check as it is when the settings window's page goes", () => {
    const { setup, windows } = bridge()
    const contents = new EventEmitter()
    windows.emit("created", "settings", contents)
    for (const event of ["destroyed", "render-process-gone", "did-start-loading"]) contents.emit(event)
    expect(setup.soundCheck.stop).not.toHaveBeenCalled()
  })

  // A capture window is made at each showing of General and at each meeting, while a row of General may be recording.
  it.each([
    ["the toolbar's", "main"],
    ["the panel's", "chat"],
    ["a capture window's", "capture"]
  ])("are not let go when %s page goes or loads again", (_whose, kind) => {
    const { shortcuts, windows } = bridge()
    const contents = new EventEmitter()
    windows.emit("created", kind, contents)
    for (const event of ["destroyed", "render-process-gone", "did-start-loading"]) contents.emit(event)
    expect(shortcuts.recording).not.toHaveBeenCalled()
  })
})

describe("starting at login", () => {
  // The switch shows what macOS says, and a login item removed in System Settings leaves the store as it was.
  it("is asked of macOS at the settings window's flip, though the store already holds what it asks", async () => {
    const { settings, loginItem, invokeFrom } = bridge()
    settings.update({ autoLaunch: true })
    const view = await invokeFrom("settings", "settings:update", { autoLaunch: true })
    expect(loginItem.set).toHaveBeenCalledExactlyOnceWith(true)
    expect(view).toMatchObject({ autoLaunch: true })
  })

  it("is asked of macOS for what the switch sends, not for what the store held: off over on, then on over off", async () => {
    const { settings, loginItem, invokeFrom } = bridge()
    settings.update({ autoLaunch: true })
    await invokeFrom("settings", "settings:update", { autoLaunch: false })
    await invokeFrom("settings", "settings:update", { autoLaunch: true })
    expect(loginItem.set.mock.calls).toEqual([[false], [true]])
  })

  it("is asked of macOS for nothing the panel sends", async () => {
    const { settings, loginItem, invoke } = bridge()
    await invoke("settings:update", { autoLaunch: true })
    expect(loginItem.set).not.toHaveBeenCalled()
    expect(settings.get().autoLaunch).toBe(false)
  })

  it("is asked of macOS for no change of another setting, and for no value the switch cannot hold", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { loginItem, invokeFrom } = bridge()
    await invokeFrom("settings", "settings:update", { stealth: false })
    await expect(invokeFrom("settings", "settings:update", { autoLaunch: 1 })).rejects.toThrow("Invalid autoLaunch")
    expect(loginItem.set).not.toHaveBeenCalled()
  })

  // It reads, and says nothing of the user, so any window may ask.
  it("is told a window as macOS says it", async () => {
    const { loginItem, invoke } = bridge()
    loginItem.status = "requires-approval"
    expect(await invoke("login:state")).toBe("requires-approval")
  })
})

describe("the microphones by name", () => {
  it("are told the settings window as the lister answers", async () => {
    const { microphones, invokeFrom } = bridge()
    microphones.reply = {
      ok: true,
      access: "granted",
      microphones: [{ id: "id-wombat-7", name: "Quokka Desk Mic", transport: "other", isDefault: true }],
      namesHidden: false
    }
    expect(await invokeFrom("settings", "microphones:list")).toEqual(microphones.reply)
    expect(microphones.list).toHaveBeenCalledOnce()
  })

  // A device's name is the settings window's to show alone, which only the user opens: no other window has a use for one.
  it("are told no other window, which is refused before anything is listed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { microphones, invoke } = bridge()
    await expect(invoke("microphones:list")).rejects.toThrow("microphones:list answers the settings window alone")
    expect(microphones.list).not.toHaveBeenCalled()
  })
})

describe("macOS asked to let Kuroko use the microphone", () => {
  it("is asked for the settings window, which is answered what macOS then says", async () => {
    const { microphones, invokeFrom } = bridge()
    microphones.access = "denied"
    expect(await invokeFrom("settings", "microphones:allow")).toBe("denied")
    expect(microphones.allow).toHaveBeenCalledOnce()
  })

  it("is asked for the setup guide as well, whose step of listening has the same button", async () => {
    const { microphones, invokeFrom } = bridge()
    microphones.access = "granted"
    expect(await invokeFrom("setup", "microphones:allow")).toBe("granted")
    expect(microphones.allow).toHaveBeenCalledOnce()
  })

  // macOS shows its prompt once, and the user's answer stands: it comes of a press in a window that shows no model's output.
  it("is asked for no other window, which is refused before macOS is asked anything", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { microphones, invoke } = bridge()
    await expect(invoke("microphones:allow")).rejects.toThrow("microphones:allow answers the settings window and the setup guide alone")
    expect(microphones.allow).not.toHaveBeenCalled()
  })
})

// Each is a press of the user's in the guide: one opens the microphone, one has macOS show a prompt, one opens the browser.
describe("what the setup guide alone asks for", () => {
  const OWN: Array<[channel: string, args: unknown[]]> = [
    ["setup:facts", []],
    ["setup:finish", []],
    ["setup:open", ["slack-app"]],
    ["setup:sound-check", [true]],
    ["setup:allow-screen", []]
  ]

  it.each(OWN)("%s is refused to the panel and to the settings window, before anything is done", async (channel, args) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { setup, invokeFrom } = bridge()
    for (const window of ["chat", "settings"] as const) {
      await expect(invokeFrom(window, channel, ...args)).rejects.toThrow(`${channel} answers the setup guide alone`)
    }
    for (const asked of [setup.facts, setup.finish, setup.open, setup.soundCheck.start, setup.soundCheck.stop, setup.allowScreen]) {
      expect(asked).not.toHaveBeenCalled()
    }
  })

  it("is what the shell knows of this Mac for it, read at each ask", async () => {
    const { setup, invokeFrom } = bridge()
    expect(await invokeFrom("setup", "setup:facts")).toEqual(setup.known)
    setup.known = { finished: true, microphone: "granted", screen: "denied", systemAudio: "heard" }
    expect(await invokeFrom("setup", "setup:facts")).toEqual(setup.known)
  })

  it("is the note that it was finished, whatever it sends", async () => {
    const { setup, invokeFrom } = bridge()
    expect(await invokeFrom("setup", "setup:finish", { finished: false })).toBeUndefined()
    expect(setup.finish).toHaveBeenCalledExactlyOnceWith()
  })

  it("is a page of the shell's list by its name, answered with whether it was opened", async () => {
    const { setup, invokeFrom } = bridge()
    expect(await invokeFrom("setup", "setup:open", "slack-app")).toBe(true)
    setup.opened = false
    expect(await invokeFrom("setup", "setup:open", "microphone-settings")).toBe(false)
    expect(setup.open.mock.calls).toEqual([["slack-app"], ["microphone-settings"]])
  })

  // A window that named an address could have the shell open any page, or any app an address starts.
  it.each([
    ["an address", "https://example.invalid/planted"],
    ["a pane of System Settings by its address", "x-apple.systempreferences:com.apple.preference.security"],
    ["a file", "file:///Applications/Calculator.app"],
    ["a name of no page", "slack"],
    ["an object", { link: "slack-app" }],
    ["nothing", undefined]
  ])("is never %s: nothing is opened, and the guide is answered that nothing was", async (_what, sent) => {
    const { setup, invokeFrom } = bridge()
    expect(await invokeFrom("setup", "setup:open", sent)).toBe(false)
    expect(setup.open).not.toHaveBeenCalled()
  })

  it("is a sound check started, answered as the check answers, and a sound check stopped", async () => {
    const { setup, invokeFrom } = bridge()
    expect(await invokeFrom("setup", "setup:sound-check", true)).toEqual({ ok: true })
    setup.soundCheck.reply = { ok: false, reason: "meeting" }
    expect(await invokeFrom("setup", "setup:sound-check", true)).toEqual({ ok: false, reason: "meeting" })
    expect(setup.soundCheck.stop).not.toHaveBeenCalled()

    expect(await invokeFrom("setup", "setup:sound-check", false)).toEqual({ ok: true })
    expect(setup.soundCheck.start).toHaveBeenCalledTimes(2)
    expect(setup.soundCheck.stop).toHaveBeenCalledOnce()
  })

  it("is a sound check for nothing but true or false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { setup, invokeFrom } = bridge()
    await expect(invokeFrom("setup", "setup:sound-check", "start")).rejects.toThrow("Invalid sound check: expected true or false")
    expect(setup.soundCheck.start).not.toHaveBeenCalled()
    expect(setup.soundCheck.stop).not.toHaveBeenCalled()
  })

  it("is macOS asked for the screen, answered with what macOS then says", async () => {
    const { setup, invokeFrom } = bridge()
    setup.screen = "granted"
    expect(await invokeFrom("setup", "setup:allow-screen")).toBe("granted")
    expect(setup.allowScreen).toHaveBeenCalledOnce()
  })
})

describe("a key a window sends", () => {
  it("is sealed in the vault under its name, and the window is answered that it is and with nothing else", async () => {
    const { invoke, vault, vaultFile } = bridge()

    expect(await invoke("vault:set", { name: "openai.apiKey", value: MADE_UP_KEY })).toStrictEqual({ ok: true })

    expect(await vault.open("openai.apiKey")).toBe(MADE_UP_KEY)
    expect(fs.readFileSync(vaultFile, "utf8")).not.toContain(MADE_UP_KEY)
  })

  it("is removed from the vault by its name alone", async () => {
    const { invoke, vault } = bridge()
    await invoke("vault:set", { name: "openai.apiKey", value: MADE_UP_KEY })
    await invoke("vault:set", { name: "deepgram.apiKey", value: "made-up-deepgram-key" })

    expect(await invoke("vault:remove", { name: "openai.apiKey" })).toStrictEqual({ ok: true })

    expect(await vault.names()).toEqual(["deepgram.apiKey"])
  })

  // The protocol's own schemas of a key's name and of a key: the core would refuse the same.
  const NOT_A_KEY: Array<[string, unknown]> = [
    ["under a name the protocol lacks", { name: "other.apiKey", value: MADE_UP_KEY }],
    ["under the name of a source's secret", { name: SOURCE_SECRET, value: MADE_UP_KEY }],
    ["under no name", { value: MADE_UP_KEY }],
    ["empty", { name: "openai.apiKey", value: "" }],
    ["blank", { name: "openai.apiKey", value: "   " }],
    ["on two lines", { name: "openai.apiKey", value: "sk-made-up\nkey" }],
    ["of 1,025 characters", { name: "openai.apiKey", value: "k".repeat(1_025) }],
    ["no text", { name: "openai.apiKey", value: null }],
    ["sent with something more", { name: "openai.apiKey", value: MADE_UP_KEY, also: "this" }],
    ["sent as text alone", MADE_UP_KEY],
    ["not sent at all", undefined]
  ]

  it.each(NOT_A_KEY)("is refused in words for the user when it is %s, and nothing is saved", async (_how, input) => {
    const { invoke, vaultFile } = bridge()

    const reply = await invoke("vault:set", input)

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(/^Kuroko can't use that as a key\. Paste it again/) })
    expect(JSON.stringify(reply)).not.toContain(MADE_UP_KEY)
    expect(fs.existsSync(vaultFile)).toBe(false)
  })

  it("is saved at the 1,024 characters the protocol takes at the most", async () => {
    const { invoke, vault } = bridge()

    expect(await invoke("vault:set", { name: "anthropic.apiKey", value: "k".repeat(1_024) })).toStrictEqual({ ok: true })

    expect(await vault.open("anthropic.apiKey")).toBe("k".repeat(1_024))
  })

  const NOT_A_NAME: Array<[string, unknown]> = [
    ["a name the protocol lacks", { name: "other.apiKey" }],
    ["the name of a source's secret", { name: SOURCE_SECRET }],
    ["a name with something more", { name: "openai.apiKey", value: null }],
    ["a name as text alone", "openai.apiKey"],
    ["nothing", undefined]
  ]

  it.each(NOT_A_NAME)("is not removed for %s: the window is told so in words, and the vault keeps what it has", async (_what, input) => {
    const { invoke, vault } = bridge()
    await invoke("vault:set", { name: "openai.apiKey", value: MADE_UP_KEY })

    const reply = await invoke("vault:remove", input)

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(/^Kuroko can't tell which key to remove\./) })
    expect(await vault.names()).toEqual(["openai.apiKey"])
  })

  // Only the shell's own code seals and drops a source's secret: the channel holds a name to the names of the keys.
  it("leaves a source's secret in the vault when a window asks to remove it by name", async () => {
    const { invoke, vault } = bridge()
    await vault.set(SOURCE_SECRET, "made-up-token-of-a-source")

    const reply = await invoke("vault:remove", { name: SOURCE_SECRET })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(/^Kuroko can't tell which key to remove\./) })
    expect(vault.held()).toEqual([SOURCE_SECRET])
  })

  it("is not saved when the Keychain cannot seal it, and the window is answered with the vault's own words for that", async () => {
    const { invoke, keychain, vaultFile } = bridge()
    keychain.available = false

    const reply = await invoke("vault:set", { name: "openai.apiKey", value: MADE_UP_KEY })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(/^The key was not saved: .*Keychain/) })
    expect(fs.existsSync(vaultFile)).toBe(false)
  })

  it("is not removed when the vault cannot write its file, and the window is answered with the vault's own words for that", async () => {
    const { invoke, vault, vaultFile } = bridge()
    await invoke("vault:set", { name: "openai.apiKey", value: MADE_UP_KEY })
    // A folder lies where the vault writes beside its file.
    fs.mkdirSync(`${vaultFile}.tmp`)

    const reply = await invoke("vault:remove", { name: "openai.apiKey" })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(/^The key was not removed: .*data folder \(EISDIR\)/) })
    expect(await vault.names()).toEqual(["openai.apiKey"])
  })

  // Only the vault's own words are written for a user: any other failure's are a developer's, and no answer to a window.
  it("has a failure the vault has no words for thrown on as it is, whether the key was to be saved or removed", async () => {
    const failure = new TypeError("a made-up failure that is no VaultError")
    const requests = vaultRequests({
      set: () => Promise.reject(failure),
      remove: () => {
        throw failure
      }
    })

    await expect(requests.set({ name: "openai.apiKey", value: MADE_UP_KEY })).rejects.toBe(failure)
    expect(() => requests.remove({ name: "openai.apiKey" })).toThrow(failure)
  })

  it("is refused from a sender that is not one of the app's own top-level frames, whatever it asks of the vault", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { invoke, vault } = bridge()
    await invoke("vault:set", { name: "deepgram.apiKey", value: "made-up-deepgram-key" })
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("vault:set")?.(stranger, { name: "openai.apiKey", value: MADE_UP_KEY })).rejects.toThrow(
      "Untrusted IPC sender"
    )
    await expect(fake.handlers.get("vault:remove")?.(stranger, { name: "deepgram.apiKey" })).rejects.toThrow("Untrusted IPC sender")

    expect(await vault.names()).toEqual(["deepgram.apiKey"])
  })

  // A window is told whether a key exists by the core, which the shell hands each one: no channel of the shell's says.
  it("comes back on no channel: none of the vault's answers with more than how the change went", () => {
    expect(INVOKE_CHANNELS.filter((channel) => channel.startsWith("vault:"))).toEqual(["vault:set", "vault:remove"])
    expect(EVENT_CHANNELS.filter((channel) => channel.startsWith("vault:"))).toEqual([])
    // Nor does a source's credential: of an account a window is told by the core, which never holds one out.
    expect(EVENT_CHANNELS.filter((channel) => channel.startsWith("sources:"))).toEqual([])
  })
})

/** Every text among what a window sent, at whatever depth: what its user typed or chose, without the names it was sent under. */
function textsSent(input: unknown): string[] {
  if (typeof input === "string") return [input]
  return typeof input === "object" && input !== null ? Object.values(input).flatMap(textsSent) : []
}

const SECRETS = { token: MADE_UP_TOKEN }
/** What a window is told of a credential the shell cannot take as one, whichever request it came with. */
const NOT_A_CREDENTIAL =
  "Kuroko can't use that as a credential. Paste it again as the source shows it: 1,024 characters at most, on one line."

// The shell has a part in a connection: it seals the credential the account is made with. What a window sends is held
// to the protocol's schemas of a source, a label and a secret, and a credential travels this one way.
describe("a source a window asks to connect", () => {
  it("reaches the shell's accounts with the source, the label and the secrets, and is answered what they answer", async () => {
    const { sources, invoke } = bridge()
    const request = { source: "fixture", label: "Made-up tracker", secrets: SECRETS }

    expect(await invoke("sources:connect", request)).toStrictEqual({ ok: true, accountId: ACCOUNT })
    expect(sources.connect).toHaveBeenCalledExactlyOnceWith(request)

    // The vault's words for a credential it could not seal are written for a user, and go through as they are.
    sources.connected = { ok: false, message: "The credential was not saved: a made-up reason. Try again." }
    expect(await invoke("sources:connect", request)).toStrictEqual({
      ok: false,
      message: "The credential was not saved: a made-up reason. Try again."
    })
    // The core's own words for a refusal are a developer's: a window gets the code, and the key of words to show.
    sources.connected = { ok: false, error: { code: "unavailable", messageKey: "sources.madeUp" } }
    expect(await invoke("sources:connect", request)).toStrictEqual({
      ok: false,
      error: { code: "unavailable", messageKey: "sources.madeUp" }
    })
  })

  // The core names an account that is given no label after its source.
  it("reaches the shell's accounts with no label when the window sends none", async () => {
    const { sources, invoke } = bridge()

    expect(await invoke("sources:connect", { source: "fixture", secrets: SECRETS })).toStrictEqual({ ok: true, accountId: ACCOUNT })

    expect(sources.connect.mock.calls).toStrictEqual([[{ source: "fixture", secrets: SECRETS }]])
  })

  const NOT_A_CONNECTION: Array<[string, unknown]> = [
    ["for a source the protocol lacks", { source: "made-up-source", secrets: SECRETS }],
    ["for no source", { secrets: SECRETS }],
    ["sent with no secrets", { source: "fixture" }],
    ["sent with secrets that hold none", { source: "fixture", secrets: {} }],
    ["sent with a secret under a slot no source has", { source: "fixture", secrets: { password: MADE_UP_TOKEN } }],
    [
      "sent with a secret too many, under a slot no source has",
      { source: "fixture", secrets: { ...SECRETS, password: "made-up-password" } }
    ],
    ["sent with an empty secret", { source: "fixture", secrets: { token: "" } }],
    ["sent with a blank secret", { source: "fixture", secrets: { token: "   " } }],
    ["sent with a secret on two lines", { source: "fixture", secrets: { token: "made-up\ntoken" } }],
    ["sent with a secret of 1,025 characters", { source: "fixture", secrets: { token: "k".repeat(1_025) } }],
    ["sent with a secret that is no text", { source: "fixture", secrets: { token: 7 } }],
    ["sent with a label of 101 characters", { source: "fixture", label: "L".repeat(101), secrets: SECRETS }],
    ["sent with an empty label", { source: "fixture", label: "", secrets: SECRETS }],
    ["sent with options", { source: "fixture", options: { path: "/made/up/folder" }, secrets: SECRETS }],
    ["sent with something more", { source: "fixture", secrets: SECRETS, also: "made-up-member" }],
    ["sent as text alone", MADE_UP_TOKEN],
    ["not sent at all", undefined]
  ]

  it.each(NOT_A_CONNECTION)(
    "is refused in words for the user when it is %s, and the shell's accounts are asked nothing",
    async (_how, input) => {
      const { sources, invoke } = bridge()

      const reply = await invoke("sources:connect", input)

      expect(reply).toStrictEqual({ ok: false, message: NOT_A_CREDENTIAL })
      // No refusal repeats what was sent: a credential that went the wrong way would otherwise come back in one.
      const said = JSON.stringify(reply)
      expect(textsSent(input).filter((text) => text !== "" && said.includes(text))).toEqual([])
      expect(sources.connect).not.toHaveBeenCalled()
    }
  )

  it("is taken with a secret of 1,024 characters and a label of 100", async () => {
    const { sources, invoke } = bridge()
    const request = { source: "fixture", label: "L".repeat(100), secrets: { token: "k".repeat(1_024) } }

    expect(await invoke("sources:connect", request)).toStrictEqual({ ok: true, accountId: ACCOUNT })

    expect(sources.connect).toHaveBeenCalledExactlyOnceWith(request)
  })

  // A Google credential is a grant that only the shell's sign-in makes, so that no window holds its token.
  it("is refused as invalid_params for Google before the shell's accounts are asked, while one of Linear is taken", async () => {
    const { sources, invoke } = bridge()
    const google = {
      source: "google",
      label: "Made-up calendar",
      secrets: { clientId: "made-up-client-id", clientSecret: "made-up-client-secret", refreshToken: MADE_UP_TOKEN }
    }
    const linear = { source: "linear", secrets: { apiKey: MADE_UP_TOKEN } }

    expect(await invoke("sources:connect", google)).toStrictEqual({ ok: false, error: { code: "invalid_params" } })
    expect(sources.connect).not.toHaveBeenCalled()

    expect(await invoke("sources:connect", linear)).toStrictEqual({ ok: true, accountId: ACCOUNT })
    expect(sources.connect).toHaveBeenCalledExactlyOnceWith(linear)
  })

  // A folder is named by the shell's own dialog alone, whatever a window sends beside the source.
  it("refuses a window's request to connect a folder on the channel for credentials", async () => {
    const { sources, invoke } = bridge()

    expect(await invoke("sources:connect", { source: "localfs", secrets: SECRETS })).toStrictEqual({
      ok: false,
      error: { code: "invalid_params" }
    })
    expect(await invoke("sources:connect", { source: "localfs", label: "Made-up folder", secrets: SECRETS })).toStrictEqual({
      ok: false,
      error: { code: "invalid_params" }
    })

    expect(sources.connect).not.toHaveBeenCalled()
  })

  // What the shell's accounts answer is a value. What they throw is no answer to a window, and goes the way of every channel's.
  it("has a failure of the shell's accounts thrown on with its message, as every channel has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources, invoke } = bridge()
    sources.connect.mockRejectedValueOnce(new TypeError("a made-up failure of the shell's accounts"))

    await expect(invoke("sources:connect", { source: "fixture", secrets: SECRETS })).rejects.toThrow(
      "a made-up failure of the shell's accounts"
    )
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("sources:connect")?.(stranger, { source: "fixture", secrets: SECRETS })).rejects.toThrow(
      "Untrusted IPC sender"
    )

    expect(sources.connect).not.toHaveBeenCalled()
  })
})

/** A client of Google's as a window sends it, made up: the id and the secret of a Desktop app client. */
const CLIENT = { clientId: "made-up-client-id.apps.googleusercontent.com", clientSecret: "made-up-client-secret" }
/** What a window is told of a client the shell cannot sign in with, whatever was sent. */
const NOT_A_CLIENT_IN_WORDS =
  "Kuroko can't use that as a client ID and secret. Paste them again as Google shows them: 1,024 characters at most each, on one line."

// The shell signs in to Google with the client a window names, and makes the account with the grant. What a window sends is
// held to the protocol's schema of a secret, the client travels this one way, and no token of the grant reaches a window.
describe("a client a window sends to connect Google with", () => {
  it("reaches the sign-in with its id and its secret, and is answered what the sign-in answers", async () => {
    const { signInToGoogle, invoke } = bridge()

    expect(await invoke("google:connect", CLIENT)).toStrictEqual({ ok: true, accountId: ACCOUNT })
    expect(signInToGoogle.connect).toHaveBeenCalledExactlyOnceWith(CLIENT)

    // The shell's notice, the code of a sign-in that made no account, the vault's words and the core's code each go through as they are.
    const answers: GoogleConnectReply[] = [
      { ok: true, accountId: ACCOUNT, notice: "Made-up words of the shell's notice." },
      { ok: false, signIn: "timed_out" },
      { ok: false, message: "The credential was not saved: a made-up reason. Try again." },
      { ok: false, error: { code: "unavailable", messageKey: "sources.madeUp" } }
    ]
    for (const answer of answers) {
      signInToGoogle.signedIn = answer
      expect(await invoke("google:connect", CLIENT)).toStrictEqual(answer)
    }
  })

  const NOT_A_CLIENT: Array<[string, unknown]> = [
    ["sent with something more", { ...CLIENT, also: "made-up-member" }],
    // The grant's token comes from the sign-in alone: a window that sends one is refused, and its token goes nowhere.
    ["sent with a refresh token", { ...CLIENT, refreshToken: MADE_UP_TOKEN }],
    ["sent with no secret", { clientId: CLIENT.clientId }],
    ["sent with no id", { clientSecret: CLIENT.clientSecret }],
    ["sent with an empty secret", { ...CLIENT, clientSecret: "" }],
    ["sent with a blank id", { ...CLIENT, clientId: "   " }],
    ["sent with a secret on two lines", { ...CLIENT, clientSecret: "made-up-client\nsecret" }],
    ["sent with an id on two lines", { ...CLIENT, clientId: "made-up-client\nid" }],
    ["sent with a secret of 1,025 characters", { ...CLIENT, clientSecret: "s".repeat(1_025) }],
    ["sent with an id of 1,025 characters", { ...CLIENT, clientId: "i".repeat(1_025) }],
    ["sent with a secret that is no text", { ...CLIENT, clientSecret: 7 }],
    ["sent as text alone", CLIENT.clientSecret],
    ["not sent at all", undefined]
  ]

  it.each(NOT_A_CLIENT)("is refused in words for the user when it is %s, and the sign-in is not asked", async (_how, input) => {
    const { signInToGoogle, invoke } = bridge()

    const reply = await invoke("google:connect", input)

    expect(reply).toStrictEqual({ ok: false, message: NOT_A_CLIENT_IN_WORDS })
    // No refusal repeats what was sent: a secret that went the wrong way would otherwise come back in one.
    const said = JSON.stringify(reply)
    expect(textsSent(input).filter((text) => text !== "" && said.includes(text))).toEqual([])
    expect(signInToGoogle.connect).not.toHaveBeenCalled()
  })

  it("is taken with an id and a secret of 1,024 characters each", async () => {
    const { signInToGoogle, invoke } = bridge()
    const client = { clientId: "i".repeat(1_024), clientSecret: "s".repeat(1_024) }

    expect(await invoke("google:connect", client)).toStrictEqual({ ok: true, accountId: ACCOUNT })

    expect(signInToGoogle.connect).toHaveBeenCalledExactlyOnceWith(client)
  })

  // What the sign-in answers is a value. What it throws is no answer to a window, and goes the way of every channel's.
  it("has a failure of the sign-in thrown on with its message, as every channel has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { signInToGoogle, invoke } = bridge()
    signInToGoogle.connect.mockRejectedValueOnce(new TypeError("a made-up failure of the sign-in"))

    await expect(invoke("google:connect", CLIENT)).rejects.toThrow("a made-up failure of the sign-in")
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { signInToGoogle } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("google:connect")?.(stranger, CLIENT)).rejects.toThrow("Untrusted IPC sender")

    expect(signInToGoogle.connect).not.toHaveBeenCalled()
  })
})

// A window sends at most a name for the account: the folder is the one chosen in the shell's own dialog, and has no credential.
describe("a folder a window asks to add", () => {
  /** A made-up window of the app's, as the bridge is handed the one that asked. */
  const WINDOW = { title: "Made-up settings window" }

  /** The bridge's requests over the stand-in for the shell's accounts, and a folder of the test's own to choose things in. */
  function adding() {
    const { sources } = bridge()
    const requests = sourceRequests(sources)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-folders-"))
    dirs.push(home)
    return { sources, home, add: (input: unknown) => requests.addFolder(input, WINDOW as never) }
  }

  it("asks the core nothing when the dialog is cancelled", async () => {
    const { sources, add } = adding()

    expect(await add({})).toStrictEqual({ ok: false, cancelled: true })
    expect(await add({ label: "Made-up team notes" })).toStrictEqual({ ok: false, cancelled: true })

    expect(fake.dialogs).toHaveLength(2)
    expect(sources.connect).not.toHaveBeenCalled()
  })

  it("anchors the dialog to the window that asked", async () => {
    const { add } = adding()

    await add({})

    expect(fake.dialogs).toStrictEqual([[WINDOW, { properties: ["openDirectory"], buttonLabel: "Add" }]])
  })

  // The dialog may answer with a way through a link: the account reads the folder at its own place.
  it("connects the folder chosen, by its real path, named after it, with no secret", async () => {
    const { sources, home, add } = adding()
    const folder = path.join(home, "Harbour notes")
    fs.mkdirSync(folder)
    fs.symlinkSync(folder, path.join(home, "chosen"))
    fake.chosen = [path.join(home, "chosen")]
    const request = { source: "localfs", label: "Harbour notes", secrets: {}, options: { path: fs.realpathSync(folder) } }

    expect(await add({})).toStrictEqual({ ok: true, accountId: ACCOUNT })
    expect(sources.connect).toHaveBeenCalledExactlyOnceWith(request)

    // What the shell's accounts answer is the window's answer, a refusal of the core's as much as an account.
    sources.connected = { ok: false, error: { code: "unavailable", messageKey: "sources.madeUp" } }
    expect(await add({})).toStrictEqual({ ok: false, error: { code: "unavailable", messageKey: "sources.madeUp" } })
    expect(sources.connect.mock.calls).toStrictEqual([[request], [request]])
  })

  it("keeps the name a window typed", async () => {
    const { sources, home, add } = adding()
    fake.chosen = [home]

    expect(await add({ label: "Made-up team notes" })).toStrictEqual({ ok: true, accountId: ACCOUNT })
    expect(await add({ label: "L".repeat(100) })).toStrictEqual({ ok: true, accountId: ACCOUNT })

    expect(sources.connect.mock.calls).toStrictEqual([
      [{ source: "localfs", label: "Made-up team notes", secrets: {}, options: { path: fs.realpathSync(home) } }],
      [{ source: "localfs", label: "L".repeat(100), secrets: {}, options: { path: fs.realpathSync(home) } }]
    ])
  })

  // The core takes a name of 1 to 100 UTF-16 units, as length counts them: half of a pair would be no character at all.
  it("names a folder whose name is longer than 100 characters by its first 100, without splitting a pair, and the disk's root as A folder", async () => {
    const { sources, home, add } = adding()
    const long = path.join(home, `${"n".repeat(100)}s`)
    fs.mkdirSync(long)
    fake.chosen = [long]

    await add({})

    expect(sources.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: "n".repeat(100) }))
    expect(folderLabel(`/Users/made-up/${"n".repeat(100)}`)).toBe("n".repeat(100))
    expect(folderLabel(`/Users/made-up/${"n".repeat(98)}🌊 notes`)).toBe(`${"n".repeat(98)}🌊`)
    expect(folderLabel(`/Users/made-up/${"n".repeat(99)}🌊 notes`)).toBe("n".repeat(99))
    expect(folderLabel("/")).toBe("A folder")
  })

  it("refuses a file chosen in place of a folder", async () => {
    const { sources, home, add } = adding()
    const file = path.join(home, "notes.md")
    fs.writeFileSync(file, "# Made-up notes\n")
    fake.chosen = [file]

    expect(await add({})).toStrictEqual({ ok: false, error: { code: "invalid_params" } })
    // Nor a place where nothing is any more by the time the shell looks.
    fake.chosen = [path.join(home, "gone")]
    expect(await add({})).toStrictEqual({ ok: false, error: { code: "invalid_params" } })

    expect(sources.connect).not.toHaveBeenCalled()
  })

  const NOT_A_FOLDER_REQUEST: Array<[string, unknown]> = [
    ["sent with an empty name", { label: "" }],
    ["sent with a name of 101 characters", { label: "L".repeat(101) }],
    ["sent with a name that is no text", { label: 7 }],
    ["sent with a path", { path: "/made/up/folder" }],
    ["sent with a name and a path", { label: "Made-up team notes", path: "/made/up/folder" }],
    ["sent as text alone", "Made-up team notes"],
    ["not sent at all", undefined]
  ]

  it.each(NOT_A_FOLDER_REQUEST)("opens no dialog when it is %s, and asks the shell's accounts nothing", async (_how, input) => {
    const { sources, home, add } = adding()
    fake.chosen = [home]

    expect(await add(input)).toStrictEqual({ ok: false, error: { code: "invalid_params" } })

    expect(fake.dialogs).toEqual([])
    expect(sources.connect).not.toHaveBeenCalled()
  })

  // The window manager knows the sender's window by the page that sent the request: the dialog is a sheet of that window.
  it("opens the dialog over the window whose page asked on the channel, and answers what connecting answered", async () => {
    const { sources, invoke, panelWindow } = bridge()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-folders-"))
    dirs.push(home)
    fake.chosen = [home]

    expect(await invoke("sources:add-folder", { label: "Made-up team notes" })).toStrictEqual({ ok: true, accountId: ACCOUNT })

    expect(fake.dialogs).toStrictEqual([[panelWindow, { properties: ["openDirectory"], buttonLabel: "Add" }]])
    expect(sources.connect).toHaveBeenCalledExactlyOnceWith({
      source: "localfs",
      label: "Made-up team notes",
      secrets: {},
      options: { path: fs.realpathSync(home) }
    })
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("sources:add-folder")?.(stranger, {})).rejects.toThrow("Untrusted IPC sender")

    expect(fake.dialogs).toEqual([])
    expect(sources.connect).not.toHaveBeenCalled()
  })
})

// The shell has a part in a replacement: it seals the new credential once the core uses it, and never before. What a window
// sends is held to the protocol's schema of an offer, and a credential travels this one way.
describe("a credential a window sends in place of an account's own", () => {
  const NOT_SAVED = "The credential was not saved: a made-up reason. Try again."

  it("reaches the shell's accounts with the id and the secrets, and is answered what they answer", async () => {
    const { sources, invoke } = bridge()
    const request = { accountId: ACCOUNT, secrets: SECRETS }
    const answers: SourceCredentialReply[] = [
      { ok: true, saved: true, inUse: true },
      // A core that started while the credential was being sealed may hold the old one.
      { ok: true, saved: true, inUse: false },
      // The vault's words for a credential it could not seal are written for a user, and go through as they are.
      { ok: true, saved: false, message: NOT_SAVED },
      { ok: false, refused: "other_identity" },
      { ok: false, message: NOT_SAVED },
      // The core's own words for a refusal are a developer's: a window gets the code, and the key of words to show.
      { ok: false, error: { code: "conflict", messageKey: "sources.madeUp" } }
    ]

    for (const answer of answers) {
      sources.replaced = structuredClone(answer)
      expect(await invoke("sources:replace-credential", request)).toStrictEqual(answer)
    }

    expect(sources.replaceCredential.mock.calls).toStrictEqual(answers.map(() => [request]))
  })

  const NOT_A_REPLACEMENT: Array<[string, unknown]> = [
    ["sent with no id", { secrets: SECRETS }],
    ["sent with an empty id", { accountId: "", secrets: SECRETS }],
    ["sent with an id of 101 characters", { accountId: "A".repeat(101), secrets: SECRETS }],
    ["sent with an id that is no text", { accountId: 7, secrets: SECRETS }],
    ["sent with no secrets", { accountId: ACCOUNT }],
    ["sent with secrets that hold none", { accountId: ACCOUNT, secrets: {} }],
    ["sent with a secret under a slot no source has", { accountId: ACCOUNT, secrets: { password: MADE_UP_TOKEN } }],
    ["sent with an empty secret", { accountId: ACCOUNT, secrets: { token: "" } }],
    ["sent with a blank secret", { accountId: ACCOUNT, secrets: { token: "   " } }],
    ["sent with a secret on two lines", { accountId: ACCOUNT, secrets: { token: "made-up\ntoken" } }],
    ["sent with a secret of 1,025 characters", { accountId: ACCOUNT, secrets: { token: "k".repeat(1_025) } }],
    ["sent with a secret that is no text", { accountId: ACCOUNT, secrets: { token: 7 } }],
    ["sent with something more", { accountId: ACCOUNT, secrets: SECRETS, source: "fixture" }],
    ["sent as text alone", MADE_UP_TOKEN],
    ["not sent at all", undefined]
  ]

  it.each(NOT_A_REPLACEMENT)(
    "is refused in words for the user when it is %s, and the shell's accounts are asked nothing",
    async (_how, input) => {
      const { sources, invoke } = bridge()

      const reply = await invoke("sources:replace-credential", input)

      expect(reply).toStrictEqual({ ok: false, message: NOT_A_CREDENTIAL })
      // No refusal repeats what was sent: a credential that went the wrong way would otherwise come back in one.
      const said = JSON.stringify(reply)
      expect(textsSent(input).filter((text) => text !== "" && said.includes(text))).toEqual([])
      expect(sources.replaceCredential).not.toHaveBeenCalled()
    }
  )

  it("is taken at 100 characters of id and 1,024 of secret", async () => {
    const { sources, invoke } = bridge()
    const request = { accountId: "A".repeat(100), secrets: { token: "k".repeat(1_024) } }

    expect(await invoke("sources:replace-credential", request)).toStrictEqual({ ok: true, saved: true, inUse: true })

    expect(sources.replaceCredential).toHaveBeenCalledExactlyOnceWith(request)
  })

  // What the shell's accounts answer is a value. What they throw is no answer to a window, and goes the way of every channel's.
  it("has a failure of the shell's accounts thrown on with its message, as every channel has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources, invoke } = bridge()
    sources.replaceCredential.mockRejectedValueOnce(new TypeError("a made-up failure of the shell's accounts"))

    await expect(invoke("sources:replace-credential", { accountId: ACCOUNT, secrets: SECRETS })).rejects.toThrow(
      "a made-up failure of the shell's accounts"
    )
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("sources:replace-credential")?.(stranger, { accountId: ACCOUNT, secrets: SECRETS })).rejects.toThrow(
      "Untrusted IPC sender"
    )

    expect(sources.replaceCredential).not.toHaveBeenCalled()
  })
})

// The shell has a part in a removal: the account's credential goes with it. What a window sends is held to the protocol's schema.
describe("an account of a source a window asks to remove", () => {
  it("reaches the shell's accounts with the id, and is answered what they answer", async () => {
    const { sources, invoke } = bridge()

    expect(await invoke("sources:remove", { accountId: ACCOUNT })).toStrictEqual({ ok: true })
    expect(sources.remove).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT })

    // The core's own words for a refusal are a developer's: a window gets the code, and the key of words to show.
    sources.removed = { ok: false, error: { code: "not_found", messageKey: "sources.madeUp" } }
    expect(await invoke("sources:remove", { accountId: ACCOUNT })).toStrictEqual({
      ok: false,
      error: { code: "not_found", messageKey: "sources.madeUp" }
    })
  })

  const NOT_AN_ACCOUNT: Array<[string, unknown]> = [
    ["sent as text alone", ACCOUNT],
    ["not sent at all", undefined],
    ["sent with no id", {}],
    ["sent with an empty id", { accountId: "" }],
    ["sent with an id of 101 characters", { accountId: "A".repeat(101) }],
    ["sent with an id that is no text", { accountId: 7 }],
    ["sent with something more", { accountId: ACCOUNT, source: "fixture" }]
  ]

  it.each(NOT_AN_ACCOUNT)(
    "is refused as invalid_params when it is %s, and nothing is asked of the shell's accounts",
    async (_how, input) => {
      const { sources, invoke } = bridge()

      expect(await invoke("sources:remove", input)).toStrictEqual({ ok: false, error: { code: "invalid_params" } })

      expect(sources.remove).not.toHaveBeenCalled()
    }
  )

  it("is taken at 100 characters of id", async () => {
    const { sources, invoke } = bridge()

    expect(await invoke("sources:remove", { accountId: "A".repeat(100) })).toStrictEqual({ ok: true })

    expect(sources.remove).toHaveBeenCalledExactlyOnceWith({ accountId: "A".repeat(100) })
  })

  // What the shell's accounts answer is a value. What they throw is no answer to a window, and goes the way of every channel's.
  it("has a failure of the shell's accounts thrown on with its message, as every channel has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources, invoke } = bridge()
    sources.remove.mockRejectedValueOnce(new TypeError("a made-up failure of the shell's accounts"))

    await expect(invoke("sources:remove", { accountId: ACCOUNT })).rejects.toThrow("a made-up failure of the shell's accounts")
  })

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { sources } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("sources:remove")?.(stranger, { accountId: ACCOUNT })).rejects.toThrow("Untrusted IPC sender")

    expect(sources.remove).not.toHaveBeenCalled()
  })
})

describe("a sender that is not one of the app's own top-level frames", () => {
  it("is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings } = bridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }
    await expect(fake.handlers.get("settings:update")?.(stranger, { audioSource: "system" })).rejects.toThrow("Untrusted IPC sender")
    expect(settings.get().audioSource).toBe("both")
  })
})
