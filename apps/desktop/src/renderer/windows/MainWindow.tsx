import { useEffect, useState } from "react"
import { Captions, Mic, Pause, Play, Settings, Square, Trash, X } from "lucide-react"
import { t } from "@shared/i18n"
import type { MeetingReply } from "@shared/ipc"
import { api } from "@/lib/api"
import { DiscardPrompt } from "@/lib/discard"
import { useWindowDrag } from "@/lib/drag"
import { useElapsed, useFitWindow, useWindowsState } from "@/lib/hooks"
import { useMeeting } from "@/lib/meeting"
import { meetingError } from "@/lib/meetingText"
import { Button } from "@/components/ui/button"
import { Dot } from "@/components/ui/badge"
import { Mark } from "@/components/Mark"
import { plainError } from "@/lib/errors"
import { cn } from "@/lib/utils"

/** The always-on-top toolbar. Everything else hangs off it. */
export function MainWindow() {
  const ref = useFitWindow<HTMLDivElement>()
  const drag = useWindowDrag()
  const meeting = useMeeting()
  const windows = useWindowsState()
  const elapsed = useElapsed(meeting.since)
  const [error, setError] = useState<string | null>(null)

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
      await control(api.invoke("meeting:start", { keep: true }))
    })
  const showing = (tab: "answers" | "transcript") => windows.chat && windows.panelTab === tab

  const live = meeting.state === "live"
  const paused = meeting.state === "paused"
  // A start and a finish each take a moment at the core.
  const connecting = meeting.state === "starting" || meeting.state === "finishing"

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
          <Button variant="ghost" size="md" className="h-8 rounded-full px-3" onClick={listen} title={t("Start listening")}>
            <Mic className="h-4 w-4" />
            {t("Listen")}
          </Button>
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
              title={t("Stop and save the meeting")}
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
      {(error || meeting.notice) && (
        <div className="glass mt-1 max-w-[520px] animate-fade-in truncate rounded-xl px-3 py-1 text-ui text-amber-200">
          {error ?? meeting.notice}
        </div>
      )}
    </div>
  )
}
