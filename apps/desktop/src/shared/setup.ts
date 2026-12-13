// What the setup guide and the shell say to each other, beside what every window says.

import type { CaptureFailure } from "./capture"
import type { ShellDoctorCodes } from "./doctor"
import type { MicrophoneAccess } from "./types"

/** The steps of the setup guide, in their order. */
export const SETUP_STEPS = ["welcome", "keys", "sound", "sources", "shortcuts", "ready"] as const

/** A step of the setup guide. */
export type SetupStep = (typeof SETUP_STEPS)[number]

/**
 * The pages outside the app that the setup guide opens, each by a name: where a key or a source's credential is made, the
 * panes of System Settings that allow what a meeting needs, and what Kuroko's own pages say of each source.
 */
export const SETUP_LINKS = [
  "openai-keys",
  "anthropic-keys",
  "assemblyai-keys",
  "deepgram-keys",
  "slack-app",
  "github-token",
  "linear-keys",
  "notion-tokens",
  "notion-connections",
  "google-client",
  "google-apis",
  "microphone-settings",
  "audio-settings",
  "about-slack",
  "about-github",
  "about-linear",
  "about-notion",
  "about-google",
  "about-folders"
] as const

/** A page the setup guide opens. A window names one of these, and never an address. */
export type SetupLink = (typeof SETUP_LINKS)[number]

export function isSetupLink(value: unknown): value is SetupLink {
  return SETUP_LINKS.some((link) => link === value)
}

/** One of the two things the sound check listens to, as the check has it. */
export interface SoundCheckSource {
  /** `opening` from the check's start until the source runs or could not be opened, and `idle` while no check runs. */
  stage: "idle" | "opening" | "open" | "failed"
  /** Why the source could not be opened; null unless it failed. */
  failure: CaptureFailure | null
  /** How loud its last tenth of a second was, from 0 for silence to 1 for full scale. */
  level: number
  /** Whether it has had any sound since the check started: kept once the check has ended. */
  heard: boolean
  /** Whether it sent nothing but digital silence for ten seconds and has had no sound at all: kept once the check has ended. */
  silent: boolean
}

/** Where the sound check stands: a capture of the microphone and of system audio whose audio goes nowhere. */
export interface SoundCheckState {
  running: boolean
  microphone: SoundCheckSource
  system: SoundCheckSource
}

/** The answer to a sound check being started or stopped: done, or that a meeting has the audio. */
export type SoundCheckReply = { ok: true } | { ok: false; reason: "meeting" }

/** What the shell knows that the setup guide shows. */
export interface SetupFacts {
  /** Whether the guide was finished or skipped: until then it opens by itself when the app starts. */
  finished: boolean
  /** What macOS says of the app's use of the microphone. */
  microphone: MicrophoneAccess
  /** What macOS says of the app's recording of the screen, in the words it has for the microphone. */
  screen: MicrophoneAccess
  /** What the last capture or sound check since the app started observed of system audio. */
  systemAudio: ShellDoctorCodes["system_audio"]
}
