import { useId, useState } from "react"
import { t } from "@shared/i18n"
import { core } from "@/lib/core"
import { useAccountAction } from "@/lib/sourceActions"
import {
  accountControls,
  accountIsWell,
  accountStateInWords,
  candidateInWords,
  credentialInWords,
  failuresInWords,
  holdingsInWords,
  lastReadInWords,
  runFailureInWords,
  sourceKind,
  streamFactsInWords,
  streamInWords,
  type AccountControl,
  type Source
} from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"
import { ChooseWhatToRead } from "./SettingsSourceSetup"

// A line for each control a row can have, which the compiler asks for.
const CONTROL_NAMES: Record<AccountControl, string> = {
  check: t("Check the credential"),
  pause: t("Pause"),
  resume: t("Resume"),
  readAgain: t("Read again"),
  choose: t("Choose what to read…")
}

interface SourceAccountProps {
  source: Source
  now: Date
  /** Called once something asked of the account was done, for the core to be asked again. */
  onChanged: () => void
}

/** An account the core runs: how it stands, who its credential acts as, what its check found, what was read, and its controls. */
export function SourceAccount({ source, now, onChanged }: SourceAccountProps) {
  const heading = useId()
  const action = useAccountAction(onChanged)
  const [open, setOpen] = useState(false)
  const { accountId } = source
  const controls = accountControls(source)
  const buttons = controls?.buttons ?? []
  // The form is there for an account that is still to be set up, and where its button opened it, for as long as the row has that button.
  const choosing = controls?.choosing === true || (open && buttons.some(({ control }) => control === "choose"))
  const credential = credentialInWords(source, now)
  const candidate = candidateInWords(source)
  const failures = failuresInWords(source.failures)
  const ask = (method: "sources.check" | "sources.pause" | "sources.resume" | "sources.syncNow", done?: string): void =>
    void action.run(() => core.call(method, { accountId }), done)
  // What pressing each control does. A read that was asked for changes nothing the core lists, so the row says that it was.
  const press: Record<AccountControl, () => void> = {
    check: () => ask("sources.check"),
    pause: () => ask("sources.pause"),
    resume: () => ask("sources.resume"),
    readAgain: () => ask("sources.syncNow", t("Asked to read again.")),
    choose: () => setOpen(!open)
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
      {failures && <p className="text-body text-amber-200">{failures}</p>}
      <SourceStreams source={source} now={now} />
      <div className="flex flex-wrap gap-2">
        {buttons.map(({ control, off }) => (
          <Button
            key={control}
            size="sm"
            aria-expanded={control === "choose" ? open : undefined}
            disabled={off || action.busy}
            onClick={press[control]}
          >
            {CONTROL_NAMES[control]}
          </Button>
        ))}
      </div>
      {choosing && <ChooseWhatToRead source={source} action={action} now={now} />}
      {/* Always there, and without room while empty: what is put into a live region that was there before is what gets announced. */}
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

/** The streams of one source: when each was last read through, how its reading stands, and that its last run failed where it did. */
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
              </Cell>
            </tr>
          )
        })}
      </tbody>
    </Table>
  )
}
