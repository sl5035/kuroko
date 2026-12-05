import { useId } from "react"
import { t } from "@shared/i18n"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { failuresInWords, holdingsInWords, lastReadInWords, runFailureInWords, sourceStateInWords, type Source } from "@/lib/sources"
import { unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"
import { SettingsUnread } from "./SettingsUnread"

/** How often the core is asked again while the window is in sight: no event says that a source was read or connected. */
const REFRESH_MS = 5_000

const STATE_LOOKS: Record<Source["status"], string> = {
  connected: "text-emerald-300",
  paused: "text-fg-3",
  error: "text-amber-200"
}

/** The sources the core is connected to, and what it has read from each. Nothing here changes one. */
export function SettingsSources() {
  const list = useCoreCall("sources.list", {})
  const unread = unreadOf(useCoreStatus(), list)
  useRefreshWhileVisible(list.reload, REFRESH_MS)

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "What Kuroko has read from each source: the events it stored, and the chunks of text cut from them, which are what search and answers read."
        )}
      </p>
      <SettingsUnread unread={unread} retry={list.reload} />
      {list.data && <Sources sources={list.data.accounts} />}
    </div>
  )
}

/** Each source the core lists, in the core's order, or how one is connected while there is none. */
function Sources({ sources }: { sources: Source[] }) {
  if (sources.length === 0) {
    return (
      <p className="selectable max-w-prose text-body text-fg-3">
        {t(
          "No source is connected yet. For now a source is connected from the command line: pnpm kuroko seed <folder> loads a workspace folder, such as the sample one in fixtures/workspaces/small."
        )}
      </p>
    )
  }
  const now = new Date()
  return (
    <>
      {sources.map((source) => (
        <SourceFacts key={source.accountId} source={source} now={now} />
      ))}
    </>
  )
}

/** One source: its name, its kind and its state, what it holds, and when each of its streams was last read. */
function SourceFacts({ source, now }: { source: Source; now: Date }) {
  const heading = useId()
  const failures = failuresInWords(source.failures)
  return (
    <section aria-labelledby={heading} className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h2 id={heading} className="selectable min-w-0 truncate text-content font-medium text-fg">
          {source.label}
        </h2>
        <span className="min-w-0 flex-1 truncate text-ui text-fg-3">{source.source}</span>
        <span role="status" className={cn("shrink-0 text-ui", STATE_LOOKS[source.status])}>
          {sourceStateInWords(source.status)}
        </span>
      </div>
      <p className="text-body text-fg-2">{holdingsInWords(source)}</p>
      {failures && <p className="text-body text-amber-200">{failures}</p>}
      {source.streams.length > 0 && (
        <Table>
          <thead>
            <tr>
              <ColumnName>{t("Stream")}</ColumnName>
              <ColumnName>{t("Last read")}</ColumnName>
            </tr>
          </thead>
          <tbody>
            {source.streams.map(({ stream, lastOkAt, lastError }) => {
              const failure = runFailureInWords(lastError)
              return (
                <tr key={stream}>
                  <RowName>{stream}</RowName>
                  <Cell>
                    {lastReadInWords(lastOkAt, now)}
                    {failure && <span className="ml-3 text-amber-200">{failure}</span>}
                  </Cell>
                </tr>
              )
            })}
          </tbody>
        </Table>
      )}
    </section>
  )
}
