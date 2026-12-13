import { useCallback, useEffect, useState } from "react"
import { t } from "@shared/i18n"
import { shortcutLabel, shortcutOf } from "@shared/shortcuts"
import type { SettingsPatch, ShortcutAction, Shortcuts } from "@shared/types"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import { SHORTCUT_ROWS, shortcutNoteInWords, shortcutProblemInWords, takenBy, type ShortcutProblem } from "@/lib/general"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"

interface SettingsShortcutsProps {
  /** Each action's keys, as the shell holds them; "" for none. */
  shortcuts: Shortcuts
  /** The actions whose keys the shell could not register, as another app holds them. */
  conflicts: readonly ShortcutAction[]
  update: (patch: SettingsPatch) => Promise<void>
}

/** The global shortcuts under their name in General, a row for each action, with what a shortcut is and takes. */
export function SettingsShortcuts(props: SettingsShortcutsProps) {
  return (
    <section aria-labelledby="general-shortcuts" className="space-y-4">
      <div className="space-y-1">
        <h2 id="general-shortcuts" className="text-ui font-medium text-fg-3">
          {t("Shortcuts")}
        </h2>
        <p className="max-w-prose text-body text-fg-2">
          {t("A shortcut works in every app while Kuroko runs, and takes its keys away from all of them. None is set until you set one.")}
        </p>
      </div>
      <ShortcutRows rows={SHORTCUT_ROWS} {...props} />
    </section>
  )
}

interface ShortcutRowsProps extends SettingsShortcutsProps {
  /** The actions listed, each by what it does: General lists every one, the setup guide those worth a shortcut from the first day. */
  rows: ReadonlyArray<{ action: ShortcutAction; label: string }>
}

/**
 * A row for each action listed, each set from the keys pressed while its row records. One row records at a time, until it
 * has keys it can save, Esc is pressed alone, or the window loses the focus.
 */
export function ShortcutRows({ rows, shortcuts, conflicts, update }: ShortcutRowsProps) {
  const [recording, setRecording] = useState<ShortcutAction | null>(null)
  // Why the keys last pressed while a row records were not taken.
  const [problem, setProblem] = useState<ShortcutProblem | null>(null)
  // The action whose last change the shell refused.
  const [unsaved, setUnsaved] = useState<ShortcutAction | null>(null)

  const save = useCallback(
    async (action: ShortcutAction, keys: string): Promise<void> => {
      setUnsaved(null)
      // The shell logs why it refused a change, so the window only says that nothing was saved.
      await update({ shortcuts: { [action]: keys } }).catch(() => setUnsaved(action))
    },
    [update]
  )

  // Every global shortcut is held back while a row records, so that the keys pressed reach this window alone.
  const holding = recording !== null
  useEffect(() => {
    if (!holding) return
    holdShortcuts(true)
    return () => holdShortcuts(false)
  }, [holding])

  useEffect(() => {
    if (recording === null) return
    const take = (event: KeyboardEvent): void => {
      // Every key pressed meanwhile is the recorder's: none types, moves the focus or presses a button.
      event.preventDefault()
      const pressed = shortcutOf(event)
      if ("cancel" in pressed) setRecording(null)
      else if ("refused" in pressed) setProblem(pressed)
      else if ("shortcut" in pressed) {
        const other = takenBy(shortcuts, recording, pressed.shortcut)
        if (other !== null) setProblem({ refused: "taken", by: other, keys: pressed.shortcut })
        else {
          setRecording(null)
          // Let go before the keys are sent: the shell registers the shortcuts again with them.
          holdShortcuts(false)
          void save(recording, pressed.shortcut)
        }
      }
    }
    const end = (): void => setRecording(null)
    window.addEventListener("keydown", take)
    window.addEventListener("blur", end)
    return () => {
      window.removeEventListener("keydown", take)
      window.removeEventListener("blur", end)
    }
  }, [recording, shortcuts, save])

  const record = (action: ShortcutAction): void => {
    setProblem(null)
    setUnsaved(null)
    setRecording(action)
  }
  // A row cleared stops recording, so that no keys pressed after are saved over the clearing.
  const clear = (action: ShortcutAction): void => {
    if (recording === action) setRecording(null)
    void save(action, "")
  }

  return (
    <ul className="space-y-3">
      {rows.map(({ action, label }) => (
        <ShortcutRow
          key={action}
          action={action}
          label={label}
          keys={shortcuts[action]}
          recording={recording === action}
          conflict={conflicts.includes(action)}
          problem={recording === action && problem ? shortcutProblemInWords(problem) : null}
          unsaved={unsaved === action}
          onRecord={() => record(action)}
          onClear={() => clear(action)}
        />
      ))}
    </ul>
  )
}

/** Asks the shell to hold every global shortcut back, or to let them go; it does each once, however often it is asked. */
function holdShortcuts(on: boolean): void {
  void api
    .invoke("shortcuts:record", on)
    .catch((err: unknown) => log("error", "settings", on ? "shortcuts not held back" : "shortcuts not let go", plainError(err)))
}

interface ShortcutRowProps {
  action: ShortcutAction
  /** What the action does. */
  label: string
  /** The action's keys, as the shell holds them; "" for none. */
  keys: string
  /** Whether the row takes the keys pressed in the window now. */
  recording: boolean
  /** Whether another app holds the keys, so the shell could not register them. */
  conflict: boolean
  /** Why the keys last pressed while the row records were not taken. */
  problem: string | null
  /** Whether the shell refused the row's last change. */
  unsaved: boolean
  onRecord: () => void
  onClear: () => void
}

/** One action: what it does, its keys or None, the buttons that record and clear them, and what keeps them from working. */
function ShortcutRow({ action, label, keys, recording, conflict, problem, unsaved, onRecord, onClear }: ShortcutRowProps) {
  const heading = `general-shortcut-${action}`
  const note = shortcutNoteInWords(action, keys)

  return (
    <li>
      <div role="group" aria-labelledby={heading} className="space-y-1">
        {/* In a narrow window the keys and the buttons go under the label rather than squeeze it. */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={heading} className="min-w-0 grow basis-40 text-content font-medium text-fg">
            {label}
          </h3>
          <div className="flex shrink-0 items-center gap-2">
            <span role="status" className={cn("text-ui", recording ? "text-white" : "text-fg-2")}>
              {recording ? t("Press the keys, or Esc to stop") : keys === "" ? t("None") : shortcutLabel(keys)}
            </span>
            <Button variant="secondary" size="sm" onClick={onRecord}>
              {t("Record")}
            </Button>
            <Button variant="ghost" size="sm" disabled={keys === ""} onClick={onClear}>
              {t("Clear")}
            </Button>
          </div>
        </div>
        {note && <p className="max-w-prose text-ui text-fg-3">{note}</p>}
        {conflict && (
          <p className="max-w-prose text-body text-amber-200">{t("Another app already uses these keys, so this shortcut does nothing.")}</p>
        )}
        {problem && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {problem}
          </p>
        )}
        {unsaved && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {t("Kuroko couldn't save that shortcut. Try again.")}
          </p>
        )}
      </div>
    </li>
  )
}
