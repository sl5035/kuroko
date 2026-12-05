import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { core, useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { NotesDraft, notesLengthInWords, notesTooLongInWords } from "@/lib/notes"
import { failureInWords, unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/** The user's background notes for answers, which the core keeps among its settings. */
export function SettingsNotes() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)

  return (
    <div className="space-y-4">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "What helps to understand your questions: your role, your team, the names you use. Kuroko sends these notes to the answer model with every question."
        )}
      </p>
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && <NotesForm stored={settings.data.settings["answer.notes"]} update={settings.update} />}
    </div>
  )
}

/** What is typed into the notes and not saved. The window holds it, so that it outlives this section. */
export const TypedNotes = createContext<NotesDraft | null>(null)

/** Sends the notes to the core for a page that is going: of the answer it has a use for what went wrong, and no other. */
async function sendNotes(notes: string): Promise<CoreFailure | null> {
  const reply = await core.call("settings.update", { changes: { "answer.notes": notes } })
  return reply.ok ? null : reply.error
}

/**
 * The window's hold on what is typed into the notes. A page goes with its window, when that is closed and when Kuroko
 * quits, and the caret can still be in the field then: what was typed is sent to the core as the page goes.
 */
export function useTypedNotes(): NotesDraft {
  const [notes] = useState(() => new NotesDraft())
  useEffect(() => {
    const save = (): void => void notes.save(sendNotes)
    window.addEventListener("beforeunload", save)
    return () => window.removeEventListener("beforeunload", save)
  }, [notes])
  return notes
}

function useNotesOfTheWindow(): NotesDraft {
  const notes = useContext(TypedNotes)
  if (notes === null) throw new Error("the Notes section is drawn outside the window that holds what is typed into it")
  return notes
}

interface NotesFormProps {
  /** The notes as the core holds them. */
  stored: string
  update: CoreSettings["update"]
}

/**
 * The notes to edit. They are saved when the field is left, when the section is, or with the button, and stay as
 * typed when that fails: what is typed is the window's to hold, and is there when the section is shown again.
 */
function NotesForm({ stored, update }: NotesFormProps) {
  const notes = useNotesOfTheWindow()
  const { draft, saving, failure } = useSyncExternalStore(notes.subscribe, notes.edit)
  // Until something is typed the field shows what the core holds.
  const text = draft ?? stored
  const changed = text !== stored
  const tooLong = notesTooLongInWords(text)
  // A failure is no longer one once the core holds what was typed, as it does when it took the save late.
  const problem = tooLong ?? (changed && failure ? failureInWords(failure) : null)

  const save = (): void => void notes.save((typed) => update({ "answer.notes": typed }))
  // A section that is left takes the form away with the caret still in the field: what was typed is sent as it goes.
  const saveAsItGoes = useRef(save)
  saveAsItGoes.current = save
  useEffect(() => () => saveAsItGoes.current(), [])

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      <textarea
        aria-label={t("Background notes")}
        className={cn(FIELD_LOOK, "block h-48 w-full resize-none py-2")}
        value={text}
        onChange={(event) => notes.type(event.target.value)}
        onBlur={save}
        placeholder={t("For example: I lead the payments team, and we call the billing service Tally.")}
      />
      <div className="flex items-center gap-3">
        <Button type="submit" variant="secondary" size="md" disabled={!changed || tooLong !== null || saving}>
          {t("Save")}
        </Button>
        <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
          {changed ? t("Not saved yet") : t("Saved")}
        </span>
        <span className={cn("text-ui tabular-nums", tooLong === null ? "text-fg-3" : "text-amber-200")}>{notesLengthInWords(text)}</span>
      </div>
      {problem && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </form>
  )
}
