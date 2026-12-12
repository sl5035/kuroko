import { useState } from "react"
import type { SecretName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { VaultReply } from "@shared/ipc"
import { api, log } from "@/lib/api"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { heldKeys, KEY_GROUPS, typedKey, type KeyGroup, type KeyKind } from "@/lib/keys"
import { unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/**
 * The user's own keys, grouped by what each is for. A key goes from here to the shell and never comes back: whether
 * one is saved is what the core says it holds.
 */
export function SettingsKeys() {
  const status = useCoreCall("secrets.status", {})
  const unread = unreadOf(useCoreStatus(), status)
  const held = heldKeys(status.data)

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Kuroko works with your own keys. A key you save is sealed with your Mac's Keychain and handed to Kuroko's core. It is never shown again."
        )}
      </p>
      <SettingsUnread unread={unread} retry={status.reload} />
      {unread?.kind === "away" && (
        <p className="max-w-prose text-body text-fg-2">
          {t("A key you save now is sealed all the same, and reaches the core when it starts.")}
        </p>
      )}
      {/* The shell takes a key whatever the core is doing, and a row holds what is typed into it: the rows are always there. */}
      {KEY_GROUPS.map((group) => (
        <KeyGroupRows key={group.purpose} group={group} held={held} onChanged={status.changed} />
      ))}
    </div>
  )
}

interface KeyGroupProps {
  group: KeyGroup
  /** The names the core holds a key under, or null while it has not said. */
  held: ReadonlySet<SecretName> | null
  /** Called once a key was saved or removed, for the core to be asked again. */
  onChanged: () => void
}

/** The keys of one purpose under its name, with what Kuroko needs of them. */
function KeyGroupRows({ group, held, onChanged }: KeyGroupProps) {
  const heading = `keys-${group.purpose}`
  return (
    <section aria-labelledby={heading} className="space-y-4">
      <div className="space-y-1">
        <h2 id={heading} className="text-ui font-medium text-fg-3">
          {group.label}
        </h2>
        <p className="max-w-prose text-body text-fg-2">{group.about}</p>
      </div>
      <ul className="space-y-5">
        {group.kinds.map((kind) => (
          <KeyRow key={kind.name} kind={kind} saved={held && held.has(kind.name)} onChanged={onChanged} />
        ))}
      </ul>
    </section>
  )
}

interface KeyRowProps {
  kind: KeyKind
  /** Whether the core holds this key, or null while it has not said. */
  saved: boolean | null
  onChanged: () => void
}

/**
 * The requests a field for a key makes of the vault, one at a time: whether one is under way, and why the last was refused.
 * `ask` resolves once the request was answered, and calls `onDone` first when the shell did what was asked.
 */
export function useKeyRequest(onDone: () => void) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const ask = async (request: Promise<VaultReply>): Promise<void> => {
    setBusy(true)
    setProblem(null)
    const reply = await request.catch((): VaultReply => {
      // The shell logs why it refused a request. Nothing of this one is logged from here, where the key was typed.
      log("error", "settings", "key request not carried")
      return { ok: false, message: t("Kuroko did not answer, so nothing was changed. Try again.") }
    })
    setBusy(false)
    if (!reply.ok) {
      setProblem(reply.message)
      return
    }
    onDone()
  }
  return { busy, problem, ask }
}

/** One key: whether it is saved, a field to paste it into, the way to remove it, and what its provider keeps. */
function KeyRow({ kind, saved, onChanged }: KeyRowProps) {
  const [typed, setTyped] = useState("")
  const heading = `key-${kind.name}`
  const { busy, problem, ask } = useKeyRequest(() => {
    setTyped("")
    onChanged()
  })

  return (
    <li>
      <form
        aria-labelledby={heading}
        className="space-y-1.5"
        onSubmit={(event) => {
          event.preventDefault()
          void ask(api.invoke("vault:set", { name: kind.name, value: typedKey(typed) }))
        }}
      >
        <div className="flex items-baseline gap-2">
          <h3 id={heading} className="min-w-0 flex-1 text-content font-medium text-fg">
            {kind.provider}
          </h3>
          {saved !== null && (
            <span role="status" className={saved ? "text-ui text-emerald-300" : "text-ui text-fg-3"}>
              {saved ? t("Saved") : t("Not set")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <input
            type="password"
            aria-label={t("{provider} key", { provider: kind.provider })}
            className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={saved ? t("Paste another key to replace the saved one") : t("Paste the key")}
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" variant="secondary" size="md" disabled={busy || typedKey(typed) === ""}>
            {t("Save")}
          </Button>
          {saved && (
            <Button variant="ghost" size="md" disabled={busy} onClick={() => void ask(api.invoke("vault:remove", { name: kind.name }))}>
              {t("Remove")}
            </Button>
          )}
        </div>
        <p className="max-w-prose text-ui text-fg-3">{kind.data}</p>
        {problem && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {problem}
          </p>
        )}
      </form>
    </li>
  )
}
