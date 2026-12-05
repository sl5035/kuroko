import { isAudioSource, isAutoAnswerMode, type DragStep, type WindowSettings } from "../../shared/types"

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
  },
  autoAnswer: { valid: isAutoAnswerMode, expected: "off or questions" }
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

/** Words from the transcript to answer, or null when not text. Any length: the chat service quotes only the end. */
export function heardText(input: unknown): string | null {
  if (typeof input !== "string") return null
  const text = input.trim()
  return text || null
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
