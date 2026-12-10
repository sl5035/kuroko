import { useId, useState } from "react"
import { t } from "@shared/i18n"
import { useCoreSettings, useCoreStatus, type CoreSettings } from "@/lib/core"
import { switchChanges, termsAsText, termsProblemInWords, termsTyped } from "@/lib/keyterms"
import { failureInWords, unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK, Toggle } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/** The names the speech-to-text provider is sent to listen for: whether any is, the user's own, and those never sent. */
export function SettingsKeyterms() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)

  return (
    <div className="space-y-5">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Kuroko can send the speech-to-text provider you chose a list of names to listen for, so that it writes them right: your own terms first, then the people invited to the meeting while its brief is on, then the people your sources named in the last 30 days (also in items deleted or hidden since), the titles of your open projects, the names of your repositories and your issue prefixes, as many as the provider takes well."
        )}
      </p>
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "The names are chosen from everything your sources hold, private teams and repositories included. Kuroko does not show the list it sends."
        )}
      </p>
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Deepgram charges more for a stream that is given key terms, and AssemblyAI includes them. Usage shows what speech-to-text came to."
        )}
      </p>
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && <KeytermsForm stored={settings.data.settings} update={settings.update} />}
    </div>
  )
}

interface KeytermsFormProps {
  /** The settings as the core holds them. */
  stored: NonNullable<CoreSettings["data"]>["settings"]
  update: CoreSettings["update"]
}

/** The switch, which is saved as it is flipped, and the two lists, which are saved with Save or with the switch as it goes on. */
function KeytermsForm({ stored, update }: KeytermsFormProps) {
  const [own, setOwn] = useState<string | null>(null)
  const [blocked, setBlocked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const on = stored["stt.keyterms"]
  // Until something is typed a field shows what the core holds.
  const ownText = own ?? termsAsText(stored["stt.ownTerms"])
  const blockedText = blocked ?? termsAsText(stored["stt.blockedTerms"])
  const ownTerms = termsTyped(ownText)
  const blockedTerms = termsTyped(blockedText)
  const changed =
    termsAsText(ownTerms) !== termsAsText(stored["stt.ownTerms"]) || termsAsText(blockedTerms) !== termsAsText(stored["stt.blockedTerms"])
  const unfit = termsProblemInWords(ownTerms) ?? termsProblemInWords(blockedTerms)

  const send = async (changes: Parameters<CoreSettings["update"]>[0]): Promise<boolean> => {
    setBusy(true)
    setProblem(null)
    const failure = await update(changes)
    setBusy(false)
    if (failure) setProblem(failureInWords(failure))
    return failure === null
  }
  // For changes that hold both lists as they are typed: once the core has them, the fields show what it holds again.
  const sendTyped = async (changes: Parameters<CoreSettings["update"]>[0]): Promise<void> => {
    if (!(await send(changes))) return
    // What was typed while the core was asked is still to be saved.
    setOwn((current) => (current === own ? null : current))
    setBlocked((current) => (current === blocked ? null : current))
  }
  const save = async (): Promise<void> => {
    if (!changed || unfit !== null || busy) return
    await sendTyped({ "stt.ownTerms": ownTerms, "stt.blockedTerms": blockedTerms })
  }
  const flip = async (value: boolean): Promise<void> => {
    const changes = switchChanges(value, changed ? { own: ownTerms, blocked: blockedTerms } : null)
    if ("stt.ownTerms" in changes) await sendTyped(changes)
    else await send(changes)
  }

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <div className="flex items-center gap-3">
        {/* Not to be switched on over a list that cannot be saved: the terms typed into Never send would not go with it. */}
        <Toggle
          checked={on}
          onChange={(value) => void flip(value)}
          disabled={busy || (!on && unfit !== null)}
          label={t("Send key terms")}
        />
        <span className="text-body text-fg">{t("Send key terms")}</span>
        <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
          {on
            ? t("On: the list is sent when a meeting starts to listen, and again when it has changed, at most once a minute.")
            : t("Off: no name is sent.")}
        </span>
      </div>
      <TermsField
        label={t("Your own terms")}
        about={t("One to a line: the names and words your team uses, spelled as they should be written.")}
        value={ownText}
        onChange={setOwn}
      />
      <TermsField
        label={t("Never send")}
        about={t(
          "One to a line. A name that holds one of these anywhere in it is never sent, whatever its spaces, hyphens and capitals. A term of three letters or fewer stops only names it is a whole word of."
        )}
        value={blockedText}
        onChange={setBlocked}
      />
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <Button type="submit" variant="secondary" size="md" disabled={!changed || unfit !== null || busy}>
            {t("Save")}
          </Button>
          <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
            {changed ? t("Not saved yet") : t("Saved")}
          </span>
        </div>
        {(unfit ?? problem) && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {unfit ?? problem}
          </p>
        )}
      </div>
    </form>
  )
}

/** One list of terms to edit, a term to a line. */
function TermsField({ label, about, value, onChange }: { label: string; about: string; value: string; onChange: (text: string) => void }) {
  const heading = useId()
  return (
    <div role="group" aria-labelledby={heading} className="space-y-1.5">
      <div className="flex items-baseline gap-2">
        <h2 id={heading} className="text-content font-medium text-fg">
          {label}
        </h2>
        <span className="min-w-0 flex-1 text-ui text-fg-3">{about}</span>
      </div>
      <textarea
        aria-label={label}
        className={cn(FIELD_LOOK, "block h-32 w-full resize-none py-2")}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  )
}
