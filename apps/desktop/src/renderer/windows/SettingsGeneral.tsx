import { useCallback, useEffect, useState } from "react"
import type { SecretName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { LoginItemState, SettingsPatch } from "@shared/types"
import { api, log } from "@/lib/api"
import { useCoreCall, useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { plainError } from "@/lib/errors"
import {
  CAPTURE_HIDING_SWITCH,
  captureHidingInWords,
  LOGIN_SWITCH,
  loginItemInWords,
  loginSwitch,
  STT_CHOICES,
  sttChoiceLabel,
  sttChoiceOf,
  sttNoteInWords,
  sttSettingOf,
  type SttChoice
} from "@/lib/general"
import { useSettings } from "@/lib/hooks"
import { heldKeys } from "@/lib/keys"
import { failureInWords, unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { FIELD_LOOK, Toggle } from "@/components/ui/fields"
import { SettingsMicrophone } from "./SettingsMicrophone"
import { SettingsShortcuts } from "./SettingsShortcuts"
import { SettingsUnread } from "./SettingsUnread"

/**
 * How Kuroko listens and behaves as an app on this Mac: the microphone a meeting hears the user on, the provider a meeting's
 * audio goes to, whether it asks macOS to leave its windows out of screen captures, whether macOS starts it at login, and
 * the keys of its global shortcuts.
 */
export function SettingsGeneral() {
  const [settings, update] = useSettings()

  // The shell answers at once, and until it has there is no setting to show a switch or a choice for.
  return (
    <div className="space-y-8">
      {settings && <SettingsMicrophone saved={settings.audioDeviceId} update={update} />}
      <SpeechToText />
      {settings && <CaptureHiding on={settings.stealth} update={update} />}
      <StartAtLogin update={update} />
      {settings && <SettingsShortcuts shortcuts={settings.shortcuts} conflicts={settings.shortcutConflicts} update={update} />}
    </div>
  )
}

/** The provider a meeting's audio goes to, which the core holds, each choice marked with whether its key is saved. */
function SpeechToText() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)
  const keys = useCoreCall("secrets.status", {})

  return (
    <section aria-labelledby="general-stt" className="space-y-2">
      <h2 id="general-stt" className="text-ui font-medium text-fg-3">
        {t("Speech-to-text")}
      </h2>
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && <SttProvider stored={settings.data.settings} held={heldKeys(keys.data)} update={settings.update} />}
    </section>
  )
}

interface SttProviderProps {
  /** The settings as the core holds them. */
  stored: NonNullable<CoreSettings["data"]>["settings"]
  /** The keys the core holds, or null while it has not said. */
  held: ReadonlySet<SecretName> | null
  update: CoreSettings["update"]
}

/** The choice of the provider, saved as it is made, with what a meeting then listens with and when a change counts. */
function SttProvider({ stored, held, update }: SttProviderProps) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const choice = sttChoiceOf(stored["stt.provider"])
  const choose = async (chosen: SttChoice): Promise<void> => {
    setBusy(true)
    setProblem(null)
    const failure = await update({ "stt.provider": sttSettingOf(chosen) })
    setBusy(false)
    if (failure) setProblem(failureInWords(failure))
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="general-stt-provider" className="text-body text-fg-2">
          {t("Speech-to-text provider")}
        </label>
        <select
          id="general-stt-provider"
          className={cn(FIELD_LOOK, "h-8")}
          value={choice}
          disabled={busy}
          onChange={(event) => {
            const chosen = STT_CHOICES.find((offered) => offered === event.target.value)
            if (chosen !== undefined) void choose(chosen)
          }}
        >
          {STT_CHOICES.map((offered) => (
            <option key={offered} value={offered}>
              {sttChoiceLabel(offered, held)}
            </option>
          ))}
        </select>
      </div>
      {sttNoteInWords(choice, held, stored["stt.endpoints"]).map((line) => (
        <p key={line} className="max-w-prose text-body text-fg-2">
          {line}
        </p>
      ))}
      {problem && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </>
  )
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

/** The switch that asks macOS to start Kuroko at login. It shows what macOS says, read when the row is drawn and after each flip. */
function StartAtLogin({ update }: { update: (patch: SettingsPatch) => Promise<void> }) {
  const [state, setState] = useState<LoginItemState | null>(null)
  const [refused, setRefused] = useState(false)
  const read = useCallback((): void => {
    void api.invoke("login:state").then(setState, (err: unknown) => log("error", "settings", "login item not read", plainError(err)))
  }, [])
  useEffect(read, [read])

  if (!state) return null
  const { on, enabled } = loginSwitch(state)
  const flip = async (value: boolean): Promise<void> => {
    setRefused(false)
    await update({ autoLaunch: value }).catch(() => setRefused(true))
    // macOS may not do what it was asked, as for a copy that is not notarized: the switch shows what it says.
    read()
  }

  return (
    <section aria-labelledby="general-login" className="space-y-2">
      <h2 id="general-login" className="text-ui font-medium text-fg-3">
        {t("Start at login")}
      </h2>
      <div className="flex items-center gap-3">
        <Toggle checked={on} disabled={!enabled} onChange={(value) => void flip(value)} label={LOGIN_SWITCH} />
        <span className="text-body text-fg">{LOGIN_SWITCH}</span>
      </div>
      <p className="max-w-prose text-body text-fg-2">{loginItemInWords(state)}</p>
      {refused && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {t("Kuroko couldn't change that. Try again.")}
        </p>
      )}
    </section>
  )
}
