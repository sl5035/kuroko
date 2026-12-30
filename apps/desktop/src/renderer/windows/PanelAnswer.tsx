import { memo, useState } from "react"
import { Check, CircleDashed, Minus, Split, Square, ThumbsDown, ThumbsUp, TriangleAlert, Undo2, type LucideIcon } from "lucide-react"
import type { SourceName } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { api, log } from "@/lib/api"
import { sourceRows, standingSources, type AnswerLine, type AnswerSource, type AnswerVerdict, type AnswerView } from "@/lib/answerState"
import {
  askerInWords,
  checkInWords,
  checkReasonInWords,
  endInWords,
  generalInWords,
  heardInWords,
  labelledLine,
  needsKey,
  notConfirmedInWords,
  screenOnlyInWords,
  searchInWords,
  sourceOrigin,
  sourceTitle,
  standingInWords,
  trailStepInWords,
  visibilityInWords
} from "@/lib/answerText"
import { plainError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { Dot } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

type Outcome = Exclude<AnswerView["state"], "retrieving" | "generating" | "following_up" | "checking">

/**
 * How each way an answer can end is drawn: a plain mark beside the words, never a number, and whether the user can
 * say that it was right or wrong. A line for each outcome the protocol has, which the compiler asks for.
 */
const ENDS: Record<Outcome, { mark: LucideIcon; look: string; judged: boolean }> = {
  cited: { mark: Check, look: "text-emerald-300", judged: true },
  partial: { mark: CircleDashed, look: "text-amber-200", judged: true },
  conflicting: { mark: Split, look: "text-amber-200", judged: true },
  not_recorded: { mark: Minus, look: "text-fg-3", judged: true },
  failed: { mark: TriangleAlert, look: "text-rose-300", judged: false },
  cancelled: { mark: Square, look: "text-fg-3", judged: false }
}

/**
 * How the check of a line that stands is drawn behind it: its word in a chip, not confirmed plainly unlike confirmed.
 * A look for each such state the protocol has, which the compiler asks for. A withdrawn line is a row of its own.
 */
const CHECKS: Record<Exclude<AnswerLine["state"], "withdrawn">, string> = {
  checking: "text-fg-3",
  confirmed: "text-emerald-300",
  not_confirmed: "text-amber-200"
}

/** The source whose citations are files on this Mac: the shell shows such a file in Finder, and opens nothing. */
const LOCAL_FILES: SourceName = "localfs"

/** A button for each thing the core keeps of what the user made of an answer. */
const VERDICTS: Record<AnswerVerdict, { mark: LucideIcon; label: string }> = {
  right: { mark: ThumbsUp, label: t("This answer is right") },
  wrong: { mark: ThumbsDown, label: t("This answer is wrong") }
}

const CHIP = "mx-0.5 inline-flex h-4 min-w-4 select-none items-center justify-center rounded px-1 align-middle text-meta font-medium"
// One width for the three words, a little over the widest's ("Not confirmed"), so that a check that settles moves no text.
// The record's words are wider, and never change, since no model checks a line composed from the record: no text moves for them.
const CHECK_CHIP = "min-w-[7.75em] bg-white/[0.06]"

/** Opens the settings window on Keys, which is where a key is added. */
function openKeys(): void {
  void api.invoke("windows:show-settings", "keys").catch((err: unknown) => log("error", "answers", "settings not shown", plainError(err)))
}

interface PanelAnswerProps {
  answer: AnswerView
  /** Whether a newer answer is on screen under it. */
  dim: boolean
  /** Whether a question is on its way to the core, so that no other is put meanwhile. */
  asking: boolean
  onOpenSource: (answerId: string, n: number) => void
  onDescribeSource: (answerId: string, chunkId: string) => void
  onStop: (answerId: string) => void
  onJudge: (answerId: string, verdict: AnswerVerdict) => void
  onAskAgain: (answerId: string) => void
}

/**
 * A question and the answer the core gives it. A line or a step is the text the core sent, drawn as text: nothing in it
 * becomes a link, a picture or markup. A source is opened by the shell, which is named the answer and the source's number.
 */
export const PanelAnswer = memo(function PanelAnswer({ answer, dim, onOpenSource, onDescribeSource, ...controls }: PanelAnswerProps) {
  const { answerId, question, lines, trail } = answer
  const sources = standingSources(answer)
  const [open, setOpen] = useState<number | null>(null)
  const [allSources, setAllSources] = useState(false)
  const rows = sourceRows(sources, open, allSources)
  const notConfirmed = notConfirmedInWords(answer)
  const search = searchInWords(answer)
  const toggle = (source: AnswerSource) => {
    setOpen(open === source.n ? null : source.n)
    // The core's store names a source by its kind alone, so of an answer read back the core is asked what this one is.
    if (open !== source.n && source.title === null) onDescribeSource(answerId, source.chunkId)
  }

  return (
    <article className={cn("selectable py-3 transition-opacity duration-150 ease-out", dim && "opacity-50 hover:opacity-100")}>
      <p className="mb-2 border-l-2 border-white/[0.14] pl-2.5 text-body text-fg-3">
        <span className="mr-1.5 text-meta font-medium text-fg-4">{askerInWords(answer)}</span>
        {question}
      </p>
      {trail.length > 0 && (
        <ol className="mb-2 space-y-0.5 pl-3 text-meta text-fg-4">
          {trail.map((step, i) => (
            <li key={i}>{trailStepInWords(step)}</li>
          ))}
        </ol>
      )}
      {lines.map((line, i) =>
        line.state === "withdrawn" ? (
          <WithdrawnLine key={i} line={line} />
        ) : (
          <p
            key={i}
            className={cn("text-content", line.kind === "headline" ? "font-semibold text-white" : "pl-3 text-fg-2 has-[b]:mt-1.5")}
          >
            {line.kind === "headline" ? line.text : <LabelledText text={line.text} />}{" "}
            {line.citations.map((n) => {
              const source = sources.find((known) => known.n === n)
              return <SourceChip key={n} n={n} open={open === n} onToggle={source && (() => toggle(source))} />
            })}
            {line.screenOnly && (
              <span title={screenOnlyInWords()} className={cn(CHIP, "bg-white/[0.06] text-fg-3")}>
                {t("Screen only")}
              </span>
            )}
            {line.meeting && (
              <span title={heardInWords()} className={cn(CHIP, "bg-white/[0.06] text-fg-3")}>
                {t("This meeting")}
              </span>
            )}
            {line.general && (
              <span title={generalInWords()} className={cn(CHIP, "bg-white/[0.06] text-fg-3")}>
                {t("General knowledge")}
              </span>
            )}
            <span title={checkReasonInWords(line)} className={cn(CHIP, CHECK_CHIP, CHECKS[line.state])}>
              {checkInWords(line)}
            </span>
          </p>
        )
      )}
      {sources.length > 0 && (
        <ul aria-label={t("Sources")} className="mt-2 space-y-0.5">
          {rows.map((source) => (
            <SourceRow
              key={source.n}
              source={source}
              open={open === source.n}
              onToggle={() => toggle(source)}
              onOpen={() => onOpenSource(answerId, source.n)}
            />
          ))}
          {rows.length < sources.length && (
            <li>
              <Button variant="ghost" size="sm" className="-ml-2 select-none text-fg-3" onClick={() => setAllSources(true)}>
                {t("Show all {count} sources", { count: sources.length })}
              </Button>
            </li>
          )}
        </ul>
      )}
      {notConfirmed && <p className="mt-2 text-meta text-fg-4">{notConfirmed}</p>}
      <Standing answer={answer} {...controls} />
      {search && <p className="mt-1 text-meta text-fg-4">{search}</p>}
    </article>
  )
})

/** The text of a line below the headline, the short name it may open with drawn stronger: the parts of a long answer are found by it. */
function LabelledText({ text }: { text: string }) {
  const { label, rest } = labelledLine(text)
  if (label === null) return rest
  return (
    <>
      <b className="font-medium text-white">{label}</b> {rest}
    </>
  )
}

/**
 * What a withdrawn line leaves in its place: a mark, the word for it and why it went, and nothing of what it said.
 * It was on screen before it was taken back, so its place is not closed up as if it had never been there.
 */
function WithdrawnLine({ line }: { line: AnswerLine }) {
  return (
    <p className={line.kind === "bullet" ? "pl-3 text-ui text-fg-3" : "text-ui text-fg-3"}>
      <Undo2 aria-hidden className="mr-1 inline h-3 w-3 align-[-1px] text-amber-200" />
      <span className="font-medium text-amber-200">{checkInWords(line)}</span>
      {` · ${checkReasonInWords(line)}`}
    </p>
  )
}

/** The number of a source a line rests on. It opens that source's row, once the core has said what the source is. */
function SourceChip({ n, open, onToggle }: { n: number; open: boolean; onToggle: (() => void) | undefined }) {
  if (onToggle === undefined) return <span className={cn(CHIP, "bg-white/[0.06] text-fg-4")}>{n}</span>
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={t("Source {n}", { n })}
      onClick={onToggle}
      className={cn(
        CHIP,
        "cursor-pointer transition-colors",
        open ? "bg-white/25 text-white" : "bg-white/[0.12] text-fg-2 hover:bg-white/20 hover:text-white"
      )}
    >
      {n}
    </button>
  )
}

/**
 * A source an answer cites: its number, its title and a mark where not everyone at its source can read it, and once it is
 * opened where it is from, its day and the way to it.
 */
function SourceRow(props: { source: AnswerSource; open: boolean; onToggle: () => void; onOpen: () => void }) {
  const { source, open, onToggle, onOpen } = props
  const mark = visibilityInWords(source.visibility)
  const inFinder = source.source === LOCAL_FILES
  return (
    <li className="text-ui text-fg-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full cursor-pointer select-none items-baseline gap-1.5 text-left transition-colors hover:text-fg-2"
      >
        <span className={cn(CHIP, "mx-0 shrink-0", open ? "bg-white/25 text-white" : "bg-white/[0.12] text-fg-2")}>{source.n}</span>
        <span className={cn("min-w-0 flex-1", open ? "text-fg-2" : "truncate")}>{sourceTitle(source)}</span>
        {mark && <span className={cn(CHIP, "mx-0 shrink-0 bg-white/[0.06] text-fg-3")}>{mark}</span>}
      </button>
      {open && (
        <div className="mt-1 flex animate-fade-in items-center gap-2 pl-[22px]">
          <span className="min-w-0 flex-1">{sourceOrigin(source, new Date())}</span>
          {/* The shell answers whether it had an address to open, also for a source the core has not said that of. */}
          {source.linked !== false && (
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              title={inFinder ? t("Show this file in Finder") : t("Open this source in your browser")}
              onClick={onOpen}
            >
              {inFinder ? t("Show in Finder") : t("Open")}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

type StandingProps = Pick<PanelAnswerProps, "answer" | "asking" | "onStop" | "onJudge" | "onAskAgain">

/** Where the answer stands, with what the user can do about it: stop one that runs, ask a failed one again, judge the rest. */
function Standing({ answer, asking, onStop, onJudge, onAskAgain }: StandingProps) {
  const { answerId, state, error, verdict } = answer
  const words = standingInWords(answer)
  if (state === "retrieving" || state === "generating" || state === "following_up" || state === "checking") {
    return (
      <div className="mt-2 flex items-center gap-2 text-ui text-fg-3">
        <Dot className="h-1.5 w-1.5 shrink-0 bg-accent motion-safe:animate-pulse" />
        <span role="status" className="min-w-0 flex-1">
          {words}
        </span>
        <Button variant="ghost" size="sm" className="shrink-0 select-none" title={t("Stop this answer")} onClick={() => onStop(answerId)}>
          {t("Stop")}
        </Button>
      </div>
    )
  }
  const { mark: Mark, look, judged } = ENDS[state]
  const end = endInWords(answer)
  return (
    <div className="mt-2 flex items-start gap-2 text-ui text-fg-3">
      <Mark aria-hidden className={cn("mt-px h-3.5 w-3.5 shrink-0", look)} />
      <p role="status" className="min-w-0 flex-1">
        <span className="font-medium text-fg-2">{words}</span>
        {end && ` · ${end}`}
      </p>
      <span className="flex shrink-0 select-none items-center gap-1">
        {error !== null && needsKey(error) && (
          <Button variant="secondary" size="sm" onClick={openKeys}>
            {t("Open Settings")}
          </Button>
        )}
        {state === "failed" && (
          <Button variant="secondary" size="sm" disabled={asking} onClick={() => onAskAgain(answerId)}>
            {t("Ask again")}
          </Button>
        )}
        {judged &&
          (Object.keys(VERDICTS) as AnswerVerdict[]).map((choice) => {
            const { mark: Choice, label } = VERDICTS[choice]
            return (
              <Button
                key={choice}
                variant="ghost"
                size="icon-sm"
                aria-pressed={verdict === choice}
                aria-label={label}
                title={label}
                className={cn("h-6 w-6", verdict === choice && "bg-white/[0.14] text-white")}
                onClick={() => onJudge(answerId, choice)}
              >
                <Choice className="h-3.5 w-3.5" />
              </Button>
            )
          })}
      </span>
    </div>
  )
}
