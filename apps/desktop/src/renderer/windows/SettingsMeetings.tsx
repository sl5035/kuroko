import { useState } from "react"
import { ArrowLeft, Trash } from "lucide-react"
import { t } from "@shared/i18n"
import type { CoreFailure } from "@shared/ipc"
import { core, useCoreCall, useCoreSettings, useCoreStatus, type CoreCall } from "@/lib/core"
import { useEvent } from "@/lib/hooks"
import { byDay, dayInWords, deletionInWords, lengthInWords, linesInWords, pastMeetings, timeOfDay, type Meeting } from "@/lib/meetings"
import { storedLines, toTurns, type Turn } from "@/lib/transcript"
import { failureInWords, unreadOf } from "@/lib/unread"
import { Button } from "@/components/ui/button"
import { Toggle } from "@/components/ui/fields"
import { SettingsUnread } from "./SettingsUnread"

/** The most meetings the core lists in one answer. */
const MOST_LISTED = 200

/** A meeting's length and its lines in a few words; one that was cut off has no length to give. */
function summary(meeting: Meeting): string {
  return t("{length} · {lines}", { length: lengthInWords(meeting) ?? t("Cut off"), lines: linesInWords(meeting.lines) })
}

function titleOf(meeting: Meeting): string {
  return meeting.title ?? t("Untitled meeting")
}

/** Suggestions in a meeting, and the meetings the core keeps: the list of them, or one of them opened to read. */
export function SettingsMeetings() {
  const [openId, setOpenId] = useState<string | null>(null)
  const list = useCoreCall("meetings.list", { limit: MOST_LISTED })
  // A meeting that ended or was erased changes the list, wherever that was asked for.
  useEvent("core:event", (said) => {
    if (said.event === "meetings.changed") list.changed()
  })

  if (openId !== null) return <MeetingReader key={openId} meetingId={openId} onClose={() => setOpenId(null)} />
  return (
    <div className="space-y-8">
      <Suggestions />
      <MeetingList list={list} onOpen={setOpenId} />
    </div>
  )
}

/** The switch for suggestions, saved as it is flipped, and what turning it on sends, and to whom. */
function Suggestions() {
  const settings = useCoreSettings()
  const unread = unreadOf(useCoreStatus(), settings)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const on = settings.data?.settings["meeting.suggestions"] === "chips"

  const flip = async (value: boolean): Promise<void> => {
    setBusy(true)
    setProblem(null)
    const failure = await settings.update({ "meeting.suggestions": value ? "chips" : "off" })
    setBusy(false)
    if (failure) setProblem(failureInWords(failure))
  }

  return (
    <div className="space-y-4">
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "With suggestions on, Kuroko listens in a live meeting for a question of the other side that your sources could answer, or that asks what a term, a method or a tool is, and prepares the answer before you ask. The panel shows the question and that an answer is ready, never the answer, until you open it."
        )}
      </p>
      <p className="max-w-prose text-body text-fg-2">
        {t(
          "Each line of the other side that Kuroko's rules take for a question goes to the model that serves Classifying, with the six lines said before it, twelve a minute at most. For each one that model calls a question, Kuroko searches your sources, sending that line to the embedding model, and sends the answer model and the model that checks a line what it sends when you ask, whether or not you open the answer: twelve answers an hour at most."
        )}
      </p>
      <SettingsUnread unread={unread} retry={settings.reload} />
      {settings.data && (
        <div className="flex items-center gap-3">
          <Toggle checked={on} onChange={(value) => void flip(value)} disabled={busy} label={t("Suggestions")} />
          <span className="text-body text-fg">{t("Suggestions")}</span>
          <span role="status" className="min-w-0 flex-1 text-ui text-fg-3">
            {on
              ? t("On: the other side's questions are judged, and answered before you ask.")
              : t("Off: nothing is judged or answered before you ask.")}
          </span>
        </div>
      )}
      {problem && (
        <p role="alert" className="max-w-prose text-body text-amber-200">
          {problem}
        </p>
      )}
    </div>
  )
}

/** The meetings that are over, by day, each opening to read; or why there are none to list. */
function MeetingList({ list, onOpen }: { list: CoreCall<"meetings.list">; onOpen: (meetingId: string) => void }) {
  if (list.data === null) {
    return list.error ? <Unread error={list.error} retry={list.reload} /> : <p className="text-body text-fg-3">{t("Loading…")}</p>
  }
  const meetings = pastMeetings(list.data.meetings)
  if (meetings.length === 0) {
    return <p className="text-body text-fg-3">{t("No meetings yet. A meeting you keep is listed here once it has ended.")}</p>
  }
  return (
    <div className="space-y-6">
      {byDay(meetings, new Date()).map((day) => (
        <section key={day.label} aria-label={day.label} className="space-y-1.5">
          <h2 className="text-ui font-medium text-fg-3">{day.label}</h2>
          <ul>
            {day.meetings.map((meeting) => (
              <MeetingRow key={meeting.meetingId} meeting={meeting} onOpen={() => onOpen(meeting.meetingId)} />
            ))}
          </ul>
        </section>
      ))}
      {list.data.meetings.length === MOST_LISTED && (
        <p className="text-body text-fg-3">{t("Only the newest {count} meetings are listed.", { count: MOST_LISTED })}</p>
      )}
    </div>
  )
}

/** One meeting of the list: when it began, its title, and how long and how full it is. It opens the meeting to read. */
function MeetingRow({ meeting, onOpen }: { meeting: Meeting; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="-mx-2.5 flex w-[calc(100%+1.25rem)] items-baseline gap-4 rounded-lg px-2.5 py-2 text-left text-body transition-colors hover:bg-white/[0.06]"
      >
        <span className="w-16 shrink-0 tabular-nums text-fg-3">{timeOfDay(meeting.startedAt)}</span>
        <span className="min-w-0 flex-1 truncate text-fg">{titleOf(meeting)}</span>
        <span className="shrink-0 text-fg-3">{summary(meeting)}</span>
      </button>
    </li>
  )
}

function Unread({ error, retry }: { error: CoreFailure; retry: () => void }) {
  return (
    <div className="space-y-3">
      <p className="text-body text-amber-200">{t("The meetings could not be read ({code}).", { code: error.code })}</p>
      <Button variant="secondary" size="md" onClick={retry}>
        {t("Try again")}
      </Button>
    </div>
  )
}

/** One meeting to read: when it was and how long, its lines by speaker, and the way to delete it. */
function MeetingReader({ meetingId, onClose }: { meetingId: string; onClose: () => void }) {
  const { data, error, reload } = useCoreCall("meetings.get", { meetingId })
  const back = (
    <Button variant="ghost" size="md" className="-ml-2.5 gap-1.5 px-2.5" onClick={onClose}>
      <ArrowLeft className="h-3.5 w-3.5" />
      {t("All meetings")}
    </Button>
  )
  if (data === null) {
    return (
      <div className="space-y-4">
        {back}
        {error?.code === "not_found" ? (
          <p className="text-body text-fg-3">{t("This meeting is no longer there.")}</p>
        ) : error ? (
          <Unread error={error} retry={reload} />
        ) : (
          <p className="text-body text-fg-3">{t("Loading…")}</p>
        )}
      </div>
    )
  }
  const { meeting } = data
  // Every line the core keeps is shown, an echo too: what is stored is not hidden from the one it is stored for.
  const turns = toTurns(storedLines(data.lines))
  return (
    <div className="space-y-5">
      {back}
      <header className="space-y-1">
        <h2 className="text-content font-medium text-fg">{titleOf(meeting)}</h2>
        <p className="text-body text-fg-3">
          {t("{day}, {time} · {summary}", {
            day: dayInWords(new Date(meeting.startedAt), new Date()),
            time: timeOfDay(meeting.startedAt),
            summary: summary(meeting)
          })}
        </p>
      </header>
      {turns.length === 0 ? (
        <p className="text-body text-fg-3">{t("Nothing was said in this meeting.")}</p>
      ) : (
        <div className="selectable grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 border-t border-white/[0.06] pt-4 text-body">
          {turns.map((turn, index) => (
            <Lines key={index} turn={turn} />
          ))}
        </div>
      )}
      <DeleteMeeting meetingId={meetingId} onDeleted={onClose} />
    </div>
  )
}

function Lines({ turn }: { turn: Turn }) {
  const name = turn.echo ? t("Echo") : turn.side === "you" ? t("You") : t("Them")
  const explained = turn.echo ? t("Your microphone picked this up from the speakers. It is kept out of search.") : undefined
  return (
    <>
      <span className="font-medium text-fg-3" title={explained}>
        {name}
      </span>
      <div className={turn.echo ? "min-w-0 space-y-1 text-fg-3" : "min-w-0 space-y-1 text-fg"}>
        {turn.texts.map((text, index) => (
          <p key={index}>{text}</p>
        ))}
      </div>
    </>
  )
}

/** Why a meeting was not deleted, in words. */
function deleteError(error: CoreFailure): string {
  if (error.code === "conflict") return t("This meeting is in session, so it can't be deleted here. Discard it from the toolbar instead.")
  if (error.code === "unavailable") return t("Kuroko's core is not running right now. Try again in a moment.")
  return t("Kuroko couldn't delete the meeting ({code}). Try again in a moment.", { code: error.code })
}

/** Deleting asks first, and says where the meeting's lines are erased and where a copy of them is not. */
function DeleteMeeting({ meetingId, onDeleted }: { meetingId: string; onDeleted: () => void }) {
  const [asking, setAsking] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const remove = async (): Promise<void> => {
    const reply = await core.call("meetings.delete", { meetingId })
    // One that is gone already is as deleted as it was asked to be.
    if (reply.ok || reply.error.code === "not_found") return onDeleted()
    setAsking(false)
    setFailure(deleteError(reply.error))
  }

  return (
    <div className="space-y-3 border-t border-white/[0.06] pt-4">
      {failure && <p className="text-body text-amber-200">{failure}</p>}
      {asking ? (
        <div className="space-y-3">
          <p className="max-w-prose text-body text-fg-2">{deletionInWords()}</p>
          <div className="flex gap-2">
            <Button variant="secondary" size="md" onClick={() => setAsking(false)}>
              {t("Cancel")}
            </Button>
            <Button variant="danger" size="md" onClick={() => void remove()}>
              {t("Delete meeting")}
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="secondary" size="md" onClick={() => setAsking(true)}>
          <Trash className="h-3.5 w-3.5" />
          {t("Delete this meeting…")}
        </Button>
      )}
    </div>
  )
}
