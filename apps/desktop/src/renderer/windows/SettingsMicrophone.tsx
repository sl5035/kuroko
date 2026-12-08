import { useCallback, useEffect, useState } from "react"
import { t } from "@shared/i18n"
import type { MicrophonesReply, SettingsPatch } from "@shared/types"
import { api, log } from "@/lib/api"
import { plainError } from "@/lib/errors"
import { bluetoothNoteInWords, microphoneAccessInWords, microphoneChoices, microphoneListInWords } from "@/lib/general"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"

// The shell could not be asked: no list came, and nothing is known of what macOS says.
const NOT_ASKED: MicrophonesReply = { ok: false, access: "unknown" }

interface SettingsMicrophoneProps {
  /** The id of the microphone picked, as the shell holds it; "" for Default. */
  saved: string
  update: (patch: SettingsPatch) => Promise<void>
}

/**
 * The microphone a meeting hears the user on, chosen by name from a list the shell reads in a capture window that is never
 * shown, with whether macOS lets Kuroko use one. The listing opens no microphone, so where macOS hides the names, Default
 * alone is offered.
 */
export function SettingsMicrophone({ saved, update }: SettingsMicrophoneProps) {
  // Null from the start of each listing until its answer is in.
  const [reply, setReply] = useState<MicrophonesReply | null>(null)
  const [asking, setAsking] = useState(false)
  const [refused, setRefused] = useState(false)
  const list = useCallback((): void => {
    setReply(null)
    void api.invoke("microphones:list").then(setReply, (err: unknown) => {
      log("error", "settings", "microphones not listed", plainError(err))
      setReply(NOT_ASKED)
    })
  }, [])
  useEffect(list, [list])

  // What macOS then says comes with the list read again: each listing reads it afresh.
  const allow = async (): Promise<void> => {
    setAsking(true)
    await api.invoke("microphones:allow").catch((err: unknown) => log("error", "settings", "microphone not asked for", plainError(err)))
    setAsking(false)
    list()
  }

  const choose = async (audioDeviceId: string): Promise<void> => {
    setRefused(false)
    // The shell logs why it refused a change, so the window only says that nothing changed.
    await update({ audioDeviceId }).catch(() => setRefused(true))
  }

  const bluetooth = bluetoothNoteInWords(saved, reply)
  return (
    <section aria-labelledby="general-microphone" className="space-y-2">
      <h2 id="general-microphone" className="text-ui font-medium text-fg-3">
        {t("Microphone")}
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-labelledby="general-microphone"
          className={cn(FIELD_LOOK, "h-8 min-w-0 max-w-full")}
          value={saved}
          onChange={(event) => void choose(event.target.value)}
        >
          {microphoneChoices(reply, saved).map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <Button variant="secondary" size="sm" disabled={reply === null} onClick={list}>
          {t("List again")}
        </Button>
      </div>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p
        aria-live="polite"
        className={cn("max-w-prose text-body empty:!mt-0", reply !== null && !reply.ok ? "selectable text-amber-200" : "text-fg-2")}
      >
        {microphoneListInWords(reply)}
      </p>
      <p aria-live="polite" className="max-w-prose text-body text-fg-2 empty:!mt-0">
        {reply && microphoneAccessInWords(reply.access)}
      </p>
      {/* macOS asks the user once, and after an answer only System Settings changes it. */}
      {reply?.access === "not-determined" && (
        <Button variant="secondary" size="sm" disabled={asking} onClick={() => void allow()}>
          {t("Allow the microphone")}
        </Button>
      )}
      {bluetooth && <p className="max-w-prose text-body text-fg-2">{bluetooth}</p>}
      <p className="max-w-prose text-body text-fg-2">{t("A change during a meeting starts its capture again on the microphone chosen.")}</p>
      {refused && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {t("Kuroko couldn't change that. Try again.")}
        </p>
      )}
    </section>
  )
}
