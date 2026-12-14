import { useState } from "react"
import { t } from "@shared/i18n"
import { shortcutLabel } from "@shared/shortcuts"
import { SHORTCUT_ROWS } from "@/lib/general"
import { SETUP_SHORTCUT_ROWS, SUGGESTED_SHORTCUTS, suggestedFor } from "@/lib/setup"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/guide"
import { ShortcutRows } from "./SettingsShortcuts"
import { StepPage, type SetupStepProps } from "./SetupParts"

/** The keys the guide suggests, each with what it does, in the order the rows have. */
const SUGGESTIONS = SHORTCUT_ROWS.flatMap(({ action, label }) => {
  const keys = SUGGESTED_SHORTCUTS[action]
  return keys === undefined ? [] : [{ action, label, keys: shortcutLabel(keys) }]
})

/**
 * The step that sets the shortcuts worth having from the first day. None is set until the user sets one: a shortcut takes its
 * keys away from every app. The suggested keys are saved at a press, and only for an action that has none.
 */
export function SetupShortcuts({ setup }: SetupStepProps) {
  const { settings, update } = setup
  const [refused, setRefused] = useState(false)
  const suggested = settings ? suggestedFor(settings.shortcuts) : {}
  // Whether a press would save anything: not once each suggested action has keys, its own or the suggested ones.
  const offered = Object.keys(suggested).length > 0
  const useSuggested = async (): Promise<void> => {
    setRefused(false)
    // The shell logs why it refused a change, so the window only says that nothing was saved.
    await update({ shortcuts: suggested }).catch(() => setRefused(true))
  }

  return (
    <StepPage
      title={t("Choose your shortcuts")}
      intro={[
        t(
          "A shortcut works in every app while Kuroko runs, and takes its keys away from all of them. None is set until you set one: Kuroko is always reached from its toolbar and from its menu in the menu bar."
        )
      ]}
    >
      <Card className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="min-w-0 grow basis-56 space-y-1">
            <h2 className="text-content font-medium text-fg">{t("Suggested keys")}</h2>
            <ul className="space-y-0.5 text-body text-fg-2">
              {SUGGESTIONS.map(({ action, label, keys }) => (
                <li key={action} className="flex items-baseline gap-2">
                  <kbd className="w-12 shrink-0 font-sans text-body font-medium text-fg">{keys}</kbd>
                  {label}
                </li>
              ))}
            </ul>
          </div>
          <Button
            variant={offered ? "primary" : "secondary"}
            size="md"
            className="shrink-0"
            disabled={!offered}
            onClick={() => void useSuggested()}
          >
            {t("Use the suggested keys")}
          </Button>
        </div>
        {refused && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {t("Kuroko couldn't save those shortcuts. Try again.")}
          </p>
        )}
      </Card>
      {/* The shell answers at once, and until it has there are no keys to show a row for. */}
      {settings && (
        <Card>
          <ShortcutRows rows={SETUP_SHORTCUT_ROWS} shortcuts={settings.shortcuts} conflicts={settings.shortcutConflicts} update={update} />
        </Card>
      )}
      <p className="max-w-prose text-body text-fg-3">{t("The other shortcuts, and these, are changed in Settings, under General.")}</p>
    </StepPage>
  )
}
