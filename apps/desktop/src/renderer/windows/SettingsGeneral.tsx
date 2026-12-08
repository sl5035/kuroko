import { useState } from "react"
import { t } from "@shared/i18n"
import type { SettingsPatch } from "@shared/types"
import { CAPTURE_HIDING_SWITCH, captureHidingInWords } from "@/lib/general"
import { useSettings } from "@/lib/hooks"
import { Toggle } from "@/components/ui/fields"

/** How Kuroko behaves as an app on this Mac: whether it asks macOS to leave its windows out of screen captures. */
export function SettingsGeneral() {
  const [settings, update] = useSettings()

  // The shell answers at once, and until it has there is no setting to show a switch for.
  return <div className="space-y-8">{settings && <CaptureHiding on={settings.stealth} update={update} />}</div>
}

interface CaptureHidingProps {
  /** Whether the shell asks macOS to leave its windows out of screen captures. */
  on: boolean
  update: (patch: SettingsPatch) => Promise<void>
}

/** The switch that asks macOS to leave Kuroko's windows out of screen captures, with what that does and does not do. */
function CaptureHiding({ on, update }: CaptureHidingProps) {
  const [refused, setRefused] = useState(false)
  const flip = async (value: boolean): Promise<void> => {
    setRefused(false)
    // The shell logs why it refused a change, so the window only says that nothing changed.
    await update({ stealth: value }).catch(() => setRefused(true))
  }

  return (
    <section aria-labelledby="general-capture" className="space-y-2">
      <h2 id="general-capture" className="text-ui font-medium text-fg-3">
        {t("Screen capture")}
      </h2>
      <div className="flex items-center gap-3">
        <Toggle checked={on} onChange={(value) => void flip(value)} label={CAPTURE_HIDING_SWITCH} />
        <span className="text-body text-fg">{CAPTURE_HIDING_SWITCH}</span>
      </div>
      <p className="max-w-prose text-body text-fg-2">{captureHidingInWords(on)}</p>
      {refused && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {t("Kuroko couldn't change that. Try again.")}
        </p>
      )}
    </section>
  )
}
