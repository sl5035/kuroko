import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import type { InvokeChannel, InvokeMap, SendChannel, SendMap } from "../../shared/ipc"
import type { CaptureManager } from "../capture/manager"
import type { MeetingController } from "../meeting/controller"
import type { ChatService } from "../services/chat"
import type { OwnKeyService } from "../services/ownKey"
import type { Logger } from "../services/logger"
import type { SettingsStore } from "../services/settings"
import type { Supervisor } from "../supervisor/supervisor"
import type { Vault } from "../vault/vault"
import type { WindowManager } from "../windows/WindowManager"
import { relayCore } from "./core"
import { dragStep, heardText, meetingOptions, panelLayout, rendererSettingsPatch, trustedFrame } from "./guard"
import { vaultRequests } from "./vault"

export interface IpcDeps {
  settings: SettingsStore
  windows: WindowManager
  meeting: Pick<MeetingController, "start" | "pause" | "resume" | "finish" | "discard" | "onNotice" | "interruptedBy">
  chat: ChatService
  logger: Logger
  ownKey: OwnKeyService
  logs: { reveal: () => void }
  core: Pick<Supervisor, "status" | "client" | "onChange">
  capture: Pick<CaptureManager<unknown>, "state" | "onStatus">
  vault: Pick<Vault, "set" | "remove">
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
}

type Handler<K extends InvokeChannel> = (
  event: IpcMainInvokeEvent,
  ...args: Parameters<InvokeMap[K]>
) => ReturnType<InvokeMap[K]> | Promise<ReturnType<InvokeMap[K]>>

/** Typed `ipcMain.handle`. Errors are logged once and rejected to the renderer as plain messages. */
function registerHandler<K extends InvokeChannel>(channel: K, fn: Handler<K>, windows: WindowManager): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (!trustedFrame(Boolean(windows.kindOf(event.sender)), event.senderFrame, event.sender.mainFrame)) {
        throw new Error("Untrusted IPC sender")
      }
      return await fn(event, ...(args as Parameters<InvokeMap[K]>))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[ipc] ${channel}: ${message}`)
      throw new Error(message, { cause: err })
    }
  })
}

type Listener<K extends SendChannel> = (event: IpcMainEvent, ...args: Parameters<SendMap[K]>) => void

/** Typed `ipcMain.on` for one-way messages. There is no reply to reject, so untrusted senders are dropped and logged. */
function registerListener<K extends SendChannel>(channel: K, fn: Listener<K>, windows: WindowManager): void {
  ipcMain.on(channel, (event, ...args) => {
    if (!trustedFrame(Boolean(windows.kindOf(event.sender)), event.senderFrame, event.sender.mainFrame)) {
      console.warn(`[ipc] ${channel}: untrusted sender`)
      return
    }
    fn(event, ...(args as Parameters<SendMap[K]>))
  })
}

let ownKeyFormPending = false

/** The tray's "Use your own API key…": the panel on Answers with the own-key form open. */
export function openOwnKeyForm(windows: WindowManager): void {
  ownKeyFormPending = true
  windows.showPanel("answers")
  windows.send("chat", "ownkey:open", undefined)
}

export function registerIpc(deps: IpcDeps): void {
  const { settings, windows, meeting, chat, logger, ownKey, logs, core, capture, vault, setTimer } = deps
  const handle = <K extends InvokeChannel>(channel: K, fn: Handler<K>) => registerHandler(channel, fn, windows)
  const listen = <K extends SendChannel>(channel: K, fn: Listener<K>) => registerListener(channel, fn, windows)

  // Settings
  handle("settings:get", () => settings.view())
  handle("settings:update", (_e, patch) => {
    settings.update(rendererSettingsPatch(patch))
    return settings.view()
  })

  // Windows
  handle("windows:state", () => windows.state())
  handle("windows:hide", (_e, kind) => windows.hide(kind))
  handle("panel:show", (_e, tab) => windows.showPanel(tab))
  handle("panel:toggle", (_e, tab) => windows.togglePanel(tab))
  handle("panel:set-tab", (_e, tab) => windows.setPanelTab(tab))
  handle("panel:layout", (e, input) => {
    const layout = panelLayout(input)
    if (layout && windows.kindOf(e.sender) === "chat") windows.setPanelLayout(layout.expanded, layout.readyHeight)
  })
  handle("windows:fit", (e, size) => {
    const kind = windows.kindOf(e.sender)
    if (kind) windows.fit(kind, size.width, size.height)
  })
  listen("windows:drag", (_e, input) => {
    const step = dragStep(input)
    if (step) windows.drag(step)
  })
  handle("windows:center-toolbar", () => windows.centerMain())
  handle("windows:show-settings", () => windows.showSettings())
  handle("logs:reveal", () => logs.reveal())
  handle("app:log", (_e, entry) => {
    // Renderer-side diagnostics land in the same file, in order.
    logger[entry.level]?.(`ui:${entry.scope}`, entry.message, entry.data)
  })

  // The meeting. A window asks for one and controls it here; where it stands and what is said in it come from the core.
  handle("meeting:start", (_e, input) => {
    const options = meetingOptions(input)
    return options === null ? { ok: false, error: { code: "invalid_params" } } : meeting.start(options)
  })
  handle("meeting:pause", () => meeting.pause())
  handle("meeting:resume", () => meeting.resume())
  handle("meeting:finish", () => meeting.finish())
  handle("meeting:discard", () => meeting.discard())
  meeting.onNotice((notice) => windows.broadcast("meeting:notice", notice))

  // Chat
  handle("chat:history", () => chat.getHistory())
  handle("chat:send", (_e, text) => {
    // Fire and forget: the reply streams back through events.
    void chat.send(text)
  })
  handle("chat:answer", (_e, input) => {
    const heard = heardText(input)
    return heard ? chat.answer(heard) : false
  })
  handle("chat:clear", () => chat.clear())
  handle("chat:screenshot", () => chat.screenshot())

  // Your own API key
  handle("ownkey:models", (_e, input) => ownKey.models(input))
  handle("ownkey:save", async (_e, input) => {
    await ownKey.save(input)
    return settings.view()
  })
  handle("ownkey:pending", () => {
    const pending = ownKeyFormPending
    ownKeyFormPending = false
    return pending
  })
  handle("ownkey:clear", () => {
    ownKey.clear()
    return settings.view()
  })

  // The core. The relay also sends the core's events and each change of its state to every window.
  const relay = relayCore({ core, meeting, windows, setTimer, logger })
  handle("core:call", (_e, method, params) => relay.call(method, params))
  handle("core:state", () => core.status)

  // The audio capture. A window is told where it stands and never starts or stops it.
  handle("capture:state", () => capture.state())
  capture.onStatus(() => windows.broadcast("capture:state", capture.state()))

  // Keys. A window hands one over or has one removed, and is told how that went: no channel answers with a key.
  const keys = vaultRequests(vault)
  handle("vault:set", (_e, input) => keys.set(input))
  handle("vault:remove", (_e, input) => keys.remove(input))

  // Push events from services to every window.
  chat.on("message", (message) => windows.broadcast("chat:message", message))
  // A hands-free answer is useless if the chat window is hidden.
  // Background: never un-hides the app on its own; the answer waits in chat until the user shows it.
  chat.on("auto-answer", () => windows.showPanel("answers", { background: true }))
  chat.on("chunk", (chunk) => windows.send("chat", "chat:chunk", chunk))
  chat.on("busy", (busy) => windows.broadcast("chat:busy", busy))
  chat.on("cleared", () => windows.broadcast("chat:cleared", undefined))
  windows.on("state", (state) => windows.broadcast("windows:state", state))
  settings.onChange(() => windows.broadcast("settings:changed", settings.view()))
  settings.on("conflicts", () => windows.broadcast("settings:changed", settings.view()))
}
