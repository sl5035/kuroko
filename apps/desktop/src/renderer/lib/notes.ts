import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { counted } from "./diagnostics"

/** The most characters the notes may have: the limit of the protocol's setting, which a test holds this to. */
export const NOTES_LIMIT = 4_000

/** How long the notes are against the most they may be, in words. */
export function notesLengthInWords(text: string): string {
  return t("{count} of {limit} characters", { count: counted(text.length), limit: counted(NOTES_LIMIT) })
}

/** Why notes that are too long were not saved and what to do, or null for notes that fit. */
export function notesTooLongInWords(text: string): string | null {
  const over = text.length - NOTES_LIMIT
  if (over <= 0) return null
  return over === 1
    ? t("These notes are 1 character too long to save. Shorten them.")
    : t("These notes are {over} characters too long to save. Shorten them.", { over: counted(over) })
}

/** What a window holds of the notes while they are edited. */
export interface NotesEdit {
  /** What was typed since the notes were last read or saved, or null: the field then shows what the core holds. */
  draft: string | null
  /** Whether a save is under way. */
  saving: boolean
  /** What went wrong with the last save, or null. */
  failure: CoreFailure | null
}

/**
 * The notes as they are typed, held by the window above the section that edits them: a section that is left, and a
 * save that fails once it was left, take nothing of them. Whoever asks for a save says how the notes are sent.
 */
export class NotesDraft {
  private current: NotesEdit = { draft: null, saving: false, failure: null }
  /** Counts the saves, so that the answer to any but the latest changes nothing. */
  private saves = 0
  /** The text of the save that is under way, or null. */
  private sending: string | null = null
  private readonly listeners = new Set<() => void>()

  /** The same object until something changes, which is what React's useSyncExternalStore needs of a snapshot. */
  readonly edit = (): NotesEdit => this.current

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly type = (text: string): void => this.set({ ...this.current, draft: text })

  /**
   * Sends what was typed, unless nothing was, it is too long, or that very text is on its way. `send` resolves to what
   * went wrong or to null. A save that fails leaves the notes as typed, and one that succeeds what was typed since.
   */
  readonly save = async (send: (notes: string) => Promise<CoreFailure | null>): Promise<void> => {
    const text = this.current.draft
    if (text === null || text.length > NOTES_LIMIT || text === this.sending) return
    const save = ++this.saves
    this.sending = text
    this.set({ ...this.current, saving: true, failure: null })
    const failure = await send(text)
    // More was typed and sent since: the answer to that save is the one that counts.
    if (save !== this.saves) return
    this.sending = null
    this.set({ draft: failure === null && this.current.draft === text ? null : this.current.draft, saving: false, failure })
  }

  private set(next: NotesEdit): void {
    this.current = next
    for (const listener of this.listeners) listener()
  }
}
