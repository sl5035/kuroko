import { useCallback, useState } from "react"
import { ChevronRight } from "lucide-react"
import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { readRows, sentRows, type ReadRow, type SentRow } from "@/lib/activity"
import { useCoreCall, useCoreSettings, useCoreStatus } from "@/lib/core"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { unreadOf } from "@/lib/unread"
import { usageSince } from "@/lib/usage"
import { cn } from "@/lib/utils"
import { SettingsUnread } from "./SettingsUnread"

type Read = MethodResult<"audit.reads">["reads"][number]

/** How often the core is asked again while the window is in sight: no event says that anything was sent or read. */
const REFRESH_MS = 5_000
/** The most entries the list of reads holds: the newest. */
const MOST_LISTED = 50

/**
 * What was sent from this Mac in the last seven days, by provider and kind, and what was read from Kuroko's memory,
 * newest first: an entry for each answer, or for reads that served none.
 */
export function SettingsActivity() {
  // From a day's first moment, as Usage counts: a time read at each render would be a new call at each render.
  const since = usageSince(new Date()).week
  return (
    <div className="space-y-8">
      <Sent since={since} />
      <ReadFromMemory since={since} />
    </div>
  )
}

/**
 * A row for each provider and kind of thing sent at `since` or later, and under them, always, what the list leaves out. The row of
 * what was sent to be read for search says how far that reading has come, once the core's health has said.
 */
function Sent({ since }: { since: string }) {
  const sends = useCoreCall("audit.sends", { since })
  const keys = useCoreCall("secrets.status", {})
  const health = useCoreCall("health", {})
  const settings = useCoreSettings()
  const reading = health.data?.notes ?? null
  const rows =
    sends.data && keys.data && settings.data ? sentRows(sends.data, keys.data.secrets, settings.data.settings, new Date(), reading) : null
  const unread = unreadOf(useCoreStatus(), { data: rows, error: sends.error ?? keys.error ?? settings.error })
  const retry = (): void => {
    sends.reload()
    keys.reload()
    settings.reload()
  }
  const refresh = useCallback((): void => {
    sends.reload()
    health.reload()
  }, [sends.reload, health.reload])
  useRefreshWhileVisible(refresh, REFRESH_MS)

  return (
    <section aria-labelledby="activity-sent" className="space-y-4">
      <h2 id="activity-sent" className="text-ui font-medium text-fg-3">
        {t("Sent from this Mac, the last seven days")}
      </h2>
      <SettingsUnread unread={unread} retry={retry} />
      {rows && <Sends rows={rows} />}
      <p className="max-w-prose text-ui text-fg-3">
        {t(
          "Not listed: the reads of your connected sources, the lists of models asked for under Models, and the checks under Diagnostics, which carry a key or a credential and no text or audio of yours."
        )}
      </p>
    </section>
  )
}

/** Each provider and kind of thing sent, or a line when there is none. */
function Sends({ rows }: { rows: SentRow[] }) {
  if (rows.length === 0) return <p className="text-body text-fg-3">{t("Nothing was sent in the last seven days.")}</p>
  return (
    <ul className="text-body">
      {rows.map((row, index) => (
        <li key={index} className="space-y-0.5 py-2">
          <span className="block text-fg">
            <span className="text-fg-3">{row.to}</span>
            {` · ${row.what}`}
          </span>
          {row.count !== null && <span className="block text-fg-3">{row.last === null ? row.count : `${row.count} · ${row.last}`}</span>}
          {row.note !== null && <span className="block max-w-prose text-ui text-fg-3">{row.note}</span>}
        </li>
      ))}
    </ul>
  )
}

/** What was read from Kuroko's memory at `since` or later, newest first: an entry for each answer, or for reads that served none. */
function ReadFromMemory({ since }: { since: string }) {
  const reads = useCoreCall("audit.reads", { since, limit: MOST_LISTED })
  const unread = unreadOf(useCoreStatus(), reads)
  useRefreshWhileVisible(reads.reload, REFRESH_MS)

  return (
    <section aria-labelledby="activity-reads" className="space-y-4">
      <h2 id="activity-reads" className="text-ui font-medium text-fg-3">
        {t("Read from Kuroko's memory, the last seven days")}
      </h2>
      <SettingsUnread unread={unread} retry={reads.reload} />
      {reads.data && <Reads reads={reads.data.reads} />}
    </section>
  )
}

/** What tells an entry apart across the refreshes: its reader, and the answer it served or the moment of reads that served none. */
function entryKey({ actor, purposeRef, at }: Read): string {
  return JSON.stringify([actor, purposeRef, purposeRef === null ? at : null])
}

/** Each entry the core lists, or a line when there is none, and under a full list that older entries are left out. */
function Reads({ reads }: { reads: Read[] }) {
  if (reads.length === 0) return <p className="text-body text-fg-3">{t("Nothing was read in the last seven days.")}</p>
  const rows = readRows(reads, new Date())
  return (
    <>
      <ul className="text-body">
        {rows.map((row, index) => (
          <ReadEntry key={entryKey(reads[index])} row={row} />
        ))}
      </ul>
      {reads.length === MOST_LISTED && (
        <p className="text-body text-fg-3">{t("Only the newest {count} are listed.", { count: MOST_LISTED })}</p>
      )}
    </>
  )
}

/** One entry: who read and for what, when, and how many excerpts from where. Opened, each excerpt by its source and title now. */
function ReadEntry({ row }: { row: ReadRow }) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="-mx-2.5 flex w-[calc(100%+1.25rem)] items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.06]"
      >
        <ChevronRight
          aria-hidden
          className={cn("mt-1 h-3.5 w-3.5 shrink-0 text-fg-4 motion-safe:transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="block text-fg">
            <span className="text-fg-3">{row.who}</span>
            {` · ${row.why}`}
          </span>
          <span className="block text-fg-3">{`${row.when} · ${row.count}`}</span>
        </span>
      </button>
      {open && (
        <ul className="selectable animate-fade-in space-y-1 pb-2 pl-[22px] text-ui text-fg-2">
          {row.excerpts.map((excerpt, index) => (
            <li key={index}>{excerpt}</li>
          ))}
        </ul>
      )}
    </li>
  )
}
