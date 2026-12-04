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
    broadcast: () => {}
  })
  const session = Object.assign(new EventEmitter(), { state: () => ({}) })
  registerIpc({ settings, windows, session, chat: new EventEmitter(), meetings: new EventEmitter() } as never)
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = fake.handlers.get(channel)
    if (!handler) throw new Error(`The bridge has no handler for ${channel}`)
    return handler({ sender: panel, senderFrame: frame }, ...args)
  }
  return { settings, invoke }
}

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
