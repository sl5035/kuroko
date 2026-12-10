import { useState } from "react"
import { t } from "@shared/i18n"
import { briefSwitchInWords, calendarReadInWords, cueSwitchInWords } from "@/lib/calendar"
import { useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { failureInWords, unreadOf } from "@/lib/unread"
import { Toggle } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/** The switches of a matched meeting's brief and of the cue on Listen, each saved as it is flipped, and what each reads and sends. */
export function SettingsCalendar() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const flip = async (changes: Parameters<CoreSettings["update"]>[0]): Promise<void> => {
    setBusy(true)
    setProblem(null)
    const failure = await settings.update(changes)
    setBusy(false)
    if (failure) setProblem(failureInWords(failure))
  }

  return (
    <div className="space-y-5">
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && (
        <>
          <CalendarSwitch
            label={t("Brief")}
            on={settings.data.settings["meeting.brief"]}
            busy={busy}
            words={briefSwitchInWords()}
            onFlip={(value) => void flip({ "meeting.brief": value })}
          />
          <CalendarSwitch
            label={t("Cue")}
            on={settings.data.settings["meeting.cue"]}
            busy={busy}
            words={cueSwitchInWords()}
            onFlip={(value) => void flip({ "meeting.cue": value })}
          />
          <p className="max-w-prose text-body text-fg-2">{calendarReadInWords()}</p>
        </>
      )}
      {problem && (
        <p role="alert" className="max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </div>
  )
}

interface CalendarSwitchProps {
  label: string
  on: boolean
  /** True while a change of either switch is with the core. */
  busy: boolean
  /** What the switch does while it is on. */
  words: string
  onFlip: (value: boolean) => void
}

function CalendarSwitch({ label, on, busy, words, onFlip }: CalendarSwitchProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <Toggle checked={on} onChange={onFlip} disabled={busy} label={label} />
        <span className="text-body text-fg">{label}</span>
      </div>
      <p className="max-w-prose text-body text-fg-2">{words}</p>
    </div>
  )
}
