import { useState } from "react"
import { t } from "@shared/i18n"
import { useCoreSettings } from "@/lib/core"
import { codeSwitchInWords } from "@/lib/sources"
import { failureInWords } from "@/lib/unread"
import { Toggle } from "@/components/ui/fields"

/** The switch that lets Kuroko read the code of the repositories it is set to read, saved as it is flipped. */
export function CodeSwitch() {
  const settings = useCoreSettings()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const flip = async (on: boolean): Promise<void> => {
    setBusy(true)
    setProblem(null)
    const failure = await settings.update({ "sources.code": on })
    setBusy(false)
    if (failure) setProblem(failureInWords(failure))
  }

  if (!settings.data) return null
  const label = t("Answer from the code")
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <Toggle checked={settings.data.settings["sources.code"]} onChange={(on) => void flip(on)} disabled={busy} label={label} />
        <span className="text-body text-fg">{label}</span>
      </div>
      <p className="max-w-prose text-body text-fg-2">{codeSwitchInWords()}</p>
      {problem && (
        <p role="alert" className="max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </div>
  )
}
