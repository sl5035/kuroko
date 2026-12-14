// Types shared by the Electron main process and the renderer.

/** The toolbar, the attached panel (answers + live transcript), the settings window and the setup guide. */
export type WindowKind = "main" | "chat" | "settings" | "setup"

/** Tabs of the attached panel (window kind "chat"). */
export type PanelTab = "answers" | "transcript"

/**
 * "microphone" also covers virtual devices (BlackHole) picked by id.
 * "system" is what the user hears (the other side of the call). "both" mixes the two.
 */
export type AudioSource = "microphone" | "system" | "both"

export const AUDIO_SOURCE_LABELS: Record<AudioSource, string> = {
  both: "Microphone + system audio",
  system: "System audio only",
  microphone: "Microphone only"
}

export function isAudioSource(value: unknown): value is AudioSource {
  return typeof value === "string" && Object.hasOwn(AUDIO_SOURCE_LABELS, value)
}

export type ShortcutAction =
  "showToolbar" | "toggleAll" | "listen" | "chat" | "screenshot" | "moveLeft" | "moveRight" | "moveUp" | "moveDown"

export type Shortcuts = Record<ShortcutAction, string>

/** No keys: a global shortcut takes its key from every other app while Kuroko runs, so only the user binds one. */
export const DEFAULT_SHORTCUTS: Shortcuts = {
  showToolbar: "",
  toggleAll: "",
  listen: "",
  chat: "",
  screenshot: "",
  moveLeft: "",
  moveRight: "",
  moveUp: "",
  moveDown: ""
}

export interface Settings {
  audioSource: AudioSource
  /** Input device id for "microphone"; empty = system default. */
  audioDeviceId: string
  stealth: boolean
  autoLaunch: boolean
  shortcuts: Shortcuts
  /** Whether the setup guide was finished or skipped: until then it opens by itself when the app starts. */
  setupFinished: boolean
}

/** The settings every window may change: what to listen to, and the microphone. */
export type WindowSettings = Pick<Settings, "audioSource" | "audioDeviceId">

/**
 * What a window may ask to change of the shell's settings: any window what to listen to and the microphone; the settings
 * window, which only the user opens, also hiding from capture, starting at login and the shortcuts; the setup guide the shortcuts.
 */
export interface SettingsPatch {
  audioSource?: AudioSource
  audioDeviceId?: string
  stealth?: boolean
  autoLaunch?: boolean
  /** The shortcuts to change, by action; the others keep their keys. */
  shortcuts?: Partial<Shortcuts>
}

/** What macOS says of the app's login item; `not-packaged` for a run from the source tree, which never asks it. */
export type LoginItemState = "enabled" | "not-registered" | "requires-approval" | "not-found" | "not-packaged"

/** What macOS says of the app's use of the microphone. */
export type MicrophoneAccess = "granted" | "not-determined" | "denied" | "restricted" | "unknown"

/** How a microphone connects, as far as the end of its name says. */
export type MicrophoneTransport = "built-in" | "bluetooth" | "other"

/** A microphone as the settings window is shown it. */
export interface Microphone {
  /** Its id on the capture page, which a capture is started with. */
  id: string
  /** Its name as macOS gives it, without how it connects. */
  name: string
  transport: MicrophoneTransport
  /** Whether it is the Mac's default input now. */
  isDefault: boolean
}

/**
 * The microphones a capture window listed, with what macOS says of access, and whether the names were hidden from it, which
 * leaves out every microphone it could not name; or, when no list came, what macOS says alone.
 */
export type MicrophonesReply =
  { ok: true; access: MicrophoneAccess; microphones: Microphone[]; namesHidden: boolean } | { ok: false; access: MicrophoneAccess }

export const DEFAULT_SETTINGS: Settings = {
  audioSource: "both",
  audioDeviceId: "",
  stealth: true,
  autoLaunch: false,
  shortcuts: DEFAULT_SHORTCUTS,
  setupFinished: false
}

/** Settings as a window sees them. */
export interface SettingsView extends Settings {
  /** Shortcuts that could not be registered because another app owns them. */
  shortcutConflicts: ShortcutAction[]
}

/**
 * Who said it, from the audio channel: "you" is the microphone, "them" is system audio
 * (the other side of the call). Known when the two are transcribed separately.
 */
export type Channel = "you" | "them"

/** A section of the settings window that a window can ask for by name: where a key is added. */
export type SettingsSectionName = "keys"

export interface WindowsState {
  /** The attached panel is visible. */
  chat: boolean
  panelTab: PanelTab
  /** The section the settings window was last asked to show, which its page opens on; null when it was asked for none. */
  settingsSection: SettingsSectionName | null
}

/**
 * How the core is doing: `starting` until it answers on its socket, `ready` while it does, `restarting` while a
 * process that went is waited to be started again, `failed` once that is given up, `stopped` otherwise.
 */
export type CoreState = "starting" | "ready" | "restarting" | "failed" | "stopped"

/** Why the core came to the state it is in. */
export type CoreStateReason =
  | "start_requested"
  | "connected"
  | "connection_lost"
  | "process_exited"
  | "start_timed_out"
  | "spawn_failed"
  | "restart_due"
  | "too_many_exits"
  | "stop_requested"

/** How the core is doing and why, as a window is told it. The reason is null for a core that was never started. */
export interface CoreStatus {
  state: CoreState
  reason: CoreStateReason | null
}

/** One step of dragging the toolbar (and the panel with it): offsets are from where the pointer went down. */
export type DragStep = { phase: "start" } | { phase: "move"; dx: number; dy: number } | { phase: "end" }
