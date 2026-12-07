import { useId } from "react"
import { t } from "@shared/i18n"
import {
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
  type Source
} from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"

/** An account the core runs: its name and kind, how it stands, who its credential acts as, what its check found, and what was read. */
export function SourceAccount({ source, now }: { source: Source; now: Date }) {
  const heading = useId()
  const credential = credentialInWords(source, now)
  const candidate = candidateInWords(source)
  const failures = failuresInWords(source.failures)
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
