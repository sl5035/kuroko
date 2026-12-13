import { useCallback } from "react"
import { t } from "@shared/i18n"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { counted } from "@/lib/diagnostics"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { unreadOf } from "@/lib/unread"
import {
  budgetWords,
  costInWords,
  durationInDigits,
  readingInWords,
  usageAndBudgetRead,
  usageRead,
  usageSince,
  type BudgetWords,
  type RoleUsage,
  type SpeechUsage,
  type UsagePeriods
} from "@/lib/usage"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"
import { SettingsUnread } from "./SettingsUnread"

/** How often the core is asked again while the window is in sight: no event says that a model was called or a stream counted. */
const REFRESH_MS = 5_000

/** The columns of the models' table: what a row is of, then what its calls used. */
const COLUMNS: ReadonlyArray<{ name: string; numeric: boolean }> = [
  { name: t("Role"), numeric: false },
  { name: t("Calls"), numeric: true },
  { name: t("Tokens in"), numeric: true },
  { name: t("Cached"), numeric: true },
  { name: t("Tokens out"), numeric: true },
  { name: t("Cost"), numeric: true }
]

/** The columns of the speech table: the provider a row is of, then what its streams came to. */
const SPEECH_COLUMNS: ReadonlyArray<{ name: string; numeric: boolean }> = [
  { name: t("Speech-to-text"), numeric: false },
  { name: t("Streams"), numeric: true },
  { name: t("Audio sent"), numeric: true },
  { name: t("Time open"), numeric: true },
  { name: t("Cost"), numeric: true }
]

/**
 * Where the cap on what Kuroko spends by itself stands, and how far the reading for search has come, then what the core's model
 * calls used, by role, and under it what its speech-to-text streams came to, by provider: today, and over the last seven days.
 */
export function SettingsUsage() {
  const since = usageSince(new Date())
  const today = useCoreCall("usage.summary", { since: since.today })
  const week = useCoreCall("usage.summary", { since: since.week })
  const budget = useCoreCall("usage.budget", {})
  const health = useCoreCall("health", {})
  const read = usageRead(today, week)
  const unread = unreadOf(useCoreStatus(), usageAndBudgetRead(read, budget))
  const reload = useCallback((): void => {
    today.reload()
    week.reload()
    budget.reload()
    health.reload()
  }, [today.reload, week.reload, budget.reload, health.reload])
  useRefreshWhileVisible(reload, REFRESH_MS)

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "What Kuroko's calls to your model providers used, by role, and what it sent your speech-to-text provider. Costs are Kuroko's own sums at the providers' list prices, not your bill. For a model outside Kuroko's own table, the prices are LiteLLM's copy of those lists, which can be wrong."
        )}
      </p>
      <SettingsUnread unread={unread} retry={reload} />
      {budget.data && <Cap words={budgetWords(budget.data)} />}
      {health.data && <p className="max-w-prose text-body text-fg-2">{readingInWords(health.data.notes)}</p>}
      {read.data && <Periods periods={read.data} />}
      {read.data && <Speech speech={read.data.speech} />}
    </div>
  )
}

/** The cap, what counted toward it and what was spent beside it, and what it pauses: a paragraph a line. */
function Cap({ words }: { words: BudgetWords }) {
  return (
    <div className="space-y-2">
      <p className="max-w-prose text-body text-fg-2">{words.cap}</p>
      <p className="max-w-prose text-body text-fg-2">{words.beside}</p>
      {words.unpriced !== null && <p className="max-w-prose text-body text-fg-2">{words.unpriced}</p>}
      <p className="max-w-prose text-body text-fg-2">{words.paused}</p>
    </div>
  )
}

/** Both periods as one table, whose columns stand under each other, or one line when no model was called in either. */
function Periods({ periods }: { periods: UsagePeriods }) {
  if (periods.today.length === 0 && periods.week.length === 0) {
    return <p className="text-body text-fg-3">{t("No model was called in the last seven days.")}</p>
  }
  return (
    <>
      <Table>
        <thead>
          <tr>
            {COLUMNS.map(({ name, numeric }) => (
              <ColumnName key={name} numeric={numeric}>
                {name}
              </ColumnName>
            ))}
          </tr>
        </thead>
        <Period name={t("Today")} roles={periods.today} />
        <Period name={t("Last seven days")} roles={periods.week} />
      </Table>
      <p className="max-w-prose text-ui text-fg-3">
        {t(
          "Cached tokens are among the tokens in: the provider read them from its cache. A cost counts only the calls Kuroko could price: one is left out when Kuroko has no price for it, or its provider did not say what it used. Where no call could be priced, the cost is unknown."
        )}
      </p>
    </>
  )
}

/** One period's rows under its name: a row for each role that was called in it. */
function Period({ name, roles }: { name: string; roles: RoleUsage[] }) {
  return (
    <tbody>
      <tr>
        <th scope="rowgroup" colSpan={COLUMNS.length} className="pb-1.5 pl-0 pt-5 text-left text-body font-medium text-fg">
          {name}
        </th>
      </tr>
      {roles.length === 0 && (
        <tr>
          <Cell span={COLUMNS.length}>
            <span className="text-fg-3">{t("No model was called.")}</span>
          </Cell>
        </tr>
      )}
      {roles.map(({ role, label, calls, inputTokens, cachedTokens, outputTokens, costUsd }) => (
        <tr key={role}>
          <RowName>{label}</RowName>
          <Cell numeric>{counted(calls)}</Cell>
          <Cell numeric>{counted(inputTokens)}</Cell>
          <Cell numeric>{counted(cachedTokens)}</Cell>
          <Cell numeric>{counted(outputTokens)}</Cell>
          <Cell numeric>{costInWords(costUsd)}</Cell>
        </tr>
      ))}
    </tbody>
  )
}

/** What speech-to-text came to in both periods as one table, or one line when no stream was opened in either. */
function Speech({ speech }: { speech: UsagePeriods["speech"] }) {
  if (speech.today.length === 0 && speech.week.length === 0) {
    return <p className="text-body text-fg-3">{t("No speech-to-text stream was opened in the last seven days.")}</p>
  }
  return (
    <>
      <Table>
        <thead>
          <tr>
            {SPEECH_COLUMNS.map(({ name, numeric }) => (
              <ColumnName key={name} numeric={numeric}>
                {name}
              </ColumnName>
            ))}
          </tr>
        </thead>
        <SpeechPeriod name={t("Today")} providers={speech.today} />
        <SpeechPeriod name={t("Last seven days")} providers={speech.week} />
      </Table>
      <p className="max-w-prose text-ui text-fg-3">
        {t(
          "A meeting opens a stream for your microphone and one for the other side, and a new one after a pause or a lost connection. Deepgram bills the audio a stream was sent, and AssemblyAI the time it was open. Kuroko prices both at the provider's pay-as-you-go list price, which your plan may not match. A cost counts only the streams Kuroko could price: one opened while Kuroko held no current price for its provider is left out, and stays so. Where no stream could be priced, the cost is unknown."
        )}
      </p>
    </>
  )
}

/** One period's rows under its name: a row for each provider a stream was opened at in it. */
function SpeechPeriod({ name, providers }: { name: string; providers: SpeechUsage[] }) {
  return (
    <tbody>
      <tr>
        <th scope="rowgroup" colSpan={SPEECH_COLUMNS.length} className="pb-1.5 pl-0 pt-5 text-left text-body font-medium text-fg">
          {name}
        </th>
      </tr>
      {providers.length === 0 && (
        <tr>
          <Cell span={SPEECH_COLUMNS.length}>
            <span className="text-fg-3">{t("No stream was opened.")}</span>
          </Cell>
        </tr>
      )}
      {providers.map(({ provider, label, streams, audioMs, openMs, costUsd }) => (
        <tr key={provider}>
          <RowName>{label}</RowName>
          <Cell numeric>{counted(streams)}</Cell>
          <Cell numeric>{durationInDigits(audioMs)}</Cell>
          <Cell numeric>{durationInDigits(openMs)}</Cell>
          <Cell numeric>{costInWords(costUsd)}</Cell>
        </tr>
      ))}
    </tbody>
  )
}
