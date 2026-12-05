import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

type Handler = (event: unknown, ...args: unknown[]) => unknown

// Electron's ipcMain, reduced to keeping the handlers it is given.
const fake = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), listeners: new Map<string, Handler>() }))
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => fake.handlers.set(channel, handler),
    on: (channel: string, listener: Handler) => fake.listeners.set(channel, listener)
  }
}))

import { registerIpc } from "../src/main/bridge"
import { SettingsStore } from "../src/main/services/settings"
import type { CaptureState } from "../src/shared/capture"
import { EVENT_CHANNELS, INVOKE_CHANNELS, SEND_CHANNELS, type MeetingReply } from "../src/shared/ipc"
import type { MeetingNotice } from "../src/shared/meeting"

const NO_FRAMES = { frames: 0, lastSample: null, gaps: 0 }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  fake.handlers.clear()
  fake.listeners.clear()
  vi.restoreAllMocks()
})

/** The bridge's handlers over real settings, with `invoke` calling one as the panel's own top-level frame does. */
function bridge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-bridge-"))
  dirs.push(dir)
  const settings = new SettingsStore(path.join(dir, "settings.json"))
  const frame = {}
  const panel = { mainFrame: frame }
  const windows = Object.assign(new EventEmitter(), {
    kindOf: (contents: unknown) => (contents === panel ? "chat" : null),
    broadcast: vi.fn(),
    showSettings: vi.fn()
  })
  /** The meeting controller, as much as the bridge uses: its controls, which answer as the test says, and its one listener. */
  const meeting = {
    reply: { ok: true } as MeetingReply,
    start: vi.fn(async (_options: { keep: boolean }) => meeting.reply),
    pause: vi.fn(async () => meeting.reply),
    resume: vi.fn(async () => meeting.reply),
    finish: vi.fn(async () => meeting.reply),
    discard: vi.fn(async () => meeting.reply),
    say: (_notice: MeetingNotice): void => {},
    onNotice: (listener: (notice: MeetingNotice) => void) => {
      meeting.say = listener
    }
  }
  const chat = Object.assign(new EventEmitter(), { screenshot: vi.fn(async () => {}) })
  const logs = { reveal: vi.fn() }
  const core = { status: { state: "stopped", reason: null }, client: null, onChange: () => {} }
  /** The capture manager, as much as the bridge uses: where it stands, which the test sets, and its one listener. */
  const capture = {
    standing: { stage: "idle", microphone: NO_FRAMES, system: NO_FRAMES, restarts: 0 } as CaptureState,
    state: () => capture.standing,
    say: (): void => {},
    onStatus: (listener: () => void) => {
      capture.say = listener
    }
  }
  registerIpc({ settings, windows, meeting, chat, logs, core, capture } as never)
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = fake.handlers.get(channel)
    if (!handler) throw new Error(`The bridge has no handler for ${channel}`)
    return handler({ sender: panel, senderFrame: frame }, ...args)
  }
  return { settings, windows, meeting, chat, logs, capture, invoke, frame }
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
  // The key itself stays in the shell: a window learns whether one is saved.
  it("of the settings: each one, whether a key is saved, and the shortcuts that could not be bound", async () => {
    const { settings, invoke } = bridge()
    settings.update({ ownKey: { baseUrl: "https://models.invalid/v1", model: "any", key: "enc:sealed" } })
    const view = await invoke("settings:get")
    expect(view).toEqual({
      ...settings.get(),
      ownKey: { baseUrl: "https://models.invalid/v1", model: "any", hasKey: true },
      shortcutConflicts: []
    })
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

  it("of a screen analysis: nothing, and nothing a window sends becomes part of what the model is asked", async () => {
    const { chat, invoke } = bridge()
    expect(await invoke("chat:screenshot", "Planted prompt.")).toBeUndefined()
    expect(chat.screenshot).toHaveBeenCalledExactlyOnceWith()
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
  it("is the settings window, for the toolbar's gear", async () => {
    const { windows, invoke } = bridge()
    expect(await invoke("windows:show-settings")).toBeUndefined()
    expect(windows.showSettings).toHaveBeenCalledExactlyOnceWith()
  })

  // Which folder is the shell's to say: a window that named one could have any folder opened.
  it("is the log folder, and nothing a window sends says which folder that is", async () => {
    const { logs, invoke } = bridge()
    expect(await invoke("logs:reveal", "/Users/someone/Documents")).toBeUndefined()
    expect(logs.reveal).toHaveBeenCalledExactlyOnceWith()
  })
})

describe("settings:update from a window", () => {
  it("changes the settings the window has a control for", async () => {
    const { settings, invoke } = bridge()
    const view = await invoke("settings:update", { audioSource: "system", audioDeviceId: "usb-microphone", autoAnswer: "questions" })
    const changed = { audioSource: "system", audioDeviceId: "usb-microphone", autoAnswer: "questions" }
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
      ownKey: { baseUrl: "https://example.invalid/v1", model: "planted", key: "" }
    })
    expect(settings.get()).toEqual(before)
  })

  it("refuses a value the setting cannot hold, and keeps what was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { settings, invoke } = bridge()
    await expect(invoke("settings:update", { audioSource: 42 })).rejects.toThrow("Invalid audioSource")
    await expect(invoke("settings:update", { autoAnswer: "always" })).rejects.toThrow("Invalid autoAnswer")
    expect(settings.get()).toMatchObject({ audioSource: "both", autoAnswer: "off" })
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
