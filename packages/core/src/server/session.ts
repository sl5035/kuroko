import type { EventName, EventParams, MethodResult, SecretName } from "@kuroko/protocol"
import type { KeytermSource } from "../live/keyterms"
import type { Suggestions } from "../live/questions/suggestions"
import type { QuestionWatch } from "../live/questions/watch"
import { createLiveSession, type LiveEvent, type LiveSession } from "../live/session"
import type { SttProvider } from "../live/stt/types"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Db } from "../store/database"
import { tellAnswersChanged } from "./answers"
import { tellFactsChanged } from "./facts"
import type { MeetingCalendar } from "./meetingCalendar"
import type { MeetingLog } from "./meetingLog"
import type { ServiceHandlers } from "./rpc"
import { sttProviderOf } from "./stt"

/** Where the core's one session stands, and in which meeting: none while it is idle. */
export type SessionStanding = MethodResult<"session.get">

/** The core's meeting session, with what the rest of the wiring asks of it. */
export interface SessionService {
  session: LiveSession
  standing(): SessionStanding
  /** Ends the session as a core that stops does: a meeting that is kept is left interrupted. A failure is logged, not thrown. */
  interrupt(): void
  /** Told of a key that was forgotten or replaced: a session that is live on the provider built with it is paused. */
  keyChanged(name: SecretName): void
}

export interface SessionSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /** The configured speech-to-text provider, or throws the RpcError `not_configured`. */
  sttProvider(): SttProvider
  /** What a stream at a provider is to listen for now; none while the user has key terms switched off. */
  keyterms: KeytermSource
  meetingLog: MeetingLog
  /** What watches the other side's lines for questions. */
  questions: QuestionWatch
  /** The chips, told of the user's words, which hold a chip back, and of the session's states. */
  suggestions: Pick<Suggestions, "userSpoke" | "sessionChanged">
  /** The meeting calendar, told as the session ends. */
  calendar: Pick<MeetingCalendar, "changed">
  /** Sends an event to every connection subscribed to it. */
  publish<E extends EventName>(event: E, params: EventParams<E>): void
}

type SessionHandlers = Pick<
  ServiceHandlers,
  "session.start" | "session.pause" | "session.resume" | "session.finish" | "session.discard" | "session.get" | "session.transcriptEvent"
>

const IDLE: SessionStanding = { state: "idle", meetingId: null }

/** Builds the session of a core: what it tells goes out as the protocol's events, and the lines it keeps go into the event log. */
export function createSessionService({
  sttProvider,
  keyterms,
  meetingLog,
  suggestions,
  calendar,
  publish,
  ...seams
}: SessionSeams): SessionService {
  let standing = IDLE

  function emit(event: LiveEvent): void {
    if (event.type === "transcript") {
      const { type: _type, ...line } = event
      publish("session.transcript", line)
      // An echo is the other side's voice coming back: only the user's own words hold a chip back.
      if (line.channel === "microphone" && !line.echo) suggestions.userSpoke(line.meetingId)
    } else if (event.type === "notice") {
      publish("session.notice", { code: event.code, channel: event.channel })
    } else if (event.type === "answers") {
      tellAnswersChanged(publish, event.answerIds)
    } else if (event.type === "facts") {
      tellFactsChanged(publish, event.subjectIds)
    } else {
      const { state, meetingId, reason } = event
      // Noted before anyone is told, so that whoever asks on hearing of the change is answered with it.
      standing = state === "idle" ? IDLE : { state, meetingId }
      publish("session.state", { state, meetingId, reason })
      // Between these the meeting's row was written: it began, changed its status, ended or was erased.
      if (state === "live" || state === "paused" || state === "idle") publish("meetings.changed", { meetingId })
      // The match and the meetings to choose from end with the session, and windows hear of it now; this never throws.
      if (state === "idle") calendar.changed()
      // Told last: what the chips throw, which the session logs, keeps no client from hearing of the change.
      suggestions.sessionChanged(meetingId, state)
    }
  }

  const session = createLiveSession({
    ...seams,
    sttProvider,
    keyterms,
    emit,
    onLineStored: (line) => meetingLog.append(line),
    onMeetingErased: (meetingId) => meetingLog.erase(meetingId)
  })

  return {
    session,
    standing: () => standing,
    interrupt() {
      try {
        session.stop()
      } catch (err) {
        // An isolation boundary: the streams are closed all the same, and the next start finds the meeting as it was left.
        seams.logger.error("live", "stop_failed", errorFields(err))
      }
    },
    keyChanged(name) {
      const provider = sttProviderOf(name)
      if (provider !== undefined) session.keyChanged(provider)
    }
  }
}

/** The methods that run the meeting session; the calendar hears of each meeting that starts, to match it to its event. */
export function sessionHandlers(
  { session, standing, interrupt }: SessionService,
  calendar: Pick<MeetingCalendar, "started">
): SessionHandlers {
  return {
    "session.start"({ title, keep, source, continues, event }, { connectionId, signal }) {
      const started = session.start({ connectionId, title, keep, source, continues })
      // Only the connection that started a session can feed it, so once that has gone its streams would be billed for nothing.
      const leave = (): void => {
        if (standing().meetingId === started.meetingId) interrupt()
      }
      signal.addEventListener("abort", leave, { once: true })
      calendar.started(started.meetingId, event)
      return started
    },
    "session.pause"() {
      session.pause()
      return {}
    },
    "session.resume"() {
      session.resume()
      return {}
    },
    "session.finish": () => session.finish(),
    "session.discard"() {
      session.discard()
      return {}
    },
    "session.get": () => standing(),
    "session.transcriptEvent"({ kind, channel, text, startMs, endMs }, { connectionId }) {
      const event = kind === "turnEnd" ? { type: kind, channel, atMs: endMs } : { type: kind, channel, text, startMs, endMs }
      session.transcriptEvent(connectionId, event)
      return {}
    }
  }
}
