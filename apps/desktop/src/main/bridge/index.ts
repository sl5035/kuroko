import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron"
import type { DoctorCheck } from "@kuroko/protocol"
import type { DiagnosticsExportReply, InvokeChannel, InvokeMap, ScreenAskReply, SendChannel, SendMap } from "../../shared/ipc"
import type { SetupFacts, SetupLink } from "../../shared/setup"
import type { MicrophoneAccess, MicrophonesReply } from "../../shared/types"
import type { RunAnswers } from "../answers/runAnswers"
import type { ScreenReplies } from "../answers/screen"
import type { SourceRef } from "../answers/sources"
import type { CaptureManager } from "../capture/manager"
import type { GoogleSignIn } from "../google/signIn"
import type { LoginItem } from "../loginItem"
import type { MeetingController } from "../meeting/controller"
import type { Logger } from "../services/logger"
import type { SettingsStore } from "../services/settings"
import type { SoundCheck } from "../setup/soundCheck"
import type { ShortcutManager } from "../shortcuts"
import type { SourceAccounts } from "../sources/accounts"
import type { Supervisor } from "../supervisor/supervisor"
import type { Vault } from "../vault/vault"
import type { WindowManager } from "../windows/WindowManager"
import type { CoreRelay } from "./core"
import {
  dragStep,
  meetingOptions,
  panelLayout,
  questionAsked,
  rendererSettingsPatch,
  settingsSection,
  settingsWindowOnly,
  setupLink,
  setupWindowOnly,
  sourceRef,
  trustedFrame,
  userWindowOnly
} from "./guard"
import { googleRequests } from "./google"
import { sourceRequests } from "./sources"
import { vaultRequests } from "./vault"

export interface IpcDeps {
  settings: SettingsStore
  windows: WindowManager
  meeting: Pick<MeetingController, "start" | "pause" | "resume" | "finish" | "discard" | "onNotice">
  logger: Logger
  logs: { reveal: () => void }
  core: Pick<Supervisor, "status">
  /** What carries a window's call to the core. It also sends the core's events and each change of its state to every window. */
  relay: Pick<CoreRelay, "call">
  /** The answers of this run of the app. */
  answers: Pick<RunAnswers, "ids">
  /** Captures the screen and asks the core a question about it. */
  askAboutScreen(question: string): Promise<ScreenAskReply>
  /** What came of the questions about the screen that the shell asked by itself, until a window takes it. */
  screenReplies: Pick<ScreenReplies, "take">
  /** Opens the source an answer cites in the system browser, and answers whether it did. */
  openSource(citation: SourceRef): Promise<boolean>
  capture: Pick<CaptureManager<unknown>, "state" | "onStatus">
  vault: Pick<Vault, "set" | "remove">
  /** The accounts of sources: each one of the core's, with the credential the vault holds for it. */
  sources: SourceAccounts
  /** The app's login item: macOS is asked to change it only at a flip of the settings window's switch. */
  loginItem: LoginItem
  /**
   * The microphones by name, which a capture window made for each listing reads and opens none of; and macOS's prompt for the
   * microphone, which it shows once.
   */
  microphones: { list(): Promise<MicrophonesReply>; allow(): Promise<MicrophoneAccess> }
  /** The global shortcuts, held back while the settings window records one. */
  shortcuts: Pick<ShortcutManager, "recording">
  /** The sign-in with Google in the system browser, which connects an account of the grant through the accounts. */
  signInToGoogle: Pick<GoogleSignIn, "connect">
  /** The checks only the shell can make, none of which asks any host. */
  doctor: { shellChecks(): Promise<DoctorCheck[]> }
  /** Writes a diagnostics export into the data folder and shows it in Finder. */
  diagnostics: { export(): Promise<DiagnosticsExportReply> }
  /**
   * What the setup guide alone asks for: what the shell knows of this Mac for it, the note that it was finished, the pages
   * it opens by their names, its sound check, and macOS's prompt for the screen, which it shows once.
   */
  setup: {
    facts(): SetupFacts
    finish(): void
    open(link: SetupLink): Promise<boolean>
    soundCheck: Pick<SoundCheck, "start" | "stop">
    allowScreen(): Promise<MicrophoneAccess>
  }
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

export function registerIpc(deps: IpcDeps): void {
  const {
    settings,
    windows,
    meeting,
    logger,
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
  } = deps
  const handle = <K extends InvokeChannel>(channel: K, fn: Handler<K>) => registerHandler(channel, fn, windows)
  const listen = <K extends SendChannel>(channel: K, fn: Listener<K>) => registerListener(channel, fn, windows)

  // Settings
  handle("settings:get", () => settings.view())
  handle("settings:update", (e, input) => {
    const { shortcuts, ...patch } = rendererSettingsPatch(input, windows.kindOf(e.sender))
    // Asked at every flip, whatever the store holds: a login item removed in System Settings leaves the store as it was.
    if (patch.autoLaunch !== undefined) loginItem.set(patch.autoLaunch)
    // The actions not named keep their keys, even in a form the recorder never writes that a hand-edited file holds.
    settings.update(shortcuts === undefined ? patch : { ...patch, shortcuts: { ...settings.get().shortcuts, ...shortcuts } })
    return settings.view()
  })
  handle("login:state", () => loginItem.state())

  // The microphones. A device's name is told the settings window alone, which only the user opens, and macOS's prompt for the
  // microphone, whose answer stands, comes of a press there or in the setup guide alone.
  handle("microphones:list", (e) => {
    settingsWindowOnly(windows.kindOf(e.sender), "microphones:list")
    return microphones.list()
  })
  handle("microphones:allow", (e) => {
    userWindowOnly(windows.kindOf(e.sender), "microphones:allow")
    return microphones.allow()
  })

  // The global shortcuts, which the settings window and the setup guide alone hold back, while one records a shortcut. The hold
  // also ends with the page, whose own cleanup does not run when the page goes or loads again, and so does the guide's sound check.
  handle("shortcuts:record", (e, recording) => {
    userWindowOnly(windows.kindOf(e.sender), "shortcuts:record")
    if (typeof recording !== "boolean") throw new Error("Invalid recording: expected true or false")
    shortcuts.recording(recording)
  })
  windows.on("created", (kind: string, contents: WebContents) => {
    if (kind !== "settings" && kind !== "setup") return
    const end = (): void => {
      shortcuts.recording(false)
      if (kind === "setup") setup.soundCheck.stop()
    }
    contents.on("destroyed", end)
    contents.on("render-process-gone", end)
    contents.on("did-start-loading", end)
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
  handle("windows:show-settings", (_e, section) => windows.showSettings(settingsSection(section)))

  // The setup guide, which opens with the focus: the settings window's link asks for it, and no window a model's words reach.
  // What it does besides is asked by its own page alone: each is a press of the user's there, and one of them opens the microphone.
  handle("windows:show-setup", (e) => {
    settingsWindowOnly(windows.kindOf(e.sender), "windows:show-setup")
    windows.showSetup()
  })
  handle("setup:facts", (e) => {
    setupWindowOnly(windows.kindOf(e.sender), "setup:facts")
    return setup.facts()
  })
  handle("setup:finish", (e) => {
    setupWindowOnly(windows.kindOf(e.sender), "setup:finish")
    setup.finish()
  })
  handle("setup:open", (e, input) => {
    setupWindowOnly(windows.kindOf(e.sender), "setup:open")
    const link = setupLink(input)
    return link === null ? false : setup.open(link)
  })
  handle("setup:sound-check", (e, on) => {
    setupWindowOnly(windows.kindOf(e.sender), "setup:sound-check")
    if (typeof on !== "boolean") throw new Error("Invalid sound check: expected true or false")
    if (on) return setup.soundCheck.start()
    setup.soundCheck.stop()
    return { ok: true }
  })
  handle("setup:allow-screen", (e) => {
    setupWindowOnly(windows.kindOf(e.sender), "setup:allow-screen")
    return setup.allowScreen()
  })
  handle("logs:reveal", () => logs.reveal())
  // Diagnostics alone lists them, at a press in the window only the user opens: no other window has a use for them.
  handle("doctor:shell", (e) => {
    settingsWindowOnly(windows.kindOf(e.sender), "doctor:shell")
    return doctor.shellChecks()
  })
  // An export brings Finder to the front, so it comes of a press in the window only the user opens.
  handle("diagnostics:export", (e) => {
    settingsWindowOnly(windows.kindOf(e.sender), "diagnostics:export")
    return diagnostics.export()
  })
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

  // Answers. A window asks the core and follows an answer through core:call and core:event: here is what only the
  // shell can do for one. It names an answer by its id and a source by its number, and never an address.
  handle("answers:ids", () => answers.ids())
  handle("answers:ask-screen", (_e, input) => {
    const question = questionAsked(input)
    // Refused before the screen is captured: a picture is taken only for a question that can be asked.
    return question === null ? { ok: false, error: { code: "invalid_params" } } : askAboutScreen(question)
  })
  handle("answers:screen-replies", () => screenReplies.take())
  handle("answers:open-source", (_e, input) => {
    const citation = sourceRef(input)
    return citation === null ? false : openSource(citation)
  })

  // The core.
  handle("core:call", (_e, method, params) => relay.call(method, params))
  handle("core:state", () => core.status)

  // The audio capture. A window is told where it stands and never starts or stops it.
  handle("capture:state", () => capture.state())
  capture.onStatus(() => windows.broadcast("capture:state", capture.state()))

  // Keys. A window hands one over or has one removed, and is told how that went: no channel answers with a key.
  const keys = vaultRequests(vault)
  handle("vault:set", (_e, input) => keys.set(input))
  handle("vault:remove", (_e, input) => keys.remove(input))

  // Sources. An account's credential goes with the account, so a window asks the shell to connect one, to add a folder, to replace a
  // credential and to remove one: no channel answers with a credential. What an account reads, and whether it is read, it asks the core.
  const accounts = sourceRequests(sources)
  handle("sources:connect", (_e, input) => accounts.connect(input))
  // The folder's dialog is a sheet of the window whose page asked, which the sender's check found among the app's.
  handle("sources:add-folder", (e, input) => {
    const kind = windows.kindOf(e.sender)
    const window = kind === null ? null : windows.get(kind)
    return window === null ? { ok: false, error: { code: "unavailable" } } : accounts.addFolder(input, window)
  })
  handle("sources:replace-credential", (_e, input) => accounts.replaceCredential(input))
  handle("sources:remove", (_e, input) => accounts.remove(input))
  // Google's grant is given in the system browser and taken by the shell: a window names the client, and is told how that went.
  const google = googleRequests(signInToGoogle)
  handle("google:connect", (_e, input) => google.connect(input))

  // Push events from services to every window.
  windows.on("state", (state) => windows.broadcast("windows:state", state))
  settings.onChange(() => windows.broadcast("settings:changed", settings.view()))
  settings.on("conflicts", () => windows.broadcast("settings:changed", settings.view()))
}
