import { useId } from "react"
import { Check, TriangleAlert } from "lucide-react"
import type { GuideMark, GuideState } from "@/lib/setup"
import { cn } from "@/lib/utils"

const MARK_LOOKS: Record<GuideState, string> = {
  done: "bg-emerald-400/15 text-emerald-300",
  // The accent is kept for what is live or the one thing to do next.
  current: "bg-accent-fill text-white",
  ahead: "bg-white/[0.08] text-fg-3"
}

interface StepMarkProps {
  n: number
  state: GuideState
}

/** The mark before a step: its number, filled with the accent while it is the one to do, and a tick once it is done. */
export function StepMark({ n, state }: StepMarkProps) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-meta font-semibold tabular-nums transition-colors duration-150",
        MARK_LOOKS[state]
      )}
    >
      {state === "done" ? <Check className="h-3 w-3" strokeWidth={3} /> : n}
    </span>
  )
}

interface GuideStepProps extends StepMarkProps {
  title: string
  /** What a screen reader says after the title of a step that is done, which the tick says to the eye. */
  doneWord: string
  /** The id the step's heading is to have, where a form under it is named by that heading. */
  headingId?: string
  /** Given where the heading is to take the focus, when what had it under the step goes away. */
  headingRef?: React.Ref<HTMLHeadingElement>
  children?: React.ReactNode
}

/** One numbered step of a guide: its mark, a line down to the next step's, what to do, and under that whatever does it. */
export function GuideStep({ n, state, title, doneWord, headingId, headingRef, children }: GuideStepProps) {
  const ownId = useId()
  const heading = headingId ?? ownId
  return (
    <li className="group flex gap-3">
      <div className="flex flex-col items-center gap-1 pt-px">
        <StepMark n={n} state={state} />
        <span aria-hidden className="w-px flex-1 bg-white/[0.08] group-last:hidden" />
      </div>
      <div className="min-w-0 flex-1 space-y-2 pb-5 group-last:pb-0">
        <h3
          id={heading}
          ref={headingRef}
          tabIndex={headingRef ? -1 : undefined}
          className={cn("text-content font-medium outline-none", state === "ahead" ? "text-fg-2" : "text-fg")}
        >
          {title}
          {state === "done" && <span className="sr-only"> {doneWord}</span>}
        </h3>
        {children}
      </div>
    </li>
  )
}

/** A panel of the guide's page: a faint fill inside a hairline, which sets one thing to do apart from the next. */
export function Card({ className, children, ...props }: React.HTMLAttributes<HTMLElement>) {
  return (
    <section className={cn("rounded-xl border border-white/[0.08] bg-white/[0.03] p-4", className)} {...props}>
      {children}
    </section>
  )
}

const MARK_TEXT: Record<GuideMark, string> = { well: "text-emerald-300", wrong: "text-amber-200", none: "text-fg-2" }

/** A line that says how something stands, with a tick before it when that is well and a warning sign when it is wrong. */
export function MarkedLine({ mark, className, children }: { mark: GuideMark; className?: string; children: React.ReactNode }) {
  return (
    <p className={cn("selectable flex max-w-prose items-start gap-1.5 text-body", MARK_TEXT[mark], className)}>
      {mark === "well" && <Check aria-hidden className="mt-[3px] h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />}
      {mark === "wrong" && <TriangleAlert aria-hidden className="mt-[3px] h-3.5 w-3.5 shrink-0" />}
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/** How many bars the meter has. */
const BARS = 20

/** How loud a source is, as bars that light from the left: `level` runs from 0 for silence to 1 for full scale. */
export function LevelMeter({ level, label }: { level: number; label: string }) {
  const lit = Math.round(Math.min(1, Math.max(0, level)) * BARS)
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={BARS}
      aria-valuenow={lit}
      className="flex h-4 items-center gap-[3px]"
    >
      {Array.from({ length: BARS }, (_, bar) => (
        <span
          key={bar}
          className={cn("h-full w-[3px] rounded-full transition-colors duration-75", bar < lit ? "bg-emerald-300" : "bg-white/[0.12]")}
        />
      ))}
    </div>
  )
}
