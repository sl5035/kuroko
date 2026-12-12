// Single source of truth for IPC channel names and their signatures.
// The preload only forwards channels listed here; the renderer gets full typing.

import type {
  DoctorCheck,
  ErrorCode,
  EventName,
  EventParams,
  EVENTS,
  MethodName,
  MethodParams,
  MethodResult,
  METHODS,
  SecretName,
  SourceName,
  SourceSecretSlot
} from "@kuroko/protocol"
import type { CaptureState } from "./capture"
import type { MeetingNotice } from "./meeting"
import type { SetupFacts, SetupLink, SoundCheckReply, SoundCheckState } from "./setup"
import type {
  CoreStatus,
  LoginItemState,
  MicrophoneAccess,
  MicrophonesReply,
  SettingsPatch,
  SettingsSectionName,
  SettingsView,
  WindowKind,
  WindowsState,
  PanelTab,
  DragStep
} from "./types"

/** The methods of the core's that a window may call: the ones the protocol marks for windows. */
export type WindowMethod = { [M in MethodName]: (typeof METHODS)[M]["window"] extends true ? M : never }[MethodName]

/** The events of the core's that a window may hear: the ones the protocol marks for windows. */
export type WindowEvent = { [E in EventName]: (typeof EVENTS)[E]["window"] extends true ? E : never }[EventName]

/** What a window is told of a call that failed: the protocol's code for it, and the key of the words to show if the core gave one. */
export interface CoreFailure {
  code: ErrorCode
  messageKey?: string
}

/** The answer to a call. A failure is a value as well: an error thrown across the bridge would keep only its message. */
export type CoreCallReply<M extends WindowMethod = WindowMethod> = { ok: true; result: MethodResult<M> } | { ok: false; error: CoreFailure }

/**
 * The answer to a control of the meeting: done, or the core's code for why not, with `unavailable` while the core is
 * away. Where the meeting then stands is what the core says of its session, on `core:event`.
 */
export type MeetingReply = { ok: true } | { ok: false; error: CoreFailure }

/** A calendar event as the core names it. */
export type CalendarEventRef = NonNullable<MethodParams<"calendar.match">["event"]>

/** What a window asks a meeting to be started with. */
export interface MeetingStartOptions {
  /** False for a meeting that is used live and erased when it ends. */
  keep: boolean
  /** The calendar event whose cue the user clicked; left out of any other start. */
  event?: CalendarEventRef
}

/** The answer to a key being saved or removed: done, or what went wrong, in words for the user. It never holds a key. */
export type VaultReply = { ok: true } | { ok: false; message: string }

/** What a diagnostics export came to: the zip's name, or why there is none, in words for the user. */
export type DiagnosticsExportReply = { ok: true; name: string } | { ok: false; message: string }

/**
 * The answer to a question about the screen: the id its answer has at the core, whose events a window then follows.
 * A screen that could not be captured is said in words for the user, and nothing was asked then. A question the core
 * did not take is answered with the core's code.
 */
export type ScreenAskReply = { ok: true; answerId: string } | { ok: false; message: string } | { ok: false; error: CoreFailure }

/** A credential as a window hands it to the shell: one secret for each slot of the source, by slot. */
export type SourceSecrets = Partial<Record<SourceSecretSlot, string>>

/**
 * The answer to a source being connected: the id of the account the core made for it, or why there is none. A credential
 * the vault could not seal is said in words for the user, and no account is left then. It never holds a credential.
 */
export type SourceConnectReply =
  | {
      ok: true
      accountId: string
      /** The shell's words for what the user should know of the account made: that FileVault is off, or not known to be on. */
      notice?: string
    }
  | { ok: false; message: string }
  | { ok: false; error: CoreFailure }

/** Why a sign-in with Google ended with no account made, as a code the window has words for. Nothing Google said is in it. */
export type GoogleSignInFailure =
  "cancelled" | "timed_out" | "state_mismatch" | "issuer_mismatch" | "refused" | "no_calendar" | "unavailable" | "bad_response"

/**
 * As a source's connection is answered, with the shell's notice where FileVault is not known to be on and `granted` where it failed
 * after Google made its grant, or why the sign-in ended before any account was made. It never holds a token.
 */
export type GoogleConnectReply =
  SourceConnectReply | (Extract<SourceConnectReply, { ok: false }> & { granted: true }) | { ok: false; signIn: GoogleSignInFailure }

/** The answer to a folder being added: what connecting it answered, or that its dialog was cancelled and the core was asked nothing. */
export type SourceFolderReply = SourceConnectReply | { ok: false; cancelled: true }

/**
 * The answer to a credential handed over in place of an account's own. `inUse: false`: a core that started meanwhile may hold
 * the old one. `saved: false`: the vault lacks it, for the reason in `message`. `refused`: the core checked it and kept the old one.
 */
export type SourceCredentialReply =
  | { ok: true; saved: true; inUse: boolean }
  | { ok: true; saved: false; message: string }
  | { ok: false; refused: string }
  | { ok: false; message: string }
  | { ok: false; error: CoreFailure }

/**
 * The answer to an account's removal: done once the core removed it, or the core's code for why not. Its credential is dropped from the
 * vault then, or at a later look where the vault's file could not be read or written.
 */
export type SourceRemoveReply = { ok: true } | { ok: false; error: CoreFailure }

/** One of the core's events, as the shell passes it on to the windows. */
export type CoreEvent = { [E in WindowEvent]: { event: E; params: EventParams<E> } }[WindowEvent]

/** Renderer -> main request/response. */
export interface InvokeMap {
  "settings:get": () => SettingsView
  /** Changes what the sender may change (SettingsPatch), and drops the rest of what it sends. */
  "settings:update": (patch: SettingsPatch) => SettingsView
  /** What macOS says of the app's login item now. */
  "login:state": () => LoginItemState
  /** The microphones by name, read by a capture window that is never shown. The settings window alone is answered. */
  "microphones:list": () => MicrophonesReply
  /**
   * Has macOS ask the user for the microphone, which it does once, and answers with what macOS then says. The settings window
   * and the setup guide alone are answered.
   */
  "microphones:allow": () => MicrophoneAccess
  /**
   * Whether a window is recording a shortcut: every global shortcut is held back meanwhile. The settings window and the setup
   * guide alone are heard.
   */
  "shortcuts:record": (recording: boolean) => void

  "windows:state": () => WindowsState
  "windows:hide": (kind: WindowKind) => void
  /** Show the panel on a tab; toggle hides it when it is already showing that tab. */
  "panel:show": (tab: PanelTab) => void
  "panel:toggle": (tab: PanelTab) => void
  /** The user switched tabs inside the panel. */
  "panel:set-tab": (tab: PanelTab) => void
  /** The panel has something to show (expanded), and how tall its composer alone is, margins included. */
  "panel:layout": (layout: { expanded: boolean; readyHeight: number }) => void
  /** Resize the calling window to fit its content. */
  "windows:fit": (size: { width: number; height: number }) => void
  /** Put the toolbar back at the top centre of the screen the pointer is on. */
  "windows:center-toolbar": () => void
  /** Open the settings window, or bring it forward when it is already open: on a section, when one is named. */
  "windows:show-settings": (section?: SettingsSectionName) => void
  /** Open the setup guide, or bring it forward when it is already open. The settings window alone is answered. */
  "windows:show-setup": () => void
  /** What the shell knows that the setup guide shows, read afresh. The setup guide alone is answered. */
  "setup:facts": () => SetupFacts
  /** Records that the guide was finished or skipped, so that it opens by itself no more, and closes it. The setup guide alone is heard. */
  "setup:finish": () => void
  /**
   * Opens a page the guide names in the system browser, or a pane of System Settings, and answers whether it did. A window
   * names a page of the shell's own list and never an address. The setup guide alone is answered.
   */
  "setup:open": (link: SetupLink) => boolean
  /**
   * Starts the sound check, a capture of the microphone and of system audio whose audio goes nowhere, or stops it. The setup
   * guide alone is answered.
   */
  "setup:sound-check": (on: boolean) => SoundCheckReply
  /**
   * Has macOS ask the user for the screen, which it does once, and answers with what macOS then says. The setup guide alone
   * is answered.
   */
  "setup:allow-screen": () => MicrophoneAccess
  /** Show the log folder in the file manager. */
  "logs:reveal": () => void
  /** The shell's own checks, none of which asks any host. The settings window alone is answered. */
  "doctor:shell": () => DoctorCheck[]
  /**
   * Writes a diagnostics export into the data folder and shows it in Finder. Nothing is sent anywhere. The settings window
   * alone is answered.
   */
  "diagnostics:export": () => DiagnosticsExportReply
  /** Write a renderer diagnostic into the app log. */
  "app:log": (entry: { level: "debug" | "info" | "warn" | "error"; scope: string; message: string; data?: unknown }) => void

  /** Starts a meeting in the core, and the capture once the core has accepted it. */
  "meeting:start": (options: MeetingStartOptions) => MeetingReply
  "meeting:pause": () => MeetingReply
  "meeting:resume": () => MeetingReply
  /** Ends the meeting once its last words are stored. While the core is away it ends in the shell, with the lines it had. */
  "meeting:finish": () => MeetingReply
  /** Ends the meeting and erases it. */
  "meeting:discard": () => MeetingReply

  /**
   * The ids of the answers the app asked for in this run, oldest first, the last hundred at the most. A window that
   * is made again reads each of them from the core (`answer.get`): the shell keeps the ids in memory and no answer.
   */
  "answers:ids": () => string[]
  /** Captures the screen and asks the core the question about it, with the picture as the question's image. */
  "answers:ask-screen": (question: string) => ScreenAskReply
  /**
   * What came of each question about the screen that the shell asked by itself, for a shortcut, and that no window took
   * yet: the oldest first, each handed over once. The panel asks when its page is made, and when it is told that one waits.
   */
  "answers:screen-replies": () => ScreenAskReply[]
  /**
   * Opens the source an answer cites in the system browser, and answers whether it did. A window names the answer
   * and the source's number, never an address: the shell opens only one the core sent, and only over http or https.
   */
  "answers:open-source": (citation: { answerId: string; n: number }) => boolean

  /**
   * Calls a method of the core's. The shell passes on only a method the protocol marks for windows, and only with
   * parameters that match its schema. `api.core.call` makes this request with the types of the method it names.
   */
  "core:call": (method: WindowMethod, params: unknown) => CoreCallReply
  /** How the core is doing now, and why. */
  "core:state": () => CoreStatus

  /** Where the audio capture stands, and what each channel has passed on. No window starts or stops a capture. */
  "capture:state": () => CaptureState

  /**
   * Seals a key in the vault and hands it to the core. A key travels this one way: no channel answers with one, and
   * which keys exist a window asks the core (`secrets.status`).
   */
  "vault:set": (key: { name: SecretName; value: string }) => VaultReply
  /** Removes a key from the vault and has the core forget it. */
  "vault:remove": (key: { name: SecretName }) => VaultReply

  /**
   * Connects an account of a source: the core makes the account, and the shell seals its credential and hands it over.
   * `secrets` holds one for each slot of the source. The window then asks the core to check it (`sources.check`).
   */
  "sources:connect": (request: { source: SourceName; label?: string; secrets: SourceSecrets }) => SourceConnectReply
  /**
   * Connects a folder chosen in the shell's own dialog, which opens over the window that asked: a window never names a path. The
   * account is called `label`, or after the folder when none is sent, and has no credential. The window then asks `sources.check`.
   */
  "sources:add-folder": (request: { label?: string }) => SourceFolderReply
  /** Hands over a credential in place of an account's own. It is answered once the core uses it or has refused it. */
  "sources:replace-credential": (request: { accountId: string; secrets: SourceSecrets }) => SourceCredentialReply
  /** Removes an account, everything read through it, and its credential. */
  "sources:remove": (request: { accountId: string }) => SourceRemoveReply

  /**
   * Signs in to Google in the system browser with the client the window names, and connects the account of the grant as
   * sources:connect does, with its notice. The window sends the client's id and secret, and no token of the grant reaches it.
   */
  "google:connect": (request: { clientId: string; clientSecret: string }) => GoogleConnectReply
}

/** Renderer -> main one-way messages, for input too frequent to wait on a reply. */
export interface SendMap {
  /** Dragging the toolbar or the panel's header: the toolbar moves and the panel follows in the same step. */
  "windows:drag": (step: DragStep) => void
}

/** Main -> renderer push events. */
export interface EventMap {
  /** What the shell itself says of a meeting: of its capture, and of a core that went away in it. */
  "meeting:notice": MeetingNotice
  "windows:state": WindowsState
  "panel:tab": PanelTab
  "settings:changed": SettingsView
  /** The section the settings window is to show: a window asked for the settings on it while they were open. */
  "windows:settings-section": SettingsSectionName
  /** Where the sound check stands, at each change of it and ten times a second while it hears. The setup guide alone is told. */
  "setup:sound": SoundCheckState
  /** Something came of a question about the screen that the shell asked by itself, and waits to be taken. The panel alone is told. */
  "answers:screen": undefined
  /** The user asked to type: put the cursor in the answer box. */
  "panel:focus-input": undefined
  /** An event of the core's that the protocol marks for windows. */
  "core:event": CoreEvent
  /** How the core is doing and why, at each change. */
  "core:state": CoreStatus
  /** Where the audio capture stands, each time it or one of its sources says something of itself. */
  "capture:state": CaptureState
}

export type InvokeChannel = keyof InvokeMap
export type SendChannel = keyof SendMap
export type EventChannel = keyof EventMap

export const INVOKE_CHANNELS: InvokeChannel[] = [
  "settings:get",
  "settings:update",
  "login:state",
  "microphones:list",
  "microphones:allow",
  "shortcuts:record",
  "windows:state",
  "windows:hide",
  "panel:show",
  "panel:toggle",
  "panel:set-tab",
  "panel:layout",
  "windows:fit",
  "windows:center-toolbar",
  "windows:show-settings",
  "windows:show-setup",
  "setup:facts",
  "setup:finish",
  "setup:open",
  "setup:sound-check",
  "setup:allow-screen",
  "logs:reveal",
  "doctor:shell",
  "diagnostics:export",
  "app:log",
  "meeting:start",
  "meeting:pause",
  "meeting:resume",
  "meeting:finish",
  "meeting:discard",
  "answers:ids",
  "answers:ask-screen",
  "answers:screen-replies",
  "answers:open-source",
  "core:call",
  "core:state",
  "capture:state",
  "vault:set",
  "vault:remove",
  "sources:connect",
  "sources:add-folder",
  "sources:replace-credential",
  "sources:remove",
  "google:connect"
]

export const SEND_CHANNELS: SendChannel[] = ["windows:drag"]

export const EVENT_CHANNELS: EventChannel[] = [
  "meeting:notice",
  "windows:state",
  "panel:tab",
  "settings:changed",
  "windows:settings-section",
  "setup:sound",
  "answers:screen",
  "panel:focus-input",
  "core:event",
  "core:state",
  "capture:state"
]

/**
 * The one channel that carries a port: the shell sends it to the capture window alone, and the preload passes the
 * port into that window's page. Nothing a page can call reaches it.
 */
export const CAPTURE_PORT_CHANNEL = "capture:port"

/** Shape exposed on `window.api` by the preload script. */
export interface RendererApi {
  invoke<K extends InvokeChannel>(channel: K, ...args: Parameters<InvokeMap[K]>): Promise<Awaited<ReturnType<InvokeMap[K]>>>
  send<K extends SendChannel>(channel: K, ...args: Parameters<SendMap[K]>): void
  on<K extends EventChannel>(channel: K, listener: (payload: EventMap[K]) => void): () => void
  core: {
    /** The core:call request, typed by the method it names: the answer holds that method's result. */
    call<M extends WindowMethod>(method: M, params: MethodParams<M>): Promise<CoreCallReply<M>>
  }
}
