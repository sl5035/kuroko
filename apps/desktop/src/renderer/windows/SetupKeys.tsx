import { useId, useState } from "react"
import { Check } from "lucide-react"
import type { DoctorCheck, SecretName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreCallReply } from "@shared/ipc"
import { api } from "@/lib/api"
import { core } from "@/lib/core"
import { checksFailureInWords } from "@/lib/doctor"
import { KEY_GROUPS, typedKey, type KeyGroup, type KeyKind } from "@/lib/keys"
import { FIRST_KEYS, keyChecksInWords, keyGuide, type GuideMark } from "@/lib/setup"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"
import { Card, GuideStep, MarkedLine } from "@/components/ui/guide"
import { useKeyRequest } from "./SettingsKeys"
import { SettingsUnread } from "./SettingsUnread"
import { OpenPage, StepPage, type SetupStepProps } from "./SetupParts"

/**
 * The step that saves the two keys Kuroko needs, one of each purpose: for each, the provider is chosen, its page opened with a
 * button, and the key pasted. A key goes from here to the shell and never comes back.
 */
export function SetupKeys({ setup }: SetupStepProps) {
  const { held } = setup.progress
  const unread = setup.keysUnread
  // How many keys were saved from here: what a check said of the keys before is no longer about the ones saved now.
  const [saves, setSaves] = useState(0)
  const saved = (): void => {
    setSaves((before) => before + 1)
    setup.keysChanged()
  }
  // The first purpose without a key is the one thing to do next, which the accent marks: the other card waits its turn.
  const nextPurpose = KEY_GROUPS.find((group) => !group.kinds.some(({ name }) => held?.has(name)))?.purpose
  return (
    <StepPage
      title={t("Add your keys")}
      intro={[
        t(
          "Kuroko works with your own keys, and has no account or server of its own. It needs two: one for a model that answers, and one for speech-to-text."
        ),
        t("A key you save is sealed with this Mac's Keychain and handed to Kuroko's core. It is never shown again.")
      ]}
    >
      <SettingsUnread unread={unread} retry={setup.reload} />
      {unread?.kind === "away" && (
        <p className="max-w-prose text-body text-fg-2">
          {t("A key you save now is sealed all the same, and reaches the core when it starts.")}
        </p>
      )}
      {/* The shell takes a key whatever the core is doing, and a field holds what is typed into it: the cards are always there. */}
      {KEY_GROUPS.map((group) => (
        <KeyCard key={group.purpose} group={group} held={held} next={group.purpose === nextPurpose} onSaved={saved} />
      ))}
      <KeyChecks key={saves} held={held} />
    </StepPage>
  )
}

interface KeyCardProps {
  group: KeyGroup
  /** The names the core holds a key under, or null while it has not said. */
  held: ReadonlySet<SecretName> | null
  /** Whether a key of this purpose is the one to save next. */
  next: boolean
  /** Called once a key was saved, for the core to be asked again. */
  onSaved: () => void
}

/** The keys of one purpose, of which one is enough: the providers to choose among, and how the chosen one's key is made and saved. */
function KeyCard({ group, held, next, onSaved }: KeyCardProps) {
  const id = useId()
  const [picked, setPicked] = useState<SecretName | null>(null)
  const saved = group.kinds.filter(({ name }) => held?.has(name))
  // Until one is picked, the card shows the provider whose key is saved, and otherwise the one the guide starts on.
  const first = saved[0] ?? group.kinds.find(({ name }) => FIRST_KEYS.includes(name)) ?? group.kinds[0]
  const kind = group.kinds.find(({ name }) => name === picked) ?? first

  return (
    <Card aria-labelledby={`${id}-heading`} className="space-y-3">
      <div className="space-y-1">
        <div className="flex items-baseline gap-2">
          <h2 id={`${id}-heading`} className="min-w-0 flex-1 text-content font-medium text-fg">
            {group.label}
          </h2>
          {held !== null && (
            <span role="status" className={cn("shrink-0 text-ui", saved.length > 0 ? "text-emerald-300" : "text-fg-3")}>
              {saved.length > 0 ? t("{provider} key saved", { provider: saved[0].provider }) : t("One key needed")}
            </span>
          )}
        </div>
        <p className="max-w-prose text-body text-fg-2">{group.about}</p>
      </div>
      <div role="group" aria-label={t("Provider")} className="inline-flex gap-0.5 rounded-lg bg-white/[0.06] p-0.5">
        {group.kinds.map(({ name, provider }) => (
          <button
            key={name}
            type="button"
            aria-pressed={name === kind.name}
            onClick={() => setPicked(name)}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded-md px-3 text-ui font-medium transition-colors duration-150 ease-out",
              "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/70",
              name === kind.name ? "bg-white/[0.14] text-white" : "text-fg-3 hover:text-fg-2"
            )}
          >
            {provider}
            {held?.has(name) && (
              <>
                <Check aria-hidden className="h-3 w-3 text-emerald-300" strokeWidth={3} />
                <span className="sr-only">{t("Saved")}</span>
              </>
            )}
          </button>
        ))}
      </div>
      {/* A provider's own steps, with what was typed for it: another provider starts its own. */}
      <KeySteps
        key={kind.name}
        kind={kind}
        saved={held === null ? null : held.has(kind.name)}
        next={next}
        onTouched={() => setPicked(kind.name)}
        onSaved={onSaved}
      />
    </Card>
  )
}

interface KeyStepsProps {
  kind: KeyKind
  /** Whether the core holds this key, or null while it has not said. */
  saved: boolean | null
  /** Whether a key of this one's purpose is the one to save next. */
  next: boolean
  /**
   * Called when the provider's page is opened or its field typed into: the card then stays on this provider, whichever
   * the core turns out to hold a key of.
   */
  onTouched: () => void
  onSaved: () => void
}

/** How one provider's key is made and saved: its page, opened with a button, then the field the key is pasted into. */
function KeySteps({ kind, saved, next, onTouched, onSaved }: KeyStepsProps) {
  const id = useId()
  const guide = keyGuide(kind.name)
  // Whether the provider's page was opened from here: the step after it is then the one to do.
  const [opened, setOpened] = useState(false)
  const [typed, setTyped] = useState("")
  const { busy, problem, ask } = useKeyRequest(() => {
    setTyped("")
    onSaved()
  })

  return (
    <ol>
      <GuideStep
        n={1}
        state={saved || opened ? "done" : next ? "current" : "ahead"}
        title={t("Create a key at {provider}", { provider: kind.provider })}
        doneWord={t("Done")}
      >
        <p className="max-w-prose text-body text-fg-2">{guide.words}</p>
        <div className="flex flex-wrap items-center gap-2">
          <OpenPage
            open={guide.open}
            variant={next && !saved && !opened ? "primary" : "secondary"}
            onOpened={() => {
              setOpened(true)
              onTouched()
            }}
          />
        </div>
      </GuideStep>
      <GuideStep
        n={2}
        state={saved ? "done" : opened ? "current" : "ahead"}
        title={t("Paste it here")}
        doneWord={t("Done")}
        headingId={`${id}-paste`}
      >
        <form
          aria-labelledby={`${id}-paste`}
          className="space-y-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            void ask(api.invoke("vault:set", { name: kind.name, value: typedKey(typed) }))
          }}
        >
          <div className="flex items-center gap-2">
            <input
              type="password"
              aria-label={t("{provider} key", { provider: kind.provider })}
              className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value)
                onTouched()
              }}
              placeholder={saved ? t("Paste another key to replace the saved one") : t("Paste the key")}
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              type="submit"
              variant={typedKey(typed) === "" ? "secondary" : "primary"}
              size="md"
              disabled={busy || typedKey(typed) === ""}
            >
              {t("Save")}
            </Button>
          </div>
          {saved && <MarkedLine mark="well">{t("The {provider} key is saved.", { provider: kind.provider })}</MarkedLine>}
          <p className="max-w-prose text-ui text-fg-3">{kind.data}</p>
          {problem && (
            <p role="alert" className="selectable max-w-prose text-body text-amber-200">
              {problem}
            </p>
          )}
        </form>
      </GuideStep>
    </ol>
  )
}

const CHECK_MARKS: Record<DoctorCheck["status"], GuideMark> = { ok: "well", warn: "wrong", fail: "wrong", unknown: "none" }

/**
 * Has the core try the saved keys, at a press alone: the check sends each key to its own provider, and each connected source's
 * credential to that source, as the checks in Settings do.
 */
function KeyChecks({ held }: { held: ReadonlySet<SecretName> | null }) {
  const id = useId()
  const [run, setRun] = useState<CoreCallReply<"doctor.run"> | "checking" | null>(null)
  const checking = run === "checking"
  const ran = checking ? null : run
  const check = async (): Promise<void> => {
    if (checking) return
    setRun("checking")
    setRun(await core.call("doctor.run", {}))
  }
  const lines = ran?.ok ? keyChecksInWords(ran.result.checks) : []

  return (
    <Card aria-labelledby={`${id}-heading`} className="space-y-3">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id={`${id}-heading`} className="text-content font-medium text-fg">
            {t("Check the keys")}
          </h2>
          <p className="max-w-prose text-body text-fg-2">
            {t(
              "Each provider is asked whether it takes its key: a model provider for its list of models, and the speech-to-text provider with a stream that carries no audio. A source you connected is asked about its credential as well."
            )}
          </p>
        </div>
        <Button
          variant="secondary"
          size="md"
          className="shrink-0"
          disabled={checking || !held || held.size === 0}
          onClick={() => void check()}
        >
          {t("Check")}
        </Button>
      </div>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <div aria-live="polite" className="empty:!mt-0">
        {(checking || ran?.ok === false || (ran?.ok && lines.length === 0)) && (
          <p className={cn("max-w-prose text-body", ran?.ok === false ? "selectable text-amber-200" : "text-fg-3")}>
            {checking && t("Checking…")}
            {ran?.ok === false && checksFailureInWords(ran.error)}
            {ran?.ok && lines.length === 0 && t("No key was checked.")}
          </p>
        )}
        {lines.length > 0 && (
          <ul className="space-y-1.5">
            {lines.map(({ id: check, status, sentence }) => (
              <li key={check}>
                <MarkedLine mark={CHECK_MARKS[status]}>{sentence}</MarkedLine>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  )
}
