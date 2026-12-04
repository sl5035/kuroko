import type { DragStep, Settings } from "../../shared/types"

/** Only an owned top-level renderer may invoke privileged main-process handlers. */
export function trustedFrame(owned: boolean, senderFrame: unknown, mainFrame: unknown): boolean {
  return owned && Boolean(senderFrame) && senderFrame === mainFrame
}

const EDITABLE = new Set([
  "outputLanguage", "audioLanguage", "audioSource", "transcriptionEngine", "audioDeviceId",
  "autoAnswer", "answerLength", "suggestions", "stealth", "autoLaunch", "prompts", "activePromptId", "shortcuts"
])

/** Account identity and credentials can only change through their dedicated main-process flows. */
export function rendererSettingsPatch(input: unknown): Partial<Settings> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid settings update")
  const entries = Object.entries(input).filter(([key]) => EDITABLE.has(key))
  for (const [key, value] of entries) {
    if (["autoLaunch", "stealth", "suggestions"].includes(key) && typeof value !== "boolean") {
      throw new Error(`Invalid ${key}: expected a boolean`)
    }
  }
  return Object.fromEntries(entries) as Partial<Settings>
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
