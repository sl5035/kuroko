// Types shared by the Electron main process and the renderer.

/** The toolbar, the attached panel (answers + live transcript) and the settings window. */
export type WindowKind = "main" | "chat" | "settings"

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

/** Whether what is heard in the meeting is answered unasked: never, or when it is a question. */
export type AutoAnswerMode = "off" | "questions"

export function isAutoAnswerMode(value: unknown): value is AutoAnswerMode {
  return value === "off" || value === "questions"
}

/** How every answer is laid out: readable at a glance while speaking. */
export const ANSWER_FORMAT =
  "Lay out every answer to be read at a glance while speaking: first the answer itself as one bold sentence, then 2 to 4 catch points as bullets the user can expand on out loud, each a fragment of 3 to 8 words, not a sentence. No headings."

export const ANSWER_LENGTH = "Usually stop after the catch points; add code or a few steps after them only when the question needs it."

/** Kuroko is English only. */
export const ANSWER_LANGUAGE = "Respond in English."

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
  autoAnswer: AutoAnswerMode
  // The next three have no control yet. Each keeps its default (hidden from screen capture, not started at
  // login, no key bound) until a settings window can change it.
  stealth: boolean
  autoLaunch: boolean
  shortcuts: Shortcuts
  /** The user's own OpenAI-compatible endpoint, where every AI request goes; null until the user sets one. */
  ownKey: OwnKey | null
}

/** The settings a window has a control for: what to listen to, the microphone, and answering questions heard. */
export type WindowSettings = Pick<Settings, "audioSource" | "audioDeviceId" | "autoAnswer">

export interface OwnKey {
  /** Base URL of an OpenAI-compatible API, e.g. https://api.openai.com/v1. */
  baseUrl: string
  model: string
  /** Encrypted with the OS keychain; saving a key requires a secure keychain. Empty for local endpoints without keys. */
  key: string
}

/** What the renderer sees: never the key itself, only whether one is saved. */
export interface OwnKeyView {
  baseUrl: string
  model: string
  hasKey: boolean
}

/** What the own-key form sends. An empty key keeps the saved one (editing only the model), or means none (Ollama). */
export interface OwnKeyInput {
  baseUrl: string
  key: string
  model?: string
}

/** One-click endpoints in the own-key form. Ollama runs models on this computer and needs no key. */
export const OWN_KEY_PRESETS = [
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "Ollama", baseUrl: "http://localhost:11434/v1" }
] as const

/** What the assistant is and how it answers; every request to the model starts with it. */
export const ANSWER_INSTRUCTIONS = `You are a real-time assistant for meetings and interviews. Give the actual answer to what was asked, the way a knowledgeable person would say it out loud.

- Answer the question itself. Never coach or describe how to answer.
- If the question is about the user, answer in the first person as the user, from their background and what they said earlier. Put a short [placeholder] for a personal detail you don't know.
- No preamble, filler or closing question. Spoken language with contractions.
- For code, give the code with brief comments.
- If the question is ambiguous, answer the most likely meaning.`

export const DEFAULT_SETTINGS: Settings = {
  audioSource: "both",
  audioDeviceId: "",
  // Off until the user turns it on; it needs the user's own key (autoAnswerAllowed).
  autoAnswer: "off",
  stealth: true,
  autoLaunch: false,
  shortcuts: DEFAULT_SHORTCUTS,
  ownKey: null
}

/** Settings as a window sees them: whether a key is saved in place of the key. */
export interface SettingsView extends Omit<Settings, "ownKey"> {
  ownKey: OwnKeyView | null
  /** Shortcuts that could not be registered because another app owns them. */
  shortcutConflicts: ShortcutAction[]
}

export type SessionStatus = "idle" | "connecting" | "recording" | "paused"

export interface SessionState {
  status: SessionStatus
  startedAt: number | null
  /** Non-fatal problem worth showing (connection lost, reconnecting...). */
  notice: string | null
  /** True when the transcription socket is open. */
  connected: boolean
  audioSource: AudioSource
  audioDeviceId: string
}

/**
 * Who said it, from the audio channel: "you" is the microphone, "them" is system audio
 * (the other side of the call). Known when the two are transcribed separately.
 */
export type Channel = "you" | "them"

export interface TranscriptSegment {
  text: string
  timestamp: number
  /** Diarized speaker index (0-based) when known. */
  speaker: number | null
  channel?: Channel | null
}

export interface TranscriptEvent {
  text: string
  isFinal: boolean
  /** The engine detected the end of an utterance (a pause). */
  speechFinal: boolean
  speaker: number | null
  channel?: Channel | null
  /** Finals only, when the engine reports it: when the text last changed (Date.now()), i.e. the last word was recognized. */
  heardAt?: number
  /** Finals from the session: when the line ended, so a line shown late still goes in where it was said. */
  at?: number
}

/** One finished utterance, the unit hands-free answering works on. */
export interface Utterance {
  text: string
  speaker: number | null
  channel?: Channel | null
  timestamp: number
  /** When its last word was recognized, if the engine reported it; for the latency log. */
  heardAt?: number
}

export type ChatRole = "user" | "assistant"
/** "auto" marks turns produced by hands-free answering (the question heard, then the reply). */
export type ChatKind = "text" | "screenshot" | "error" | "auto"

export interface ChatMessage {
  id: string
  role: ChatRole
  kind: ChatKind
  text: string
  timestamp: number
}

export interface ChatChunk {
  id: string
  text: string
}

/** A finished session, as it is saved to its text file. */
export interface Meeting {
  title: string
  startTime: number
  /** Milliseconds. */
  duration: number
  transcript: TranscriptSegment[]
  fullTranscriptText: string
}

/** Hands-free answering needs answers to work at all, and they need the user's own key. */
export function autoAnswerAllowed(settings: { ownKey: OwnKey | OwnKeyView | null } | null): boolean {
  return Boolean(settings?.ownKey)
}

export interface WindowsState {
  /** The attached panel is visible. */
  chat: boolean
  panelTab: PanelTab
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

export function speakerLabel(speaker: number | null): string {
  return speaker === null ? "" : `Speaker ${speaker + 1}`
}

export const CHANNEL_LABELS: Record<Channel, string> = { you: "You", them: "Them" }

/** Label for a transcript line: You / Them when the channel is known, else the diarized speaker. */
export function segmentLabel(s: { speaker: number | null; channel?: Channel | null }): string {
  return s.channel ? CHANNEL_LABELS[s.channel] : speakerLabel(s.speaker)
}
