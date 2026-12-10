import { useEffect, useState } from "react"
import { Captions, Mic, Pause, Play, Settings, Square, Trash, X } from "lucide-react"
import { t } from "@shared/i18n"
import type { CalendarEventRef, MeetingReply } from "@shared/ipc"
import { useSuggestion } from "@/lib/answers"
import { api } from "@/lib/api"
import {
  asksCalendarAgain,
  cueShown,
  eventTitle,
  matchChoices,
  matchFailureInWords,
  matchSlotShown,
  NO_CALENDAR,
  startOptions,
  type CalendarView,
  type MatchChoice
} from "@/lib/calendar"
import { core, useCoreCall, useCoreSettings, useCoreStatus } from "@/lib/core"
import { DiscardPrompt } from "@/lib/discard"
import { useWindowDrag } from "@/lib/drag"
import { useElapsed, useEvent, useFitWindow, useWindowsState } from "@/lib/hooks"
import { useMeeting } from "@/lib/meeting"
import { timeOfDay } from "@/lib/meetings"
import { meetingError } from "@/lib/meetingText"
import { saysPaused } from "@/lib/suggestions"
import { Button } from "@/components/ui/button"
import { Dot } from "@/components/ui/badge"
import { Toggle } from "@/components/ui/fields"
import { Mark } from "@/components/Mark"
import { plainError } from "@/lib/errors"
import { cn } from "@/lib/utils"

/**
 * What the toolbar shows of the calendar, asked again at each change that can alter it. There is none before an answer,
 * after a call that failed or while the core is not running, so no cue of an earlier answer is drawn.
 */
function useCalendar(): CalendarView {
  const ready = useCoreStatus()?.state === "ready"
  const calendar = useCoreCall("calendar.events", {})
  useEvent("core:event", (said) => {
    if (asksCalendarAgain(said)) calendar.changed()
  })
  return ready && calendar.data !== null && calendar.error === null ? calendar.data : NO_CALENDAR
}

/** The always-on-top toolbar. Everything else hangs off it. */
export function MainWindow() {
  const ref = useFitWindow<HTMLDivElement>()
  const drag = useWindowDrag()
  const meeting = useMeeting()
  const windows = useWindowsState()
  const suggestion = useSuggestion()
  const calendar = useCalendar()
  const settings = useCoreSettings()
  const elapsed = useElapsed(meeting.since)
  const [error, setError] = useState<string | null>(null)
  // The switch beside Listen. It is what the next start asks for; whether a meeting that runs is kept, the core says.
  const [unkept, setUnkept] = useState(false)

  const cue = cueShown(calendar, meeting)
  const slotShown = matchSlotShown(settings.data?.settings ?? null, meeting)
  const choices = matchChoices(calendar)
  // The menu keeps the entries it opened with, so that none moves under the pointer as the core's view changes.
  const [choosing, setChoosing] = useState<MatchChoice[] | null>(null)
  useEffect(() => {
    if (!slotShown) setChoosing(null)
  }, [slotShown])
  // An open menu is closed by the slot that opened it, whatever there is to choose by then.
  const nothingToChoose = choosing === null && choices.length === 0

  // The bin asks before throwing a meeting away; a meeting that ended some other way closes the question.
  const [askingDiscard, setAskingDiscard] = useState(false)
  const [discardPrompt] = useState(() => new DiscardPrompt(setAskingDiscard))
  useEffect(() => {
    if (meeting.state === "idle") discardPrompt.close()
  }, [meeting.state, discardPrompt])
  useEffect(() => () => discardPrompt.close(), [discardPrompt])

  const run = async (action: () => Promise<unknown>) => {
    try {
      setError(null)
      await action()
    } catch (err) {
      setError(plainError(err))
      setTimeout(() => setError(null), 6000)
    }
  }

  /** A control the shell refused says why in its answer, which is shown like any other failure. */
  const control = (asked: Promise<MeetingReply>) =>
    run(async () => {
      const reply = await asked
      if (!reply.ok) throw new Error(meetingError(reply.error))
    })
  const listen = () =>
    void run(async () => {
      await api.invoke("panel:show", "transcript")
      await meeting.start(startOptions(cue, unkept))
    })
  const choose = (event: CalendarEventRef | null) => {
    setChoosing(null)
    void run(async () => {
      const reply = await core.call("calendar.match", { event })
      if (!reply.ok) throw new Error(matchFailureInWords(reply.error))
    })
  }
  const openSettings = () => {
    meeting.dismissRefusal()
    void run(() => api.invoke("windows:show-settings"))
  }
  const showing = (tab: "answers" | "transcript") => windows.chat && windows.panelTab === tab

  const live = meeting.state === "live"
  const paused = meeting.state === "paused"
  // A start and a finish each take a moment at the core.
  const connecting = meeting.state === "starting" || meeting.state === "finishing"
  const line = error ?? meeting.notice

  return (
    <div ref={ref} className="inline-block p-[4px]">
      {/* A pill: the mark (and any empty space) is where you drag it from; Quit is in the tray menu. */}
      <div {...drag} className="glass flex h-10 items-center gap-1 rounded-full pl-3 pr-1">
        <Mark className="mr-1 h-4 w-4 text-fg" />

        <Button
          variant={showing("answers") ? "secondary" : "primary"}
          size="md"
          className="h-8 min-w-[72px] rounded-full px-3"
          onClick={() => void run(() => api.invoke("panel:toggle", "answers"))}
          title={t("Answers and chat")}
        >
          {showing("answers") ? (
            <>
              <X className="h-3.5 w-3.5" />
              {t("Hide")}
            </>
          ) : (
            t("Ask")
          )}
        </Button>

        {meeting.state === "idle" ? (
          <>
            <Button
              variant="ghost"
              size="md"
              className="h-8 rounded-full px-3"
              onClick={listen}
              title={
                cue === null
                  ? t("Start listening")
                  : t("Start listening to {title} ({time})", { title: eventTitle(cue), time: timeOfDay(cue.startsAt) })
              }
            >
              {/* The cue's dot takes no width: the toolbar re-centres as its width changes, and the core's clock moves nothing. */}
              <span className="relative flex">
                <Mic className="h-4 w-4" />
                {cue !== null && <Dot className="absolute -right-1 -top-1 h-1.5 w-1.5 bg-accent motion-safe:animate-fade-in" />}
              </span>
              {t("Listen")}
            </Button>
            <label
              className="flex h-8 cursor-pointer items-center gap-1.5 pl-1 pr-2 text-ui text-fg-3"
              title={t("A meeting you don't keep is used live and then erased. Nothing of it can be searched later.")}
            >
              {t("Don't keep")}
              <Toggle checked={unkept} onChange={setUnkept} label={t("Don't keep this meeting")} />
            </label>
          </>
        ) : askingDiscard ? (
          <div className="flex items-center gap-1">
            <span className="pl-2 pr-1 text-ui text-fg-2">{t("Discard this meeting?")}</span>
            <Button variant="secondary" size="md" className="h-8 rounded-full px-3" onClick={() => discardPrompt.close()}>
              {t("Keep")}
            </Button>
            <Button
              variant="ghost"
              size="md"
              className="h-8 rounded-full px-3 text-red-300 hover:text-red-200"
              onClick={() => {
                discardPrompt.close()
                void control(api.invoke("meeting:discard"))
              }}
            >
              {t("Discard")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-0.5">
            {/* The timer doubles as the live-transcript toggle: closing that window must not strand the session. */}
            <Button
              variant={showing("transcript") ? "secondary" : "ghost"}
              size="md"
              className={cn("h-8 gap-1.5 rounded-full px-3 text-ui tabular-nums", live ? "text-accent" : "text-fg-2")}
              onClick={() => void run(() => api.invoke("panel:toggle", "transcript"))}
              title={showing("transcript") ? t("Hide the live transcript") : t("Show the live transcript")}
            >
              <Dot
                className={cn(
                  live && "bg-accent motion-safe:animate-pulse",
                  paused && "bg-amber-400",
                  connecting && "bg-sky-400 motion-safe:animate-pulse"
                )}
              />
              {elapsed}
              <Captions className="h-4 w-4 opacity-80" />
            </Button>
            {slotShown && (
              // The tip is the wrapper's: a disabled button takes no pointer, so a tip of its own would never show.
              <span
                className="flex"
                title={
                  nothingToChoose
                    ? t("No meeting on your calendar to choose now.")
                    : t("The calendar event this meeting is. Click to choose another.")
                }
              >
                <Button
                  variant="ghost"
                  size="md"
                  className="h-8 w-32 justify-start rounded-full px-3 text-ui text-fg-3"
                  disabled={nothingToChoose}
                  aria-haspopup="menu"
                  aria-expanded={choosing !== null}
                  onClick={() => setChoosing(choosing === null ? choices : null)}
                >
                  <span className="truncate">{calendar.match === null ? t("No event") : eventTitle(calendar.match)}</span>
                </Button>
              </span>
            )}
            {meeting.keep === false && (
              <span className="px-1.5 text-ui text-fg-3" title={t("This meeting is erased when it ends.")}>
                {t("Not kept")}
              </span>
            )}
            {saysPaused(meeting, suggestion.paused) && (
              <span
                className="px-1.5 text-ui text-fg-3"
                title={t("Three suggestions in a row were dismissed or left unopened, so none is shown for ten minutes.")}
              >
                {t("Suggestions paused")}
              </span>
            )}
            {live && (
              <Button
                variant="ghost"
                size="icon"
                className="rounded-full"
                onClick={() => void control(api.invoke("meeting:pause"))}
                title={t("Pause")}
              >
                <Pause className="h-4 w-4" />
              </Button>
            )}
            {paused && (
              <Button
                variant="ghost"
                size="icon"
                className="rounded-full"
                onClick={() => void control(api.invoke("meeting:resume"))}
                title={t("Resume")}
              >
                <Play className="h-4 w-4" />
              </Button>
            )}
            <Button
              variant="secondary"
              size="md"
              className="h-8 gap-1.5 rounded-full px-3"
              onClick={() => void control(api.invoke("meeting:finish"))}
              title={
                meeting.keep === null
                  ? t("Stop the meeting")
                  : meeting.keep
                    ? t("Stop and save the meeting")
                    : t("Stop and erase the meeting")
              }
            >
              <Square className="h-3 w-3 fill-current" />
              {t("Stop")}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="rounded-full text-fg-4 hover:text-fg-2"
              onClick={() => discardPrompt.ask()}
              title={t("Discard this meeting")}
            >
              <Trash className="h-4 w-4" />
            </Button>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-fg-3"
          onClick={() => void run(() => api.invoke("windows:show-settings"))}
          title={t("Settings")}
        >
          <Settings className="h-4 w-4" />
        </Button>
      </div>
      {slotShown && choosing !== null && (
        // As wide as the pill and no wider. Its entries are blocks 28 px tall, which the toolbar's window is fitted to hold.
        <div role="menu" className="glass mt-1 w-0 min-w-full rounded-xl py-1">
          {choosing.map((choice) => (
            <Button
              key={JSON.stringify(choice.event)}
              role="menuitem"
              variant="ghost"
              size="sm"
              className="flex w-full justify-start rounded-none px-3"
              onClick={() => choose(choice.event)}
            >
              <span className="truncate">{choice.label}</span>
            </Button>
          ))}
        </div>
      )}
      {meeting.refusal ? (
        <div className="glass mt-1 flex max-w-[520px] animate-fade-in items-center gap-2 rounded-xl py-1 pl-3 pr-1 text-ui text-amber-200">
          <span className="min-w-0 flex-1">{meetingError(meeting.refusal)}</span>
          {/* The settings window is where a key belongs, so the way there is offered with the reason. */}
          {meeting.refusal.code === "not_configured" && (
            <Button variant="secondary" size="sm" className="shrink-0 rounded-full" onClick={openSettings}>
              {t("Open Settings")}
            </Button>
          )}
          <Button variant="ghost" size="icon-sm" className="shrink-0 rounded-full" onClick={meeting.dismissRefusal} title={t("Dismiss")}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      ) : line ? (
        <div className="glass mt-1 max-w-[520px] animate-fade-in truncate rounded-xl px-3 py-1 text-ui text-amber-200">{line}</div>
      ) : (
        unkept &&
        meeting.state === "idle" && (
          // As wide as the pill and no wider: a sentence that set the width would stretch the pill over it.
          <div className="glass mt-1 w-0 min-w-full animate-fade-in rounded-xl px-3 py-1.5 text-ui text-fg-2">
            {t("The next meeting is used live and then erased. Nothing of it can be searched later.")}
          </div>
        )
      )}
    </div>
  )
}
