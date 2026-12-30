import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Check, ChevronDown, Copy, Mic, Monitor } from "lucide-react"
import type { SessionState } from "@kuroko/protocol"
import { screenQuestion } from "@shared/answers"
import { shortcutLabel } from "@shared/shortcuts"
import { AUDIO_SOURCE_LABELS, type AudioSource, type PanelTab } from "@shared/types"
import { t } from "@shared/i18n"
import { api } from "@/lib/api"
import { useAnswers, useSuggestion, type AnswersView } from "@/lib/answers"
import { MOST_QUESTION_CHARACTERS } from "@/lib/answerState"
import { goneInWords } from "@/lib/answerText"
import { useWindowDrag } from "@/lib/drag"
import { useLiveTranscript, useMeeting } from "@/lib/meeting"
import { liveMeetingId } from "@/lib/meetingState"
import { boxAfterAsk } from "@/lib/panel"
import { useStickToBottom } from "@/lib/scroll"
import { chipOfLiveMeeting, type Suggestion } from "@/lib/suggestions"
import { toTurns, type Interim, type TranscriptLine, type Turn } from "@/lib/transcript"
import { useEvent, useSettings } from "@/lib/hooks"
import { copyText } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { PanelAnswer } from "./PanelAnswer"
import { PanelSuggestion } from "./PanelSuggestion"

/** The room left over the newest answer, so that the fade at the list's top does not reach its question. */
const ROOM_ABOVE_PX = 12

/** Where the newest answer begins in the list of answers. */
function startOfNewestAnswer(list: HTMLDivElement): number {
  const newest = list.firstElementChild?.lastElementChild
  if (!newest) return Infinity
  return newest.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - ROOM_ABOVE_PX
}

/** The panel under the toolbar: only the composer until there is something to show, then answers or the transcript. */
export function PanelWindow() {
  const meeting = useMeeting()
  // A question is asked in the meeting that is live, and what was heard in it is answered only when the user asks.
  const answers = useAnswers(liveMeetingId(meeting))
  const lineCount = answers.answers.reduce((count, answer) => count + answer.lines.length, 0)
  const answerList = useStickToBottom<HTMLDivElement>(
    [answers.answers.length, lineCount, answers.answers.at(-1)?.state],
    startOfNewestAnswer
  )
  const [settings, update] = useSettings()
  const [tab, setTab] = useState<PanelTab>("answers")
  const transcript = useLiveTranscript(meeting.meetingId)
  const suggestion = useSuggestion()
  const chip = chipOfLiveMeeting(suggestion.chip, liveMeetingId(meeting))

  useEffect(() => {
    void api.invoke("windows:state").then((s) => setTab(s.panelTab))
  }, [])
  useEvent("panel:tab", setTab)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void api.invoke("windows:hide", "chat")
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const choose = (next: PanelTab) => {
    setTab(next)
    void api.invoke("panel:set-tab", next)
  }
  const expanded = tab === "transcript" || answers.answers.length > 0
  const surface = usePanelLayout<HTMLDivElement>(expanded)
  const drag = useWindowDrag()
  const { answerHeard } = answers
  /** An answer shows on the Answers tab: the panel goes there once the core has taken a question, and stays for a refusal. */
  const answerFromTranscript =
    answerHeard &&
    (() => {
      answerList.pin()
      void answerHeard().then((taken) => {
        if (taken) choose("answers")
      })
    })
  /** A chip's answer shows on the Answers tab as an Answer's does, once the core has shown it. */
  const openChip = (offered: Suggestion) => {
    answerList.pin()
    void answers.openSuggestion(offered).then((opened) => {
      if (opened) choose("answers")
    })
  }

  return (
    <div className="flex h-screen w-full flex-col p-[4px]">
      {/* Collapsed, the surface keeps its natural height (even past the window's edge) so it can be measured. */}
      <div ref={surface} className={cn("glass flex w-full flex-col overflow-hidden", expanded ? "h-full" : "shrink-0")}>
        {expanded && (
          <header {...drag} className="flex h-10 shrink-0 cursor-grab select-none items-center gap-4 pl-4 pr-3">
            <TabButton active={tab === "answers"} onClick={() => choose("answers")}>
              {t("Answers")}
            </TabButton>
            <TabButton active={tab === "transcript"} onClick={() => choose("transcript")}>
              {t("Transcript")}
              {meeting.state === "live" && <span className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse" />}
            </TabButton>
          </header>
        )}
        {settings && settings.shortcutConflicts.length > 0 && (
          <div className="mx-3 mt-2 flex animate-fade-in items-center gap-2 rounded-lg bg-amber-500/10 px-3 py-1.5 text-ui text-amber-200 ring-1 ring-inset ring-amber-400/20">
            <span className="min-w-0 flex-1 truncate">
              {t("Another app already uses {keys}.", {
                keys: settings.shortcutConflicts.map((a) => shortcutLabel(settings.shortcuts[a])).join(", ")
              })}
            </span>
          </div>
        )}
        {/* Above both tabs, and above the composer while the panel is collapsed, whose height is measured with it. */}
        {chip && <PanelSuggestion heard={chip.heard} onOpen={() => openChip(chip)} onDismiss={() => suggestion.dismiss(chip.answerId)} />}
        {/* Both tabs stay mounted: an answer keeps arriving and scroll positions survive tab switches. */}
        <div className={cn("min-h-0 flex-1 flex-col", tab === "answers" ? "flex" : "hidden")}>
          <Answers view={answers} list={answerList} />
        </div>
        <div className={cn("min-h-0 flex-1 flex-col", tab === "transcript" ? "flex" : "hidden")}>
          <Transcript
            status={meeting.state}
            source={settings?.audioSource ?? "both"}
            notice={meeting.notice}
            refusal={answers.refusal}
            asking={answers.asking}
            onAnswer={answerFromTranscript}
            lines={transcript.lines}
            interim={transcript.interim}
            onSource={(s) => void update({ audioSource: s })}
            deviceId={settings?.audioDeviceId ?? ""}
            onDevice={(id) => void update({ audioDeviceId: id })}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * Tell the main process whether the panel has something to show and how tall it is with only the composer.
 * The composer's height is measured while collapsed (the surface then sizes to its content) and kept for later.
 */
function usePanelLayout<T extends HTMLElement>(expanded: boolean): React.RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const ready = useRef(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // The surface sits inside a 4 px margin on each side.
    const report = () => {
      if (!expanded) ready.current = Math.ceil(el.getBoundingClientRect().height) + 8
      if (ready.current > 0) void api.invoke("panel:layout", { expanded, readyHeight: ready.current })
    }
    report()
    if (expanded) return
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded])
  return ref
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1.5 text-body font-medium transition-colors",
        active ? "text-white" : "text-fg-3 hover:text-fg-2"
      )}
    >
      {children}
    </button>
  )
}

/** What keeps the list of answers on its newest one. The panel holds it: a press on either tab brings the list to that. */
type StuckList = ReturnType<typeof useStickToBottom<HTMLDivElement>>

/** The questions put to the core in this run and what it answered, the newest last, over the box the next one is typed in. */
function Answers({ view, list }: { view: AnswersView; list: StuckList }) {
  const { answers, asking, refusal, ask, answerHeard, askAboutScreen, askAgain, openSource, describeSource, stop, judge } = view
  const [input, setInput] = useState("")
  const [scrolled, setScrolled] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const drag = useWindowDrag()
  const hasContent = answers.length > 0

  useEffect(() => {
    // Only when the user opened the panel to type (it has focus); otherwise the meeting app keeps the keyboard.
    if (document.hasFocus()) inputRef.current?.focus()
  }, [])
  // After the tab switch has rendered, so the box is visible when it takes the cursor.
  useEvent("panel:focus-input", () => requestAnimationFrame(() => inputRef.current?.focus()))
  /** Puts what is in the box to the core: with a picture of the screen, the question may be left to Kuroko. */
  const send = (withScreen: boolean) => {
    const question = input.trim()
    if (asking || (!question && !withScreen)) return
    list.pin()
    const taken = withScreen ? askAboutScreen(question || screenQuestion()) : ask(question)
    // Until the core has the question the box keeps it: one the core did not take is still there to send again.
    void taken.then((ok) => setInput((holds) => boxAfterAsk(holds, input, ok)))
    inputRef.current?.focus()
  }
  const { pin, follow } = list
  const content = useRef<HTMLDivElement>(null)
  // A source that is opened makes its answer taller with no new line: the list stays where it stood through that too.
  useEffect(() => {
    if (!content.current) return
    const observer = new ResizeObserver(follow)
    observer.observe(content.current)
    return () => observer.disconnect()
  }, [follow, hasContent])
  /** An answer that is asked again is a new one, under the others: the list goes down to it. */
  const again = useCallback(
    (answerId: string) => {
      pin()
      askAgain(answerId)
    },
    [pin, askAgain]
  )

  return (
    <>
      {hasContent && (
        <div
          ref={list.ref}
          onScroll={(e) => {
            list.onScroll()
            setScrolled(e.currentTarget.scrollTop > 0)
          }}
          className={cn("scroll min-h-0 flex-1 px-4 pb-1", scrolled && "fade-top")}
        >
          <div ref={content}>
            {answers.map((answer, i) =>
              answer.gone ? (
                <p key={answer.answerId} className="py-3 text-ui text-fg-4">
                  {goneInWords()}
                </p>
              ) : (
                <PanelAnswer
                  key={answer.answerId}
                  answer={answer}
                  dim={i < answers.length - 1}
                  asking={asking}
                  onOpenSource={openSource}
                  onDescribeSource={describeSource}
                  onStop={stop}
                  onJudge={judge}
                  onAskAgain={again}
                />
              )
            )}
          </div>
        </div>
      )}

      {refusal && <Refusal words={refusal} />}

      <div {...drag} className="shrink-0 px-3 pb-3 pt-3">
        <form
          className="flex h-10 items-center gap-1 rounded-xl bg-white/[0.06] px-1.5 ring-1 ring-inset ring-white/[0.08] transition-shadow focus-within:ring-accent/70"
          onSubmit={(e) => {
            e.preventDefault()
            send(false)
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-fg-3"
            title={t("Ask about my screen")}
            disabled={asking}
            onClick={() => send(true)}
          >
            <Monitor className="h-4 w-4" />
          </Button>
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={MOST_QUESTION_CHARACTERS}
            aria-label={t("Question")}
            placeholder={t("Ask about your sources or your screen")}
            className="h-full min-w-0 flex-1 bg-transparent px-1 text-content text-white placeholder:text-fg-4 focus:outline-none"
          />
          {answerHeard && (
            <AnswerHeard
              disabled={asking}
              onAnswer={() => {
                pin()
                void answerHeard()
              }}
            />
          )}
          <button
            type="submit"
            title={t("Send (Enter)")}
            disabled={asking || !input.trim()}
            className="mr-0.5 rounded-[5px] px-1.5 text-meta text-fg-3 ring-1 ring-inset ring-white/15 transition-colors enabled:hover:text-white disabled:opacity-60"
          >
            ↵
          </button>
        </form>
      </div>
    </>
  )
}

/** What kept the last request from being done, in words, on whichever tab the user is on. */
function Refusal({ words }: { words: string }) {
  return (
    <p
      role="status"
      className="selectable mx-3 mt-3 rounded-lg bg-amber-500/10 px-3 py-1.5 text-ui text-amber-200 ring-1 ring-inset ring-amber-400/20"
    >
      {words}
    </p>
  )
}

/**
 * Has the core answer the last thing the other side said. It is drawn only while a meeting is live, and is the one way
 * what was heard is answered: nothing is answered unasked.
 */
function AnswerHeard({ disabled, onAnswer }: { disabled: boolean; onAnswer: () => void }) {
  return (
    <Button
      variant="secondary"
      size="sm"
      className="shrink-0"
      title={t("Answer the last thing the other side said")}
      disabled={disabled}
      onClick={onAnswer}
    >
      {t("Answer")}
    </Button>
  )
}

/** The channel is the speaker: the microphone is you, system audio is them. */
function speakerName(side: Turn["side"]): string {
  return side === "you" ? t("You") : t("Them")
}

function Transcript(props: {
  status: SessionState
  source: AudioSource
  notice: string | null
  /** What kept the last request from being done, in words: a press on Answer that came to nothing is said here. */
  refusal: string | null
  /** Whether a question is on its way to the core, so that no other is put meanwhile. */
  asking: boolean
  /** Has the core answer the last thing the other side said, or null while no meeting is live. */
  onAnswer: (() => void) | null
  lines: TranscriptLine[]
  interim: Interim
  onSource: (s: AudioSource) => void
  deviceId: string
  onDevice: (id: string) => void
}) {
  const { status, lines, interim, notice, refusal, asking, onAnswer } = props
  const [copied, setCopied] = useState(false)
  const live = [interim.them?.text, interim.you?.text].filter(Boolean).join(" ")
  const list = useStickToBottom<HTMLDivElement>([lines.length, live])

  const turns = toTurns(lines)
  const text = turns.map((turn) => `${speakerName(turn.side)}: ${turn.texts.join(" ")}`).join("\n")
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    }
  }

  return (
    <>
      {notice && (
        <div className="mx-3 mt-2 animate-fade-in rounded-lg bg-amber-500/10 px-3 py-1.5 text-ui text-amber-200 ring-1 ring-inset ring-amber-400/20">
          {notice}
        </div>
      )}
      {refusal && <Refusal words={refusal} />}
      {status === "idle" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
          {/* Only the toolbar starts a meeting: it is where the choice not to keep one is made. */}
          <p className="text-body text-fg-3">
            {t("The live transcript shows here while listening. Press Listen on the toolbar to start.")}
          </p>
        </div>
      ) : (
        <div ref={list.ref} onScroll={list.onScroll} className="scroll selectable min-h-0 flex-1 px-4 py-2">
          {/* One grid for every row, so the names line up however long the longest is. */}
          <div className="grid grid-cols-[auto_1fr] gap-x-3">
            {turns.map((turn, i) => (
              <TurnRow key={i} turn={turn} />
            ))}
            {(["them", "you"] as const).map((side) => {
              const words = interim[side]?.text
              return words ? <TurnRow key={`live-${side}`} turn={{ side, echo: false, texts: [words] }} live /> : null
            })}
          </div>
          {!text && !live && <p className="py-1 text-body text-fg-3">{status === "starting" ? t("Starting…") : t("Listening…")}</p>}
        </div>
      )}
      <footer className="flex h-10 shrink-0 items-center gap-3 border-t border-white/[0.06] pl-2 pr-1.5">
        <SourceMenu {...props} />
        <span className="ml-auto flex items-center gap-2">
          {onAnswer && <AnswerHeard disabled={asking} onAnswer={onAnswer} />}
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-fg-3"
            onClick={() => void copy()}
            disabled={!text}
            title={t("Copy transcript")}
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
        </span>
      </footer>
    </>
  )
}

/** A speaker's name and what they said; the other side's words read brightest, yours a step back. */
function TurnRow({ turn, live }: { turn: Turn; live?: boolean }) {
  const mine = turn.side === "you"
  return (
    <>
      <span className={cn("py-1 text-ui font-medium leading-[22px]", mine ? "text-fg-2" : "text-fg-3")}>{speakerName(turn.side)}</span>
      <div className={cn("flex items-start gap-3 py-1 text-content", live ? "text-fg-3" : mine ? "text-fg-2" : "text-fg")}>
        <div className="min-w-0 flex-1 space-y-1">
          {turn.texts.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      </div>
    </>
  )
}

const MENU_MAX_HEIGHT = 288
/** The gap under the menu (above its button) plus the panel's margin and padding above it. */
const MENU_CLEARANCE = 20

/** What to listen to, and the way back to the default microphone from one picked earlier: one button, one small menu. */
function SourceMenu({
  source,
  onSource,
  deviceId,
  onDevice
}: {
  source: AudioSource
  onSource: (s: AudioSource) => void
  deviceId: string
  onDevice: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [maxHeight, setMaxHeight] = useState(MENU_MAX_HEIGHT)
  const ref = useRef<HTMLDivElement>(null)
  const toggle = () => {
    // It opens upward, so it is never taller than the room above it; its own scrollbar reaches the rest.
    const top = ref.current?.getBoundingClientRect().top
    if (!open && top !== undefined) setMaxHeight(Math.min(MENU_MAX_HEIGHT, Math.floor(top - MENU_CLEARANCE)))
    setOpen(!open)
  }
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener("pointerdown", onDown)
    return () => window.removeEventListener("pointerdown", onDown)
  }, [open])
  const item = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body text-fg-2 hover:bg-white/[0.06] hover:text-white"

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        // Esc closes the menu first; the panel only hides on the next one.
        if (e.key === "Escape" && open) {
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        title={t("What to transcribe")}
        className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-ui text-fg-2 transition-colors hover:bg-white/[0.06] hover:text-white"
      >
        <Mic className="h-3.5 w-3.5" />
        {t(AUDIO_SOURCE_LABELS[source])}
        <ChevronDown className="h-3.5 w-3.5 text-fg-4" />
      </button>
      {open && (
        <div
          role="menu"
          style={{ maxHeight }}
          className="absolute bottom-9 left-0 z-10 w-72 animate-fade-in overflow-y-auto rounded-xl bg-popover p-1 ring-1 ring-inset ring-white/10"
        >
          <p className="px-2 pb-1 pt-1.5 text-meta font-medium text-fg-4">{t("Listen to")}</p>
          {(Object.keys(AUDIO_SOURCE_LABELS) as AudioSource[]).map((s) => (
            <button key={s} type="button" role="menuitemradio" aria-checked={s === source} className={item} onClick={() => onSource(s)}>
              <span className="flex-1">{t(AUDIO_SOURCE_LABELS[s])}</span>
              {s === source && <Check className="h-3.5 w-3.5 text-fg" />}
            </button>
          ))}
          {/* Only the settings window is told the microphones' names, so one is picked in General: here, the way back to the default. */}
          {source !== "system" && deviceId !== "" && (
            <>
              <p className="px-2 pb-1 pt-2.5 text-meta font-medium text-fg-4">{t("Microphone")}</p>
              <button type="button" role="menuitemradio" aria-checked className={item}>
                <span className="flex-1">{t("The microphone picked earlier")}</span>
                <Check className="h-3.5 w-3.5 shrink-0 text-fg" />
              </button>
              <button type="button" role="menuitemradio" aria-checked={false} className={item} onClick={() => onDevice("")}>
                <span className="flex-1">{t("Default microphone")}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
