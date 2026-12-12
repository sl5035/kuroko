import { useId, useState, type ReactNode } from "react"
import type { SourceName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { SourceConnectReply, SourceCredentialReply, SourceFolderReply } from "@shared/ipc"
import { api, log } from "@/lib/api"
import { core } from "@/lib/core"
import {
  afterReply,
  connectFailureInWords,
  connectingInWords,
  emptyEntry,
  folderRequest,
  isFolderSource,
  mayAdd,
  MOST_LABEL_CHARACTERS,
  sourceKind,
  typedLabel,
  typedSecrets,
  type AddEntry,
  type Source
} from "@/lib/sources"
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
  /** Whether what credential to make is said under the fields: the setup guide says it in steps of its own, above them. */
  hint?: boolean
  /** The form's own button, which stands beside the fields. */
  children: ReactNode
}

/** A field for each secret of a source, named as the source names it, and under them what credential to make there. */
function SecretFields({ source, slots, typed, onTyped, hint = true, children }: SecretFieldsProps) {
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
      {hint && kind && <p className="max-w-prose text-ui text-fg-3">{kind.credential}</p>}
    </>
  )
}

interface ConsentProps {
  /** What the source's terms have the user told before an account of it is added, and the words of the box that agrees. */
  notice: { text: string; agreement: string }
  agreed: boolean
  onAgreed: (agreed: boolean) => void
}

/** The notice of a source whose terms ask for consent, and the box the user ticks to agree to it. */
function Consent({ notice, agreed, onAgreed }: ConsentProps) {
  const id = useId()
  return (
    <>
      <p id={id} className="max-w-prose text-body text-fg-2">
        {notice.text}
      </p>
      <label className="flex max-w-prose items-start gap-2 text-body text-fg">
        <input
          type="checkbox"
          // Level with the first line of an agreement that wraps: a box of 14 px on a line of 20.
          className="mt-[3px] h-3.5 w-3.5 shrink-0 accent-white [color-scheme:dark]"
          checked={agreed}
          onChange={(event) => onAgreed(event.target.checked)}
          aria-describedby={id}
        />
        <span>{notice.agreement}</span>
      </label>
    </>
  )
}

/**
 * What a form that adds an account of a source holds, and the request it makes. The credential goes to the shell with the
 * request and never comes back: what was typed is dropped from the window once the shell took it, and the box with it.
 */
function useAddSource(source: SourceName, onAdded: (notice: string | null) => void) {
  const [name, setName] = useState("")
  const [entry, setEntry] = useState<AddEntry>(emptyEntry)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // What the shell said of the account it made last, until another is added or another source chosen.
  const [notice, setNotice] = useState<string | null>(null)
  const kind = sourceKind(source)
  const slots = Object.keys(kind?.secrets ?? {})
  const secrets = typedSecrets(slots, entry.typed)
  // A window never names a path: the shell's own dialog chooses the folder, and the form has no secret to take.
  const folder = isFolderSource(source)
  // Neither the button nor Enter in a field sends before every secret is typed and, where the source asks, the box is ticked.
  const ready = folder || mayAdd(kind, secrets, entry.agreed)

  const send = (): Promise<SourceFolderReply> | null => {
    if (folder) return api.invoke("sources:add-folder", folderRequest(name))
    return secrets === null || !ready ? null : api.invoke("sources:connect", { source, label: typedLabel(name, source), secrets })
  }

  const add = async (): Promise<void> => {
    const sent = send()
    if (sent === null) return
    setBusy(true)
    setProblem(null)
    setNotice(null)
    const reply = await sent.catch((): SourceConnectReply => {
      // The shell logs why it refused a request. Nothing of this one is logged from here, where the credential was typed.
      log("error", "settings", "source request not carried")
      return { ok: false, error: { code: "internal" } }
    })
    setBusy(false)
    // The dialog was cancelled: the core was asked nothing, and the form stays as it was.
    if ("cancelled" in reply) return
    const { emptied, check } = afterReply(reply)
    if (emptied) {
      setEntry(emptyEntry())
      setName("")
    }
    if (!reply.ok) {
      setProblem(connectFailureInWords(reply))
      return
    }
    const said = reply.notice ?? null
    setNotice(said)
    // Asked and not waited for: the new account's row says how its check went.
    if (check) void core.call("sources.check", { accountId: reply.accountId })
    onAdded(said)
  }

  /** Drops what was typed and agreed to: a credential typed for one source is none for another, and so is a consent given for it. */
  const empty = (): void => {
    setEntry(emptyEntry())
    setNotice(null)
  }

  return { name, setName, entry, setEntry, busy, problem, notice, kind, slots, folder, ready, add, empty }
}

/** What went wrong with the last request of a form that adds a source, and what the shell said of the account it made. */
function AddOutcome({ problem, notice }: { problem: string | null; notice: string | null }) {
  return (
    <>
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
    </>
  )
}

interface AddSourceProps {
  /** The sources the panel offers, of which there is at least one: the form starts on the first. */
  offered: readonly SourceName[]
  /** Called once a source was connected, for the core to be asked again. */
  onAdded: () => void
}

/** Adds an account of a source the user chooses among those offered, once they agreed to its notice where its terms ask for consent. */
export function AddSource({ offered, onAdded }: AddSourceProps) {
  const id = useId()
  const [source, setSource] = useState(offered[0])
  const { name, setName, entry, setEntry, busy, problem, notice, kind, slots, folder, ready, add, empty } = useAddSource(source, onAdded)

  const choose = (chosen: string): void => {
    const next = offered.find((one) => one === chosen)
    if (next === undefined) return
    setSource(next)
    empty()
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
          placeholder={folder ? t("The folder's name") : typedLabel("", source)}
          maxLength={MOST_LABEL_CHARACTERS}
        />
      </div>
      {kind?.notice && (
        <Consent notice={kind.notice} agreed={entry.agreed} onAgreed={(agreed) => setEntry((before) => ({ ...before, agreed }))} />
      )}
      <SecretFields source={source} slots={slots} typed={entry.typed} onTyped={(typed) => setEntry((before) => ({ ...before, typed }))}>
        <Button type="submit" variant="secondary" size="md" disabled={busy || !ready}>
          {folder ? t("Choose a folder…") : t("Add")}
        </Button>
      </SecretFields>
      <AddOutcome problem={problem} notice={notice} />
    </form>
  )
}

interface ConnectSourceProps {
  source: SourceName
  /** The id of the heading the form is named by: the step of the setup guide it stands in. */
  labelledBy: string
  /** Whether the account is given a name of its own, which tells it from another of the same source. */
  named: boolean
  /** Called once the source was connected, with what the shell said of the account it made: the guide shows it once the form has gone. */
  onAdded: (notice: string | null) => void
}

/**
 * The setup guide's form for an account of one source, whose steps above it say what credential to make: the fields for its
 * secrets, after its notice where its terms ask for consent, or the button that chooses a folder.
 */
export function ConnectSource({ source, labelledBy, named, onAdded }: ConnectSourceProps) {
  const id = useId()
  const { name, setName, entry, setEntry, busy, problem, notice, kind, slots, folder, ready, add } = useAddSource(source, onAdded)
  return (
    <form
      aria-labelledby={labelledBy}
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        void add()
      }}
    >
      {named && (
        <div className="flex items-center gap-2">
          <label htmlFor={`${id}-name`} className="text-body text-fg-2">
            {t("Name")}
          </label>
          <input
            id={`${id}-name`}
            type="text"
            className={cn(FIELD_LOOK, "h-8 min-w-0 flex-1")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={folder ? t("The folder's name") : typedLabel("", source)}
            maxLength={MOST_LABEL_CHARACTERS}
          />
        </div>
      )}
      {kind?.notice && (
        <Consent notice={kind.notice} agreed={entry.agreed} onAgreed={(agreed) => setEntry((before) => ({ ...before, agreed }))} />
      )}
      <SecretFields
        source={source}
        slots={slots}
        typed={entry.typed}
        onTyped={(typed) => setEntry((before) => ({ ...before, typed }))}
        hint={false}
      >
        <Button type="submit" variant={ready ? "primary" : "secondary"} size="md" disabled={busy || !ready}>
          {folder ? t("Choose a folder…") : t("Connect")}
        </Button>
      </SecretFields>
      <AddOutcome problem={problem} notice={notice} />
    </form>
  )
}

interface ReplaceCredentialProps {
  source: Source
  /** Told what the shell answered, and nothing as a request is sent: the row says what became of the last one. */
  onAnswered: (reply: SourceCredentialReply | null) => void
  /** Called once the shell took the credential, for the core to be asked again. */
  onReplaced: () => void
}

/**
 * Hands over a credential in place of an account's own. It goes to the shell with the request and never comes back, and
 * the shell answers only once the core uses it or has refused it: the row's other controls are not kept waiting for that.
 */
export function ReplaceCredential({ source, onAnswered, onReplaced }: ReplaceCredentialProps) {
  const id = useId()
  const [typed, setTyped] = useState<Typed>({})
  const [busy, setBusy] = useState(false)
  const { accountId } = source
  const slots = source.secrets.map(({ slot }) => slot)
  const secrets = typedSecrets(slots, typed)

  const replace = async (): Promise<void> => {
    if (secrets === null) return
    setBusy(true)
    onAnswered(null)
    const reply = await api.invoke("sources:replace-credential", { accountId, secrets }).catch((): SourceCredentialReply => {
      // The shell logs why it refused a request. Nothing of this one is logged from here, where the credential was typed.
      log("error", "settings", "source request not carried")
      return { ok: false, error: { code: "internal" } }
    })
    setBusy(false)
    onAnswered(reply)
    // Held against the account as it was drawn when the request was sent: whether a check had named anybody for it then.
    const { emptied, check } = afterReply(reply, source)
    if (emptied) setTyped({})
    // Asked and not waited for: the row says how the check went.
    if (check) void core.call("sources.check", { accountId })
    if (reply.ok) onReplaced()
  }

  return (
    <form
      aria-labelledby={`${id}-heading`}
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        void replace()
      }}
    >
      <h3 id={`${id}-heading`} className="text-ui font-medium text-fg-3">
        {t("Replace the credential of {label}", { label: source.label })}
      </h3>
      <SecretFields source={source.source} slots={slots} typed={typed} onTyped={setTyped}>
        <Button type="submit" variant="secondary" size="md" disabled={busy || secrets === null}>
          {t("Replace")}
        </Button>
      </SecretFields>
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p aria-live="polite" className="max-w-prose text-ui text-fg-3 empty:!mt-0">
        {busy && t("Kuroko is checking the new credential with the source. This can take a few minutes while it is reading.")}
      </p>
    </form>
  )
}
