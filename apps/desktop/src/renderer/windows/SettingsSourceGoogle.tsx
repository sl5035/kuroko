import { useId, useState } from "react"
import { t } from "@shared/i18n"
import type { GoogleConnectReply } from "@shared/ipc"
import { api, log } from "@/lib/api"
import { core } from "@/lib/core"
import { afterReply, connectFailureInWords, sourceKind } from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"

interface ConnectGoogleProps {
  /** Called once an account was connected, for the core to be asked again, with what the shell said of the account it made. */
  onConnected: (notice: string | null) => void
  /**
   * The id of the heading that names the form in the setup guide, whose steps say what the form's own heading and words say
   * in Settings: with it the form is its fields and what came of them, and no more.
   */
  labelledBy?: string
}

/**
 * Connects Google: the shell signs in with the client typed here, in the system browser, and makes the account of the grant.
 * The client goes to the shell with the request and never comes back, and no token of the grant reaches this window.
 */
export function ConnectGoogle({ onConnected, labelledBy }: ConnectGoogleProps) {
  const id = useId()
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  // The shell answers once the user is done in the browser, or the sign-in's time is up.
  const [waiting, setWaiting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // What the shell said of the account it made last, until the next sign-in.
  const [notice, setNotice] = useState<string | null>(null)
  const kind = sourceKind("google")
  const words: Readonly<Record<string, string>> = kind?.secrets ?? {}
  // A half the panel has no word for is called by its slot.
  const named = (slot: "clientId" | "clientSecret"): string => words[slot] ?? slot
  // Without the blanks around a paste, as every form sends a secret.
  const client = { clientId: clientId.trim(), clientSecret: clientSecret.trim() }
  const ready = client.clientId !== "" && client.clientSecret !== ""

  const connect = async (): Promise<void> => {
    if (!ready) return
    setWaiting(true)
    setProblem(null)
    setNotice(null)
    const reply = await api.invoke("google:connect", client).catch((): GoogleConnectReply => {
      // The shell logs why it refused a request. Nothing of this one is logged from here, where the client was typed.
      log("error", "settings", "google request not carried")
      return { ok: false, error: { code: "internal" } }
    })
    setWaiting(false)
    const { emptied, check } = afterReply(reply)
    if (emptied) {
      setClientId("")
      setClientSecret("")
    }
    if (!reply.ok) {
      setProblem(connectFailureInWords(reply))
      return
    }
    const said = reply.notice ?? null
    setNotice(said)
    // Asked and not waited for: the new account's row says how its check went.
    if (check) void core.call("sources.check", { accountId: reply.accountId })
    onConnected(said)
  }

  return (
    <form
      aria-labelledby={labelledBy ?? `${id}-heading`}
      className={cn("space-y-2", labelledBy === undefined && "border-t border-white/[0.06] pt-4")}
      onSubmit={(event) => {
        event.preventDefault()
        void connect()
      }}
    >
      {labelledBy === undefined && (
        <>
          <h2 id={`${id}-heading`} className="text-ui font-medium text-fg-3">
            {t("Connect Google")}
          </h2>
          <p className="max-w-prose text-body text-fg-2">
            {t(
              "Connect opens Google in your browser, where you allow Kuroko to view your calendar's events. Kuroko reads them only while the meeting brief or the cue is on."
            )}
          </p>
        </>
      )}
      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label={named("clientId")}
          className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
          placeholder={t("Paste the {secret}", { secret: named("clientId") })}
          autoComplete="off"
          spellCheck={false}
        />
        <input
          type="password"
          aria-label={named("clientSecret")}
          className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
          value={clientSecret}
          onChange={(event) => setClientSecret(event.target.value)}
          placeholder={t("Paste the {secret}", { secret: named("clientSecret") })}
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit" variant={labelledBy !== undefined && ready ? "primary" : "secondary"} size="md" disabled={waiting || !ready}>
          {t("Connect")}
        </Button>
      </div>
      {labelledBy === undefined && kind && <p className="max-w-prose text-ui text-fg-3">{kind.credential}</p>}
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p aria-live="polite" className="max-w-prose text-ui text-fg-3 empty:!mt-0">
        {waiting && t("Waiting for Google in your browser…")}
      </p>
      {problem && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
      {notice && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {notice}
        </p>
      )}
    </form>
  )
}
