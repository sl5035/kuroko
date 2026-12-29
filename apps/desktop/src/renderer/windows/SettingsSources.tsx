import { useId } from "react"
import { t } from "@shared/i18n"
import { useCoreCall, useCoreStatus } from "@/lib/core"
import { useEvent, useRefreshWhileVisible } from "@/lib/hooks"
import { failuresInWords, holdingsInWords, holdsCode, offeredSources, sourceStateInWords, type Source } from "@/lib/sources"
import { unreadOf } from "@/lib/unread"
import { cn } from "@/lib/utils"
import { SourceAccount, SourceStreams } from "./SettingsSourceAccount"
import { CodeSwitch } from "./SettingsSourceCode"
import { AddSource } from "./SettingsSourceCredential"
import { ConnectGoogle } from "./SettingsSourceGoogle"
import { SettingsUnread } from "./SettingsUnread"

/** How often the core is asked again while the window is in sight: no event says that a source was read. */
const REFRESH_MS = 5_000

const STATE_LOOKS: Record<Source["status"], string> = {
  connected: "text-emerald-300",
  paused: "text-fg-3",
  error: "text-amber-200"
}

/** The sources the core is connected to: how each account it runs stands, what it has read from each, and the form that adds one. */
export function SettingsSources() {
  const list = useCoreCall("sources.list", {})
  const unread = unreadOf(useCoreStatus(), list)
  // None where every source this build has is one for development: such a source is connected from the command line.
  const offered = offeredSources()
  // Google's grant is given in the browser, in a sign-in that a form of its own starts: every other source's credential is pasted.
  const pasted = offered.filter((source) => source !== "google")
  useRefreshWhileVisible(list.reload, REFRESH_MS)
  // An account that was connected, set up, checked or removed changes the list, wherever that was asked for.
  useEvent("core:event", (said) => {
    if (said.event === "sources.changed") list.changed()
  })

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "What Kuroko has read from each source: the events it stored, and the chunks of text cut from them, which are what search and answers read."
        )}
      </p>
      <SettingsUnread unread={unread} retry={list.reload} />
      {list.data && <Sources sources={list.data.accounts} onChanged={list.changed} />}
      {list.data && holdsCode(list.data.accounts) && <CodeSwitch />}
      {/* Drawn also while the list is not: the form holds what is typed into it, and the shell answers for a core that is away. */}
      {pasted.length > 0 && <AddSource offered={pasted} onAdded={list.changed} />}
      {offered.includes("google") && <ConnectGoogle onConnected={list.changed} />}
    </div>
  )
}

interface SourcesProps {
  sources: Source[]
  onChanged: () => void
}

/** Each source the core lists, in the core's order, or how one is connected while there is none. */
function Sources({ sources, onChanged }: SourcesProps) {
  if (sources.length === 0) {
    return <p className="selectable max-w-prose text-body text-fg-3">{t("No source is connected yet. Add one below.")}</p>
  }
  const now = new Date()
  return (
    <>
      {sources.map((source) =>
        source.managed ? (
          <SourceAccount key={source.accountId} source={source} now={now} onChanged={onChanged} />
        ) : (
          <SourceFacts key={source.accountId} source={source} now={now} />
        )
      )}
    </>
  )
}

/** A source the core does not run itself: its name, its kind and its state, what it holds, and when each of its streams was last read. */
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
      <SourceStreams source={source} now={now} />
    </section>
  )
}
