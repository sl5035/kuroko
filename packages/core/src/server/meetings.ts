import { type MethodResult, RpcError } from "@kuroko/protocol"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { deleteMeeting, listMeetings, meetingLines, readMeeting, type MeetingSummary } from "../store/meetings"
import { tellAnswersChanged } from "./answers"
import { tellFactsChanged } from "./facts"
import type { MeetingLog } from "./meetingLog"
import type { ServiceHandlers } from "./rpc"
import type { SessionStanding } from "./session"

export interface MeetingsDependencies {
  db: Db
  meetingLog: MeetingLog
  logger: Logger
  /** Where the session stands, which says which meeting is in session. */
  standing(): SessionStanding
}

type Meeting = MethodResult<"meetings.get">["meeting"]

/** The methods that list the meetings, read one's lines and erase one. */
export function meetingsHandlers({
  db,
  meetingLog,
  logger,
  standing
}: MeetingsDependencies): Pick<ServiceHandlers, "meetings.list" | "meetings.get" | "meetings.delete"> {
  return {
    "meetings.list": (page) => ({ meetings: listMeetings(db, page).map(shown) }),
    "meetings.get"({ meetingId }) {
      const meeting = readMeeting(db, meetingId)
      if (meeting === undefined) throw noSuchMeeting()
      const lines = meetingLines(db, meetingId).map(({ seq, channel, startMs, endMs, text, echo }) => {
        return { seq, channel, startMs, endMs, text, echo }
      })
      return { meeting: shown(meeting), lines }
    },
    "meetings.delete"({ meetingId }, { afterResponse, publish }) {
      // Deleted under a session, the meeting would take no further line: every one that followed would fail to be stored.
      if (standing().meetingId === meetingId) {
        throw new RpcError("conflict", "the meeting is in session: discard the session to erase it")
      }
      // Together or not at all: a meeting that is gone must not leave its lines in the log, nor the other way round.
      const erased = db.transaction(() => {
        const changed = meetingLog.erase(meetingId)
        return deleteMeeting(db, meetingId) ? changed : undefined
      })
      if (erased === undefined) throw noSuchMeeting()
      logger.info("live", "meeting_deleted", { meetingId, answers: erased.answerIds.length })
      afterResponse(() => {
        publish("meetings.changed", { meetingId })
        tellAnswersChanged(publish, erased.answerIds)
        tellFactsChanged(publish, erased.subjectIds)
      })
      return {}
    }
  }
}

function shown({ id, ...meeting }: MeetingSummary): Meeting {
  return { meetingId: id, ...meeting }
}

function noSuchMeeting(): RpcError {
  return new RpcError("not_found", "no meeting has that id")
}
