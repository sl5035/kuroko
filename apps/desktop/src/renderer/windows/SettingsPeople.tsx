import { useState } from "react"
import type { MethodResult } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreCallReply } from "@shared/ipc"
import { core, useCoreCall, useCoreStatus } from "@/lib/core"
import { useEvent, useRefreshWhileVisible } from "@/lib/hooks"
import { changeFailureInWords, identityInWords, personInWords } from "@/lib/people"
import { unreadOf } from "@/lib/unread"
import { Button } from "@/components/ui/button"
import { SettingsUnread } from "./SettingsUnread"

/** How often the core is asked again while the window is in sight: no event says that a source was read, and people come with reads. */
const REFRESH_MS = 5_000

type Listed = MethodResult<"people.list">

/** What a merge or an undo is answered with: done, or the core's code for why not. */
type ChangeReply = CoreCallReply<"people.merge"> | CoreCallReply<"people.undo">

/**
 * Who may be one person, each pair with the button that joins them, and the joins the user made that Undo can take back now.
 * Nothing is asked before either button: what one does the other takes back, and neither changes a source.
 */
export function SettingsPeople() {
  const list = useCoreCall("people.list", {})
  const unread = unreadOf(useCoreStatus(), list)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  useRefreshWhileVisible(list.reload, REFRESH_MS)
  // An account that was connected or removed brings people or takes them, wherever that was asked for.
  useEvent("core:event", (said) => {
    if (said.event === "sources.changed") list.changed()
  })
  // One change at a time, and the list read again after each: no event tells of a merge, and a refusal can mean it was out of date.
  const change = async (ask: () => Promise<ChangeReply>): Promise<void> => {
    setBusy(true)
    setFailure(null)
    const reply = await ask()
    setBusy(false)
    if (!reply.ok) setFailure(changeFailureInWords(reply.error))
    list.changed()
  }

  return (
    <div className="space-y-6">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Kuroko joins a person's accounts by itself only where a source vouches for one email address, or GitHub's no-reply address names them. It suggests two people here when their full names are the same or nearly so and nobody else's name is as close. It also suggests a login, such as GitHub's, with the one person whose full name, first name or username it is, or whose first initial and surname it is: mokafor with Maya Okafor."
        )}
      </p>
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Three or more people who share a name or whose names are alike are never suggested, nor is any other login, and Kuroko has no other way to join them. A suggestion stays until you join the two, and nothing is joined until you do. A join can be undone."
        )}
      </p>
      <SettingsUnread unread={unread} retry={list.reload} />
      {failure && (
        <p role="alert" className="selectable max-w-prose text-body text-amber-200">
          {failure}
        </p>
      )}
      {list.data && (
        <>
          <Suggestions
            suggestions={list.data.suggestions}
            busy={busy}
            onJoin={({ person, into }) =>
              void change(() => core.call("people.merge", { personId: person.personId, intoPersonId: into.personId }))
            }
          />
          <Merges merges={list.data.merges} busy={busy} onUndo={(decision) => void change(() => core.call("people.undo", { decision }))} />
        </>
      )}
    </div>
  )
}

interface SuggestionsProps {
  suggestions: Listed["suggestions"]
  /** Whether a merge or an undo is out: every button of the section waits for its answer. */
  busy: boolean
  onJoin: (suggestion: Listed["suggestions"][number]) => void
}

/** The pairs of people who may be one, each with the button that joins the first to the second. */
function Suggestions({ suggestions, busy, onJoin }: SuggestionsProps) {
  const heading = t("Suggested")
  return (
    <section aria-label={heading} className="space-y-1.5">
      <h2 className="text-ui font-medium text-fg-3">{heading}</h2>
      {suggestions.length === 0 ? (
        <p className="text-body text-fg-3">{t("No suggestions.")}</p>
      ) : (
        <ul>
          {/* Keyed by its two people: a refresh can reorder the rows while they are read, and a button sends the pair its row shows. */}
          {suggestions.map((suggestion) => (
            <li key={`${suggestion.person.personId} ${suggestion.into.personId}`} className="flex items-center gap-4 py-2">
              <div className="min-w-0 flex-1 text-body text-fg">
                <p className="selectable truncate">{personInWords(suggestion.person)}</p>
                <p className="selectable truncate">{personInWords(suggestion.into)}</p>
              </div>
              <Button size="sm" disabled={busy} onClick={() => onJoin(suggestion)}>
                {t("Same person")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

interface MergesProps {
  merges: Listed["merges"]
  /** Whether a merge or an undo is out: every button of the section waits for its answer. */
  busy: boolean
  onUndo: (decision: number) => void
}

/** The joins an undo can take back now, each as the identity it moved and the person it joined, with the button that undoes it. */
function Merges({ merges, busy, onUndo }: MergesProps) {
  const heading = t("Joined by you")
  return (
    <section aria-label={heading} className="space-y-1.5">
      <h2 className="text-ui font-medium text-fg-3">{heading}</h2>
      {merges.length === 0 ? (
        <p className="text-body text-fg-3">{t("You have joined nobody.")}</p>
      ) : (
        <ul>
          {merges.map(({ decision, identity, into }) => (
            <li key={decision} className="flex items-center gap-4 py-2">
              <p className="selectable min-w-0 flex-1 truncate text-body text-fg">
                {t("{identity} is {person}", {
                  identity: identityInWords(identity),
                  person: into.name ?? t("someone no source has named")
                })}
              </p>
              <Button size="sm" disabled={busy} onClick={() => onUndo(decision)}>
                {t("Undo")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
