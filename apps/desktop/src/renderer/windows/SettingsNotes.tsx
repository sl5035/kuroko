import { useState } from "react"
import { t } from "@shared/i18n"
import { useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { notesLengthInWords, notesTooLongInWords } from "@/lib/notes"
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

interface NotesFormProps {
  /** The notes as the core holds them. */
  stored: string
  update: CoreSettings["update"]
}

/** The notes to edit. They are saved when the field is left, or with the button, and stay as typed when that fails. */
function NotesForm({ stored, update }: NotesFormProps) {
  // What was typed since the notes were last read or saved. Until then the field shows what the core holds.
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const text = draft ?? stored
  const changed = text !== stored
  const tooLong = notesTooLongInWords(text)

  const save = async (): Promise<void> => {
    if (!changed || tooLong !== null || busy) return
    setBusy(true)
    setProblem(null)
    const failure = await update({ "answer.notes": text })
    setBusy(false)
    if (failure) {
      setProblem(failureInWords(failure))
      return
    }
    // What was typed while the core was asked is still to be saved.
    setDraft((current) => (current === text ? null : current))
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <textarea
        aria-label={t("Background notes")}
        className={cn(FIELD_LOOK, "block h-48 w-full resize-none py-2")}
        value={text}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void save()}
        placeholder={t("For example: I lead the payments team, and we call the billing service Tally.")}
      />
      <div className="flex items-center gap-3">
        <Button type="submit" variant="secondary" size="md" disabled={!changed || tooLong !== null || busy}>
          {t("Save")}
        </Button>
        <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
          {changed ? t("Not saved yet") : t("Saved")}
        </span>
        <span className={cn("text-ui tabular-nums", tooLong === null ? "text-fg-3" : "text-amber-200")}>{notesLengthInWords(text)}</span>
      </div>
      {(tooLong ?? problem) && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {tooLong ?? problem}
        </p>
      )}
    </form>
  )
}
