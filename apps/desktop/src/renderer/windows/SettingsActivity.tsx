import { useState } from "react"
import { ChevronRight } from "lucide-react"
import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { readRows, type ReadRow } from "@/lib/activity"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { useRefreshWhileVisible } from "@/lib/hooks"
import { unreadOf } from "@/lib/unread"
import { usageSince } from "@/lib/usage"
import { cn } from "@/lib/utils"
import { SettingsUnread } from "./SettingsUnread"

type Read = MethodResult<"audit.reads">["reads"][number]

/** How often the core is asked again while the window is in sight: no event says that the memory was read. */
const REFRESH_MS = 5_000
/** The most entries the list holds: the newest. */
const MOST_LISTED = 50

/** What was read from Kuroko's memory in the last seven days, newest first: an entry for each answer, or for reads that served none. */
export function SettingsActivity() {
  // From a day's first moment, as Usage counts: a time read at each render would be a new call at each render.
  const reads = useCoreCall("audit.reads", { since: usageSince(new Date()).week, limit: MOST_LISTED })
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
