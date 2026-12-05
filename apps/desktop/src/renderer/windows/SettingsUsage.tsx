import { useCallback } from "react"
import { t } from "@shared/i18n"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { counted } from "@/lib/diagnostics"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { unreadOf } from "@/lib/unread"
import { costInWords, usageRead, usageSince, type RoleUsage, type UsagePeriods } from "@/lib/usage"
import { Cell, ColumnName, RowName, Table } from "@/components/ui/table"
import { SettingsUnread } from "./SettingsUnread"

/** How often the core is asked again while the window is in sight: no event says that a model was called. */
const REFRESH_MS = 5_000

/** The table's columns: what a row is of, then what its calls used. */
const COLUMNS: ReadonlyArray<{ name: string; numeric: boolean }> = [
  { name: t("Role"), numeric: false },
  { name: t("Calls"), numeric: true },
  { name: t("Tokens in"), numeric: true },
  { name: t("Cached"), numeric: true },
  { name: t("Tokens out"), numeric: true },
  { name: t("Cost"), numeric: true }
]

/** What the core's model calls used, by role: today, and over the last seven days. */
export function SettingsUsage() {
  const since = usageSince(new Date())
  const today = useCoreCall("usage.summary", { since: since.today })
  const week = useCoreCall("usage.summary", { since: since.week })
  const read = usageRead(today, week)
  const unread = unreadOf(useCoreStatus(), read)
  const reload = useCallback((): void => {
    today.reload()
    week.reload()
  }, [today.reload, week.reload])
  useRefreshWhileVisible(reload, REFRESH_MS)

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "What Kuroko's calls to your model providers used, by role. Costs are Kuroko's own sums at the providers' list prices, not your bill."
        )}
      </p>
      <SettingsUnread unread={unread} retry={reload} />
      {read.data && <Periods periods={read.data} />}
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
          "Cached tokens are among the tokens in: the provider read them from its cache. A cost counts only the calls Kuroko could price: one is left out when Kuroko has no price for it, or its provider did not say what it used. Where no call could be priced, the cost is unknown. Speech-to-text is not counted here."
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
