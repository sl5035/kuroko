import { useState } from "react"
import { t } from "@shared/i18n"
import type { VaultReply } from "@shared/ipc"
import { api, log } from "@/lib/api"
import { useCoreCall } from "@/lib/core"
import { KEY_KINDS, typedKey, type KeyKind } from "@/lib/keys"
import { Button } from "@/components/ui/button"

/**
 * The user's own keys, one row for each provider. A key goes from here to the shell and never comes back: whether one
 * is saved is what the core says it holds.
 */
export function SettingsKeys() {
  const status = useCoreCall("secrets.status", {})
  const held = status.data && new Set(status.data.secrets.filter(({ set }) => set).map(({ name }) => name))

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Kuroko works with your own keys. A key you save is sealed with your Mac's Keychain and handed to Kuroko's core. It is never shown again."
        )}
      </p>
      {status.data === null && status.error && (
        <p className="max-w-prose text-body text-amber-200">
          {t(
            "Kuroko's core is not answering ({code}), so it can't say which keys are saved. A key you save now reaches it when it starts.",
            {
              code: status.error.code
            }
          )}
        </p>
      )}
      <ul className="space-y-5">
        {KEY_KINDS.map((kind) => (
          <KeyRow key={kind.name} kind={kind} saved={held ? held.has(kind.name) : null} onChanged={status.reload} />
        ))}
      </ul>
    </div>
  )
}

interface KeyRowProps {
  kind: KeyKind
  /** Whether the core holds this key, or null while it has not said. */
  saved: boolean | null
  /** Called once a key was saved or removed, for the core to be asked again. */
  onChanged: () => void
}

/** One key: whether it is saved, a field to paste it into, and the way to remove it. */
function KeyRow({ kind, saved, onChanged }: KeyRowProps) {
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const heading = `key-${kind.name}`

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
    setTyped("")
    onChanged()
  }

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
          <h2 id={heading} className="text-content font-medium text-fg">
            {kind.provider}
          </h2>
          <span className="min-w-0 flex-1 text-ui text-fg-3">{kind.use}</span>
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
            className="h-8 min-w-0 flex-1 rounded-md border border-white/[0.12] bg-white/5 px-2.5 text-body text-white placeholder:text-fg-4 focus:border-accent/70 focus:outline-none"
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
        {problem && (
          <p role="alert" className="selectable max-w-prose text-body text-amber-200">
            {problem}
          </p>
        )}
      </form>
    </li>
  )
}
