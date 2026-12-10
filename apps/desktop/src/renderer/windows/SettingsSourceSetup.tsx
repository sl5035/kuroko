import { useId, useState } from "react"
import { t } from "@shared/i18n"
import { core } from "@/lib/core"
import type { AccountAction } from "@/lib/sourceActions"
import {
  chosenContainers,
  droppedInWords,
  leftOutInWords,
  nothingOfferedInWords,
  otherWayInWords,
  sinceChoices,
  type Source
} from "@/lib/sources"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { FIELD_LOOK } from "@/components/ui/fields"

/** Something an account can be set to read, as the last check of its credential offered it. */
type Container = NonNullable<NonNullable<Source["check"]>["answer"]>["containers"][number]

// What is said beside a container that not everybody at its source can see: a line for each visibility the protocol has.
const VISIBILITY_MARKS: Record<Container["visibility"], string | null> = {
  public: null,
  private: t("Private"),
  dm: t("Direct messages")
}

interface ChooseProps {
  source: Source
  /** The row's own requests: the form's is one of them, so it waits for the others and is answered where they are. */
  action: AccountAction
  now: Date
}

/** Chooses what an account reads, among what the last check of its credential offered, and how far back. */
export function ChooseWhatToRead({ source, action, now }: ChooseProps) {
  const id = useId()
  const offered = source.check?.answer?.containers ?? []
  const choices = sinceChoices(source, now)
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(source.containers))
  const [sinceId, setSinceId] = useState<string>(choices[0].id)
  if (offered.length === 0) {
    return <p className="selectable max-w-prose text-body text-fg-2">{nothingOfferedInWords(source.source)}</p>
  }
  const otherWay = otherWayInWords(source)
  if (otherWay !== null) return <p className="selectable max-w-prose text-body text-fg-2">{otherWay}</p>
  // A choice that is offered no more gives way to the first: another client can set what the account reads while the form is open.
  const far = choices.find((choice) => choice.id === sinceId) ?? choices[0]
  const containers = chosenContainers(offered, ticked)
  const dropped = droppedInWords(source)
  const tick = (container: string, on: boolean): void => {
    const next = new Set(ticked)
    if (on) next.add(container)
    else next.delete(container)
    setTicked(next)
  }

  return (
    <form
      aria-labelledby={`${id}-heading`}
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        const request = { accountId: source.accountId, containers, since: far.since }
        // A first choice shows in the row itself, which then reads. A later one changes nothing in sight, so the row says it.
        void action.run(() => core.call("sources.configure", request), source.configured ? t("Saved.") : undefined)
      }}
    >
      <h3 id={`${id}-heading`} className="text-ui font-medium text-fg-3">
        {t("What {label} reads", { label: source.label })}
      </h3>
      <ul className="space-y-1">
        {offered.map(({ id: container, name, visibility }, index) => {
          const mark = VISIBILITY_MARKS[visibility]
          return (
            <li key={container} className="flex items-center gap-2">
              <label className="flex min-w-0 items-center gap-2 text-body text-fg">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 shrink-0 accent-white [color-scheme:dark]"
                  checked={ticked.has(container)}
                  onChange={(event) => tick(container, event.target.checked)}
                  aria-describedby={mark === null ? undefined : `${id}-mark-${index}`}
                />
                <span className="min-w-0 truncate">{name}</span>
              </label>
              {mark !== null && (
                <span id={`${id}-mark-${index}`} className="shrink-0 text-ui text-fg-3">
                  {mark}
                </span>
              )}
            </li>
          )
        })}
      </ul>
      <p className="max-w-prose text-ui text-fg-3">{leftOutInWords()}</p>
      {dropped && <p className="max-w-prose text-ui text-amber-200">{dropped}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-since`} className="text-body text-fg-2">
          {t("How far back")}
        </label>
        <select id={`${id}-since`} className={cn(FIELD_LOOK, "h-8")} value={far.id} onChange={(event) => setSinceId(event.target.value)}>
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {choice.label}
            </option>
          ))}
        </select>
        <Button type="submit" variant="secondary" size="md" disabled={action.busy || containers.length === 0}>
          {source.configured ? t("Save") : t("Start reading")}
        </Button>
      </div>
    </form>
  )
}
