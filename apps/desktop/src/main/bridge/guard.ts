import { METHODS } from "@kuroko/protocol"
import { isAudioSource, type DragStep, type SettingsSectionName, type WindowSettings } from "../../shared/types"
import type { SourceRef } from "../answers/sources"

/** Only an owned top-level renderer may invoke privileged main-process handlers. */
export function trustedFrame(owned: boolean, senderFrame: unknown, mainFrame: unknown): boolean {
  return owned && Boolean(senderFrame) && senderFrame === mainFrame
}

/** Chromium's device ids are 64 characters long, so a much longer text is not one. */
const DEVICE_ID_MAX = 256

/** The settings a window has a control for, which are all it may change, each with the check its value must pass. */
const EDITABLE: Record<keyof WindowSettings, { valid: (value: unknown) => boolean; expected: string }> = {
  audioSource: { valid: isAudioSource, expected: "microphone, system or both" },
  audioDeviceId: {
    valid: (value) => typeof value === "string" && value.length <= DEVICE_ID_MAX,
    expected: `a device id of at most ${DEVICE_ID_MAX} characters`
  }
}

/** What a window asks to change, reduced to those settings. Any other key is dropped; a value that fails its check is an error. */
export function rendererSettingsPatch(input: unknown): Partial<WindowSettings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid settings update")
  const entries = Object.entries(input).filter(([key, value]) => Object.hasOwn(EDITABLE, key) && value !== undefined)
  for (const [key, value] of entries) {
    const { valid, expected } = EDITABLE[key as keyof WindowSettings]
    if (!valid(value)) throw new Error(`Invalid ${key}: expected ${expected}`)
  }
  return Object.fromEntries(entries) as Partial<WindowSettings>
}

/** What a window asks a meeting to be started with, or null when it is not that. */
export function meetingOptions(input: unknown): { keep: boolean } | null {
  if (typeof input !== "object" || input === null || !("keep" in input) || typeof input.keep !== "boolean") return null
  return { keep: input.keep }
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
