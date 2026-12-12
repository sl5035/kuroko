import { METHODS } from "@kuroko/protocol"
import type { InvokeChannel, MeetingStartOptions } from "../../shared/ipc"
import { isSetupLink, type SetupLink } from "../../shared/setup"
import { isShortcut } from "../../shared/shortcuts"
import {
  DEFAULT_SHORTCUTS,
  isAudioSource,
  type DragStep,
  type SettingsPatch,
  type SettingsSectionName,
  type WindowKind,
  type WindowSettings
} from "../../shared/types"
import type { SourceRef } from "../answers/sources"

/** Only an owned top-level renderer may invoke privileged main-process handlers. */
export function trustedFrame(owned: boolean, senderFrame: unknown, mainFrame: unknown): boolean {
  return owned && Boolean(senderFrame) && senderFrame === mainFrame
}

/** Chromium's device ids are 64 characters long, so a much longer text is not one. */
const DEVICE_ID_MAX = 256

/** The check a setting's value must pass to be saved, and what it is expected to be. */
interface ValueCheck {
  valid: (value: unknown) => boolean
  expected: string
}

const ON_OR_OFF: ValueCheck = { valid: (value) => typeof value === "boolean", expected: "true or false" }

// Each action's keys in the form the recorder writes, or "" for none: a window sends no other form, whatever a hand-edited
// file holds.
const SHORTCUTS_BY_ACTION: ValueCheck = {
  valid: (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([action, keys]) => Object.hasOwn(DEFAULT_SHORTCUTS, action) && typeof keys === "string" && (keys === "" || isShortcut(keys))
    ),
  expected: "each a shortcut's keys or nothing, by action"
}

/** The settings every window may change, each with the check its value must pass. */
const EDITABLE: Record<keyof WindowSettings, ValueCheck> = {
  audioSource: { valid: isAudioSource, expected: "microphone, system or both" },
  audioDeviceId: {
    valid: (value) => typeof value === "string" && value.length <= DEVICE_ID_MAX,
    expected: `a device id of at most ${DEVICE_ID_MAX} characters`
  }
}

// The settings window alone may also change these: only the user opens it, and it shows no model's output.
const EDITABLE_IN_SETTINGS: Record<keyof SettingsPatch, ValueCheck> = {
  ...EDITABLE,
  stealth: ON_OR_OFF,
  autoLaunch: ON_OR_OFF,
  shortcuts: SHORTCUTS_BY_ACTION
}

// The setup guide shows no model's output either, and has a step that sets the shortcuts.
const EDITABLE_IN_SETUP: Record<string, ValueCheck> = { ...EDITABLE, shortcuts: SHORTCUTS_BY_ACTION }

/** What a window of each kind may change: the toolbar and the panel what every window may. */
const EDITABLE_BY_WINDOW: Readonly<Partial<Record<WindowKind, Record<string, ValueCheck>>>> = {
  settings: EDITABLE_IN_SETTINGS,
  setup: EDITABLE_IN_SETUP
}

/**
 * What a window asks to change, reduced to what its kind may change: SettingsPatch. Any other key is dropped; a value that
 * fails its check is an error.
 */
export function rendererSettingsPatch(input: unknown, sender: WindowKind | null): SettingsPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid settings update")
  const editable: Record<string, ValueCheck> = (sender && EDITABLE_BY_WINDOW[sender]) ?? EDITABLE
  const entries = Object.entries(input).filter(([key, value]) => Object.hasOwn(editable, key) && value !== undefined)
  for (const [key, value] of entries) {
    const { valid, expected } = editable[key]
    if (!valid(value)) throw new Error(`Invalid ${key}: expected ${expected}`)
  }
  return Object.fromEntries(entries) as SettingsPatch
}

/** Throws for a request of a channel that answers the settings window alone, from any other sender. */
export function settingsWindowOnly(sender: WindowKind | null, channel: InvokeChannel): void {
  if (sender !== "settings") throw new Error(`${channel} answers the settings window alone`)
}

/** Throws for a request of a channel that answers the setup guide alone, from any other sender. */
export function setupWindowOnly(sender: WindowKind | null, channel: InvokeChannel): void {
  if (sender !== "setup") throw new Error(`${channel} answers the setup guide alone`)
}

/**
 * Throws for a request of a channel that answers the two windows a press of the user's is made in, the settings window and
 * the setup guide, from any other sender: neither shows a model's output.
 */
export function userWindowOnly(sender: WindowKind | null, channel: InvokeChannel): void {
  if (sender !== "settings" && sender !== "setup") throw new Error(`${channel} answers the settings window and the setup guide alone`)
}

// The protocol's own schema of the calendar event a start names: what a window sends is held to what the core would take.
const START_EVENT_SCHEMA = METHODS["session.start"].params.shape.event.unwrap()

/** What a window asks a meeting to be started with, or null when it is not that. Any other key is dropped. */
export function meetingOptions(input: unknown): MeetingStartOptions | null {
  if (typeof input !== "object" || input === null || !("keep" in input) || typeof input.keep !== "boolean") return null
  if (!("event" in input) || input.event === undefined) return { keep: input.keep }
  const event = START_EVENT_SCHEMA.safeParse(input.event)
  return event.success ? { keep: input.keep, event: event.data } : null
}

// The protocol's own schema of a question: what a window sends is held to what the core would take. The core takes a
// call without one, for a question heard in a meeting; of the screen a question is always asked in words.
const QUESTION_SCHEMA = METHODS["answer.ask"].params.shape.question.unwrap()

/** A question a window sends to be asked about the screen, or null when the core would not take it as one. */
export function questionAsked(input: unknown): string | null {
  const question = QUESTION_SCHEMA.safeParse(input)
  return question.success ? question.data : null
}

/** The citation a window asks to have opened, or null when it is not one: an answer's id, and a source's number. */
export function sourceRef(input: unknown): SourceRef | null {
  if (!input || typeof input !== "object") return null
  const { answerId, n } = input as Record<string, unknown>
  return typeof answerId === "string" && typeof n === "number" && Number.isInteger(n) && n > 0 ? { answerId, n } : null
}

/** The section a window asks the settings window to be shown on, or null when it names none that can be asked for. */
export function settingsSection(input: unknown): SettingsSectionName | null {
  return input === "keys" ? input : null
}

/** The page the setup guide asks to have opened, or null when it names none of the shell's list. */
export function setupLink(input: unknown): SetupLink | null {
  return isSetupLink(input) ? input : null
}

/** The panel's layout report, or null when malformed. The composer's height is rounded up and kept within reason. */
export function panelLayout(input: unknown): { expanded: boolean; readyHeight: number } | null {
  if (!input || typeof input !== "object") return null
  const { expanded, readyHeight } = input as Record<string, unknown>
  if (typeof expanded !== "boolean" || typeof readyHeight !== "number" || !Number.isFinite(readyHeight)) return null
  return readyHeight >= 40 && readyHeight <= 800 ? { expanded, readyHeight: Math.ceil(readyHeight) } : null
}

/** A drag step from a window, or null when it is malformed. Offsets beyond any screen are refused. */
export function dragStep(input: unknown): DragStep | null {
  if (!input || typeof input !== "object") return null
  const { phase, dx, dy } = input as Record<string, unknown>
  if (phase === "start" || phase === "end") return { phase }
  const offset = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 20_000
  return phase === "move" && offset(dx) && offset(dy) ? { phase, dx, dy } : null
}
