import { useId, useState } from "react"
import { t } from "@shared/i18n"
import type { SourceCredentialReply } from "@shared/ipc"
import { api } from "@/lib/api"
import { core } from "@/lib/core"
import { useAccountAction, type AccountAction } from "@/lib/sourceActions"
import {
  accountControls,
  accountIsWell,
  accountStateInWords,
  candidateInWords,
  codeCopyInWords,
  confirmHeldSweeps,
  CONTROL_METHODS,
  credentialInWords,
  credentialReplyInWords,
  failuresInWords,
  holdingsInWords,
  isFolderSource,
  lastReadInWords,
  percentDone,
  preparingInWords,
  readingInWords,
  removalInWords,
  runFailureInWords,
  sourceKind,
  streamFactsInWords,
  streamInWords,
  SWEEP_HELD_IN_WORDS,
  sweepFailureInWords,
  sweepHeldInWords,
  whenReadInWords,
  type AccountControl,
  type Source
} from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"
import { ReplaceCredential } from "./SettingsSourceCredential"
import { ChooseWhatToRead } from "./SettingsSourceSetup"

// A line for each control a row can have, which the compiler asks for.
const CONTROL_NAMES: Record<AccountControl, string> = {
  check: t("Check the credential"),
  pause: t("Pause"),
  resume: t("Resume"),
  readAgain: t("Read again"),
  confirmSweep: t("Ask about the missing items"),
  choose: t("Choose what to read…"),
  replace: t("Replace the credential…"),
  remove: t("Remove…")
}
// A folder's account holds no credential: its check asks whether Kuroko may read the folder, and whether it is still there.
const FOLDER_CONTROL_NAMES: Record<AccountControl, string> = { ...CONTROL_NAMES, check: t("Check the folder") }

/** What a button of the row opens under the buttons, one at a time. */
type Opened = "choose" | "replace" | "remove"

interface SourceAccountProps {
  source: Source
  now: Date
  /** Called once something asked of the account was done, for the core to be asked again. */
  onChanged: () => void
}

/**
 * An account the core runs: how it stands, who its credential acts as, what its check found, what was read, the sweeps held back,
 * and its controls.
 */
export function SourceAccount({ source, now, onChanged }: SourceAccountProps) {
  const heading = useId()
  const requests = useAccountAction(onChanged)
  const [open, setOpen] = useState<Opened | null>(null)
  // What the shell answered to the credential last handed over in place of the account's own: whether one was saved no listing says.
  const [replaced, setReplaced] = useState<SourceCredentialReply | null>(null)
  // That answer is said until the row's next request, which is heard of here as it begins.
  const action: AccountAction = {
    ...requests,
    run: (request, done) => {
      setReplaced(null)
      return requests.run(request, done)
    }
  }
  const { accountId } = source
  const controls = accountControls(source)
  const buttons = controls?.buttons ?? []
  const names = isFolderSource(source.source) ? FOLDER_CONTROL_NAMES : CONTROL_NAMES
  // The form is there for an account that is still to be set up, and where its button opened it, for as long as the row has that button.
  const choosing = controls?.choosing === true || (open === "choose" && buttons.some(({ control }) => control === "choose"))
  const credential = credentialInWords(source, now)
  const candidate = candidateInWords(source)
  const replacement = replaced && credentialReplyInWords(replaced)
  const failures = failuresInWords(source.failures)
  const offered = source.check?.answer?.containers ?? []
  const heldSweeps = source.streams.map((stream) => sweepHeldInWords(stream, offered)).filter((words) => words !== null)
  const whenRead = whenReadInWords(source)
  const ask = (control: keyof typeof CONTROL_METHODS, done?: string): void =>
    void action.run(() => core.call(CONTROL_METHODS[control], { accountId }), done)
  const toggle = (opened: Opened): void => setOpen(open === opened ? null : opened)
  // What pressing each control does. A read that was asked for changes nothing the core lists, and the source's answers about
  // the missing items come later, so the row says that each was asked for.
  const press: Record<AccountControl, () => void> = {
    check: () => ask("check"),
    pause: () => ask("pause"),
    resume: () => ask("resume"),
    readAgain: () => ask("readAgain", t("Asked to read again.")),
    confirmSweep: () =>
      void action.run(
        () => confirmHeldSweeps((sweep) => core.call("sources.confirmSweep", sweep), source),
        t("Asking the source about the missing items.")
      ),
    choose: () => toggle("choose"),
    replace: () => toggle("replace"),
    remove: () => toggle("remove")
  }
  // Whether what a button opens is open, for the buttons that open something.
  const expanded: Partial<Record<AccountControl, boolean>> = {
    choose: open === "choose",
    replace: open === "replace",
    remove: open === "remove"
  }
  return (
    <section aria-labelledby={heading} className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h2 id={heading} className="selectable min-w-0 truncate text-content font-medium text-fg">
          {source.label}
        </h2>
        <span className="min-w-0 flex-1 truncate text-ui text-fg-3">{sourceKind(source.source)?.name ?? source.source}</span>
        <span role="status" className={cn("shrink-0 text-ui", accountIsWell(source, now) ? "text-emerald-300" : "text-fg-3")}>
          {accountStateInWords(source)}
        </span>
      </div>
      {source.identity && <p className="selectable text-body text-fg-2">{t("Acts as {name}", { name: source.identity.name })}</p>}
      {credential && (
        <p className={credential.wrong ? "selectable max-w-prose text-body text-amber-200" : "selectable max-w-prose text-body text-fg-2"}>
          {credential.words}
        </p>
      )}
      {candidate && <p className="selectable max-w-prose text-body text-fg-2">{candidate}</p>}
      {source.configured && <p className="text-body text-fg-2">{holdingsInWords(source)}</p>}
      {source.reading ? (
        <ProgressFromTheStart label={t("Reading")} fraction={source.reading.fraction} words={readingInWords(source.reading)} />
      ) : (
        source.preparing && (
          <ProgressFromTheStart
            label={t("Getting ready for search")}
            fraction={source.preparing.fraction}
            words={preparingInWords(source.preparing)}
          />
        )
      )}
      {whenRead && <p className="max-w-prose text-body text-fg-2">{whenRead}</p>}
      {failures && <p className="text-body text-amber-200">{failures}</p>}
      <SourceStreams source={source} now={now} />
      <SourceCode source={source} now={now} />
      {heldSweeps.length > 0 && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {[...heldSweeps, SWEEP_HELD_IN_WORDS].join(" ")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {buttons.map(({ control, off }) => (
          <Button key={control} size="sm" aria-expanded={expanded[control]} disabled={off || action.busy} onClick={press[control]}>
            {names[control]}
          </Button>
        ))}
      </div>
      {choosing && <ChooseWhatToRead source={source} action={action} now={now} />}
      {open === "replace" && <ReplaceCredential source={source} onAnswered={setReplaced} onReplaced={onChanged} />}
      {open === "remove" && <RemoveAccount source={source} action={action} onKept={() => setOpen(null)} />}
      {/* Both always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
      <p aria-live="polite" className="selectable max-w-prose text-body text-fg-2 empty:!mt-0">
        {replacement && !replacement.wrong && replacement.words}
      </p>
      {replacement?.wrong && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {replacement.words}
        </p>
      )}
      <p aria-live="polite" className="text-body text-fg-2 empty:!mt-0">
        {action.done}
      </p>
      {action.failure && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {action.failure}
        </p>
      )}
    </section>
  )
}

interface ProgressProps {
  label: string
  /** The share done, from 0 to 1; null where the core cannot tell, which draws no bar. */
  fraction: number | null
  words: string
}

/**
 * How far the account's first read has got, or after it the work that makes what it brought searchable: a bar where the share
 * is known, and words that say the time left.
 */
function ProgressFromTheStart({ label, fraction, words }: ProgressProps) {
  return (
    <div className="max-w-prose space-y-1.5">
      {fraction !== null && (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percentDone(fraction)}
          aria-valuetext={words}
          className="h-1 overflow-hidden rounded-full bg-white/[0.08]"
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-500 ease-out motion-reduce:transition-none"
            style={{ width: `${fraction * 100}%` }}
          />
        </div>
      )}
      <p className="text-body text-fg-2">{words}</p>
    </div>
  )
}

interface RemoveAccountProps {
  source: Source
  /** The row's own requests: the removal is one of them, so it waits for the others and is refused where they are. */
  action: AccountAction
  onKept: () => void
}

/** Removing asks first, and says what goes with the account and where a copy of what was read can stay. */
function RemoveAccount({ source, action, onKept }: RemoveAccountProps) {
  return (
    <div className="space-y-2">
      <p className="selectable max-w-prose text-body text-fg-2">{removalInWords(source)}</p>
      <div className="flex gap-2">
        <Button variant="secondary" size="md" disabled={action.busy} onClick={onKept}>
          {t("Keep it")}
        </Button>
        <Button
          variant="danger"
          size="md"
          className="min-w-0"
          disabled={action.busy}
          onClick={() => void action.run(() => api.invoke("sources:remove", { accountId: source.accountId }))}
        >
          <span className="truncate">{t("Remove {label}", { label: source.label })}</span>
        </Button>
      </div>
    </div>
  )
}

/**
 * The streams of one source: when each was last read through, how its reading stands, and that its last run, or its last look for
 * deleted items, failed where one did.
 */
export function SourceStreams({ source, now }: { source: Source; now: Date }) {
  if (source.streams.length === 0) return null
  const offered = source.check?.answer?.containers ?? []
  return (
    <Table>
      <thead>
        <tr>
          <ColumnName>{t("Stream")}</ColumnName>
          <ColumnName>{t("Last read")}</ColumnName>
        </tr>
      </thead>
      <tbody>
        {source.streams.map((stream) => {
          const failure = runFailureInWords(stream.lastError)
          const sweepFailure = sweepFailureInWords(stream.sweepFailed)
          return (
            <tr key={stream.stream}>
              <RowName>{streamInWords(stream.stream, offered)}</RowName>
              <Cell>
                {lastReadInWords(stream.lastOkAt, now)}
                {streamFactsInWords(stream, source, now).map((fact) => (
                  <span key={fact} className="ml-3 text-fg-3">
                    {fact}
                  </span>
                ))}
                {failure && <span className="ml-3 text-amber-200">{failure}</span>}
                {sweepFailure && <span className="ml-3 text-amber-200">{sweepFailure}</span>}
              </Cell>
            </tr>
          )
        })}
      </tbody>
    </Table>
  )
}

/** The copies of one source's code: which commit each holds, how far its reading has got, or why it cannot be read. */
function SourceCode({ source, now }: { source: Source; now: Date }) {
  if (source.code.length === 0) return null
  const offered = source.check?.answer?.containers ?? []
  return (
    <Table>
      <thead>
        <tr>
          <ColumnName>{t("Code")}</ColumnName>
          <ColumnName>{t("Copy on this Mac")}</ColumnName>
        </tr>
      </thead>
      <tbody>
        {source.code.map((copy) => {
          const { words, wrong } = codeCopyInWords(copy, now)
          return (
            <tr key={copy.container}>
              <RowName>{streamInWords(copy.container, offered)}</RowName>
              <Cell>{wrong ? <span className="whitespace-normal text-amber-200">{words}</span> : words}</Cell>
            </tr>
          )
        })}
      </tbody>
    </Table>
  )
}
