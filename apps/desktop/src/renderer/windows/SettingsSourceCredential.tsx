import { useId, useState, type ReactNode } from "react"
import type { SourceName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { SourceConnectReply } from "@shared/ipc"
import { api, log } from "@/lib/api"
import { core } from "@/lib/core"
import { afterReply, connectFailureInWords, connectingInWords, sourceKind, typedLabel, typedSecrets } from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"

/** What is typed into the fields of a source's secrets, by slot. */
type Typed = Readonly<Record<string, string>>

interface SecretFieldsProps {
  /** The source's name: its kind says what each secret is called and what credential to make. */
  source: string
  slots: readonly string[]
  typed: Typed
  onTyped: (typed: Typed) => void
  /** The form's own button, which stands beside the fields. */
  children: ReactNode
}

/** A field for each secret of a source, named as the source names it, and under them what credential to make there. */
function SecretFields({ source, slots, typed, onTyped, children }: SecretFieldsProps) {
  const kind = sourceKind(source)
  const words: Readonly<Record<string, string>> = kind?.secrets ?? {}
  return (
    <>
      <div className="flex items-center gap-2">
        {slots.map((slot) => {
          // A secret the panel has no word for is called by its slot.
          const secret = words[slot] ?? slot
          return (
            <input
              key={slot}
              type="password"
              aria-label={secret}
              className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
              value={typed[slot] ?? ""}
              onChange={(event) => onTyped({ ...typed, [slot]: event.target.value })}
              placeholder={t("Paste the {secret}", { secret })}
              autoComplete="off"
              spellCheck={false}
            />
          )
        })}
        {children}
      </div>
      {kind && <p className="max-w-prose text-ui text-fg-3">{kind.credential}</p>}
    </>
  )
}

interface AddSourceProps {
  /** The sources the panel offers, of which there is at least one: the form starts on the first. */
  offered: readonly SourceName[]
  /** Called once a source was connected, for the core to be asked again. */
  onAdded: () => void
}

/**
 * Adds an account of a source. Its credential goes to the shell with the request and never comes back: what was typed
 * is dropped from here once the shell took it.
 */
export function AddSource({ offered, onAdded }: AddSourceProps) {
  const id = useId()
  const [source, setSource] = useState(offered[0])
  const [name, setName] = useState("")
  const [typed, setTyped] = useState<Typed>({})
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const slots = Object.keys(sourceKind(source)?.secrets ?? {})
  const secrets = typedSecrets(slots, typed)

  const choose = (chosen: string): void => {
    const next = offered.find((one) => one === chosen)
    if (next === undefined) return
    setSource(next)
    // A credential typed for one source is none for another.
    setTyped({})
  }

  const add = async (): Promise<void> => {
    if (secrets === null) return
    setBusy(true)
    setProblem(null)
    const reply = await api
      .invoke("sources:connect", { source, label: typedLabel(name, source), secrets })
      .catch((): SourceConnectReply => {
        // The shell logs why it refused a request. Nothing of this one is logged from here, where the credential was typed.
        log("error", "settings", "source request not carried")
        return { ok: false, error: { code: "internal" } }
      })
    setBusy(false)
    const { emptied, check } = afterReply(reply)
    if (emptied) {
      setTyped({})
      setName("")
    }
    if (!reply.ok) {
      setProblem(connectFailureInWords(reply))
      return
    }
    // Asked and not waited for: the new account's row says how its check went.
    if (check) void core.call("sources.check", { accountId: reply.accountId })
    onAdded()
  }

  return (
    <form
      aria-labelledby={`${id}-heading`}
      className="space-y-2 border-t border-white/[0.06] pt-4"
      onSubmit={(event) => {
        event.preventDefault()
        void add()
      }}
    >
      <h2 id={`${id}-heading`} className="text-ui font-medium text-fg-3">
        {t("Add a source")}
      </h2>
      <p className="max-w-prose text-body text-fg-2">{connectingInWords()}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-source`} className="text-body text-fg-2">
          {t("Source")}
        </label>
        <select id={`${id}-source`} className={cn(FIELD_LOOK, "h-8")} value={source} onChange={(event) => choose(event.target.value)}>
          {offered.map((one) => (
            <option key={one} value={one}>
              {sourceKind(one)?.name ?? one}
            </option>
          ))}
        </select>
        <label htmlFor={`${id}-name`} className="text-body text-fg-2">
          {t("Name")}
        </label>
        <input
          id={`${id}-name`}
          type="text"
          className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
          value={name}
          onChange={(event) => setName(event.target.value)}
          // What the account is called when no name is typed.
          placeholder={typedLabel("", source)}
          maxLength={100}
        />
      </div>
      <SecretFields source={source} slots={slots} typed={typed} onTyped={setTyped}>
        <Button type="submit" variant="secondary" size="md" disabled={busy || secrets === null}>
          {t("Add")}
        </Button>
      </SecretFields>
      {problem && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </form>
  )
}
