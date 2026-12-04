import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import {
  DEFAULT_PROMPT,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  LANGUAGES,
  LEGACY_DEFAULT_SHORTCUTS,
  RETIRED_DEFAULT_SHORTCUTS,
  LEGACY_DEFAULT_SYSTEM_PROMPTS,
  type Prompt,
  type Settings,
  type SettingsView,
  type ShortcutAction,
  type Shortcuts
} from "../../shared/types"
import type { LanguageCode } from "../../shared/types"
import { resolveLocale } from "../../shared/i18n"

/**
 * Persistent JSON settings. One file, one object, atomic writes.
 */
export class SettingsStore extends EventEmitter {
  private data: Settings
  private shortcutConflicts: ShortcutAction[] = []

  constructor(
    private readonly file: string,
    private readonly meta: { version: string; platform: string; locale?: string } = { version: "0.0.0", platform: process.platform }
  ) {
    super()
    this.data = this.load()
  }

  get(): Settings {
    return { ...this.data, prompts: this.data.prompts.map((p) => ({ ...p })) }
  }

  update(patch: Partial<Settings>): Settings {
    const next = normalize({ ...this.data, ...patch })
    this.data = next
    this.persist()
    this.emit("change", this.get())
    return this.get()
  }

  onChange(listener: (settings: Settings) => void): () => void {
    this.on("change", listener)
    return () => this.off("change", listener)
  }

  /** The interface language: the system language when Meetingly speaks it, else English. */
  uiLocale(): LanguageCode {
    return resolveLocale("auto", this.meta.locale ?? "en")
  }

  activePrompt(): Prompt {
    return this.data.prompts.find((p) => p.id === this.data.activePromptId) ?? this.data.prompts[0] ?? DEFAULT_PROMPT
  }

  /** Recorded by the shortcut manager; not persisted. */
  setShortcutConflicts(actions: ShortcutAction[]): void {
    this.shortcutConflicts = actions
    this.emit("conflicts", actions)
  }

  view(): SettingsView {
    const settings = this.get()
    return {
      ...settings,
      // The API key never leaves the main process.
      ownKey: settings.ownKey ? { baseUrl: settings.ownKey.baseUrl, model: settings.ownKey.model, hasKey: Boolean(settings.ownKey.key) } : null,
      version: this.meta.version,
      platform: this.meta.platform,
      uiLocale: this.uiLocale(),
      shortcutConflicts: [...this.shortcutConflicts]
    }
  }

  private load(): Settings {
    try {
      if (fs.existsSync(this.file)) {
        if (process.platform !== "win32") {
          // Tighten permissions on load: nothing is written until a setting changes.
          try { fs.chmodSync(this.file, 0o600); fs.chmodSync(path.dirname(this.file), 0o700) }
          catch { console.warn("[settings] could not tighten existing settings permissions") }
        }
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Settings> & { __v?: number }
        // v2: "microphone" used to be the silent default; nobody chose it. Move to mic + system.
        if ((raw.__v ?? 1) < 2 && raw.audioSource === "microphone") raw.audioSource = "both"
        // v3 (1.2.5): auto-answer is off until turned on. It used to be on by default, so turn it off once.
        if ((raw.__v ?? 1) < 3) raw.autoAnswer = "off"
        // v4: no global keys by default. Unbind shortcuts still on an earlier default once; keys picked later stay.
        if ((raw.__v ?? 1) < 4) raw.shortcuts = withoutEarlierDefaults(raw.shortcuts)
        return normalize({ ...DEFAULT_SETTINGS, ...raw })
      }
    } catch (err) {
      console.error("[settings] failed to read settings, using defaults:", err)
    }
    return normalize({ ...DEFAULT_SETTINGS })
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ ...this.data, __v: SETTINGS_VERSION }, null, 2), { mode: 0o600 })
      if (process.platform !== "win32") fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[settings] failed to write settings:", err)
    }
  }
}

const SETTINGS_VERSION = 4

/** Saved shortcuts with every key still on an earlier default (Ctrl+Alt chords, plain Ctrl chords) unbound. */
function withoutEarlierDefaults(saved: Shortcuts | undefined): Shortcuts | undefined {
  if (!saved || typeof saved !== "object") return saved
  const earlierDefaults = [LEGACY_DEFAULT_SHORTCUTS, ...RETIRED_DEFAULT_SHORTCUTS]
  const out = { ...saved }
  for (const key of Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]) {
    const v = out[key]
    if (typeof v === "string" && earlierDefaults.some((d) => d[key] === v.trim())) out[key] = ""
  }
  return out
}

export function normalize(s: Settings): Settings {
  const squash = (t: string) => t.replace(/\s+/g, " ").trim()
  const prompts = (Array.isArray(s.prompts) && s.prompts.length > 0
    ? s.prompts.filter((p) => p && typeof p.id === "string" && typeof p.content === "string")
    : [DEFAULT_PROMPT]
  ).map((p) =>
    // A prompt still on an earlier default follows the current one; edited prompts stay as they are.
    LEGACY_DEFAULT_SYSTEM_PROMPTS.some((old) => squash(p.content) === squash(old)) ? { ...p, content: DEFAULT_PROMPT.content } : p
  )
  if (prompts.length === 0) prompts.push({ ...DEFAULT_PROMPT })
  const activePromptId = prompts.some((p) => p.id === s.activePromptId) ? s.activePromptId : prompts[0].id
  const shortcuts = { ...DEFAULT_SHORTCUTS }
  for (const key of Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]) {
    const v = s.shortcuts?.[key]
    if (typeof v === "string") shortcuts[key] = v.trim()
  }
  // Named key by key: whatever else an earlier build saved (its account, its device id) is dropped.
  return {
    audioSource: s.audioSource,
    audioDeviceId: s.audioDeviceId,
    autoAnswer: s.autoAnswer,
    answerLength: s.answerLength,
    prompts: prompts.length > 0 ? prompts : [DEFAULT_PROMPT],
    activePromptId,
    shortcuts,
    ownKey:
      s.ownKey && typeof s.ownKey.baseUrl === "string" && /^https?:\/\//i.test(s.ownKey.baseUrl) && typeof s.ownKey.model === "string" && s.ownKey.model
        ? { baseUrl: s.ownKey.baseUrl, model: s.ownKey.model, key: typeof s.ownKey.key === "string" ? s.ownKey.key : "" }
        : null,
    outputLanguage: LANGUAGES.some((l) => l.code === s.outputLanguage) ? s.outputLanguage : "en",
    audioLanguage: LANGUAGES.some((l) => l.code === s.audioLanguage) ? s.audioLanguage : "en",
    suggestions: s.suggestions !== false,
    autoLaunch: s.autoLaunch === true,
    stealth: s.stealth !== false
  }
}
