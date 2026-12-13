import fs from "node:fs"
import path from "node:path"
import { EventEmitter } from "node:events"
import {
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  isAudioSource,
  type Settings,
  type SettingsView,
  type ShortcutAction
} from "../../shared/types"

/**
 * Persistent JSON settings. One file, one object, atomic writes.
 */
export class SettingsStore extends EventEmitter {
  private data: Settings
  private shortcutConflicts: ShortcutAction[] = []

  constructor(private readonly file: string) {
    super()
    const { settings, stale } = this.load()
    this.data = settings
    // What an earlier build saved and this one does not keep goes from the file at once: one of them sealed a key there.
    if (stale) this.persist()
  }

  get(): Settings {
    return { ...this.data }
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

  /** Recorded by the shortcut manager; not persisted. */
  setShortcutConflicts(actions: ShortcutAction[]): void {
    this.shortcutConflicts = actions
    this.emit("conflicts", actions)
  }

  view(): SettingsView {
    return { ...this.get(), shortcutConflicts: [...this.shortcutConflicts] }
  }

  /** The settings the file holds, and whether it holds anything else besides: `stale` is a file to be written again. */
  private load(): { settings: Settings; stale: boolean } {
    try {
      if (fs.existsSync(this.file)) {
        // Tighten permissions on load: a file that holds only settings is not written until one changes.
        try {
          fs.chmodSync(this.file, 0o600)
          fs.chmodSync(path.dirname(this.file), 0o700)
        } catch {
          console.warn("[settings] could not tighten existing settings permissions")
        }
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Settings>
        const stale = typeof raw === "object" && raw !== null && Object.keys(raw).some((key) => !SAVED_KEYS.has(key))
        return { settings: normalize({ ...DEFAULT_SETTINGS, ...raw }), stale }
      }
    } catch (err) {
      console.error("[settings] failed to read settings, using defaults:", err)
    }
    return { settings: normalize({ ...DEFAULT_SETTINGS }), stale: false }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ ...this.data, __v: SETTINGS_VERSION }, null, 2), { mode: 0o600 })
      fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.error("[settings] failed to write settings:", err)
    }
  }
}

/** Saved in the file as __v, so that a later change to what is saved can tell which files it has to upgrade. */
const SETTINGS_VERSION = 5
/** Every key a file of this version holds. */
const SAVED_KEYS = new Set([...Object.keys(DEFAULT_SETTINGS), "__v"])

/** Settings in which every value is one its setting can hold: a saved value that is not becomes the default. */
export function normalize(s: Settings): Settings {
  const shortcuts = { ...DEFAULT_SHORTCUTS }
  for (const key of Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]) {
    const v = s.shortcuts?.[key]
    if (typeof v === "string") shortcuts[key] = v.trim()
  }
  // Named key by key: whatever else an earlier build saved (its account, its device id, its own key) is dropped.
  return {
    audioSource: isAudioSource(s.audioSource) ? s.audioSource : DEFAULT_SETTINGS.audioSource,
    audioDeviceId: typeof s.audioDeviceId === "string" ? s.audioDeviceId : DEFAULT_SETTINGS.audioDeviceId,
    shortcuts,
    autoLaunch: s.autoLaunch === true,
    stealth: s.stealth !== false,
    setupFinished: s.setupFinished === true
  }
}
