import { z } from "zod"
import type { SourceEvent } from "../connectors/contract"
import { appendBatch, type AppendResult } from "../ingest/append"
import { DERIVE_JOB } from "../ingest/derive"
import { isoTime } from "../ingest/encoding"
import { enqueueExtraction, EXTRACT_JOB, MEETING_READING_WAIT } from "../ingest/extract"
import { enqueue, type JobHandlers } from "../ingest/jobs"
import { truncateLogSoon } from "../ingest/truncate"
import { unitKeyOf } from "../ingest/units"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { insertAccount, markStreamOk, readAccount } from "../store/accounts"
import { answersAskedIn } from "../store/answers"
import type { Db } from "../store/database"
import { liveTranscriptLines, type LiveMember } from "../store/events"
import { deleteExtractionRuns, unitRuns } from "../store/extractionRuns"
import { deleteJobs } from "../store/jobs"
import { meetingLines, MEETINGS_ACCOUNT, readMeeting, type MeetingLine } from "../store/meetings"

/** The kind of the jobs that append the lines of a meeting which the log did not take when they were stored. */
export const CATCH_UP_JOB = "meeting_catch_up"
/** How long such a job waits each time: after the append that failed, and after each try of its own that fails. */
export const CATCH_UP_WAIT_MS = 60_000

/** What erasing a meeting's lines changed: the answers that go with its row or lost their lines, and the subjects whose facts changed. */
export interface ErasedMeeting {
  answerIds: string[]
  subjectIds: string[]
}

/** What takes the lines of the meetings that are kept into the event log, and out of it again. */
export interface MeetingLog {
  /**
   * Appends a stored line to the log, from where it is cut into chunks as any source's text is. When the log does not take
   * it, the failure is thrown, and a job is queued that catches the meeting up later.
   */
  append(line: MeetingLine): void
  /** Appends every line of a meeting that is kept again; the log takes the ones it lacks, which a process that died may have left. */
  catchUp(meetingId: string): void
  /**
   * Ends the answers still worked out in a meeting, removes its lines from the log, the search and the timeline, and has the database's
   * files cleared. Call it in the transaction that deletes the meeting, before its row goes; tell what it returns once that is stored.
   */
  erase(meetingId: string): ErasedMeeting
  /** What a job runner needs to catch up the meetings whose lines the log did not take: each is tried until the log has them. */
  handlers: JobHandlers
}

export interface MeetingLogSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /** Tells the background work that jobs may have been queued. */
  wake(): void
  /** Stops the answers that are still worked out for a question asked in the meeting: each holds its lines for the model. */
  endAnswers(meetingId: string): void
  /** The model that serves the `extract` role now, or null while none does: a stretch is queued for its reading only while one does. */
  extractionModel(): string | null
}

const SCOPE = "live"
const SOURCE = "meeting"
const STREAM = "transcript"
const REQUEST_SCHEMA = z.strictObject({ meetingId: z.string() })

export function createMeetingLog({ db, clock, random, logger, wake, endAnswers, extractionModel }: MeetingLogSeams): MeetingLog {
  const stream = { accountId: MEETINGS_ACCOUNT, stream: STREAM }

  /**
   * Stores events through the ingest every source uses, with the heads they move, the derivations they make due and, while a model serves
   * the role, the readings of the stretches named. Returns the ids of answers a removal among them took from, and of subjects changed.
   */
  function store(events: SourceEvent[], stretches: readonly string[] = []): Pick<AppendResult, "erasedAnswers" | "changedSubjects"> {
    if (events.length === 0) return { erasedAnswers: [], changedSubjects: [] }
    const at = isoTime(clock.now())
    const { erasedAnswers, changedSubjects } = db.transaction(() => {
      if (readAccount(db, MEETINGS_ACCOUNT) === undefined) {
        insertAccount(db, { id: MEETINGS_ACCOUNT, source: SOURCE, label: "Meetings", config: {}, status: "connected", createdAt: at })
      }
      const appended = appendBatch({ db, clock, random }, { ...stream, batch: { events, cursor: null, failures: [] }, windowEnd: at })
      markStreamOk(db, stream, { windowEnd: at, at })
      // Queued only while a model serves the role: the pass that runs once one does reads what was kept meanwhile.
      if (stretches.length > 0 && extractionModel() !== null) {
        const units = stretches.map((unitKey) => ({ accountId: MEETINGS_ACCOUNT, source: SOURCE, unitKey }))
        for (const unit of units) enqueueExtraction({ db, clock, random }, unit, MEETING_READING_WAIT)
      }
      return appended
    })
    wake()
    return { erasedAnswers, changedSubjects }
  }

  const titleOf = (meetingId: string): string | null => readMeeting(db, meetingId)?.title ?? null

  function catchUp(meetingId: string): void {
    const meeting = readMeeting(db, meetingId)
    // A meeting that is not kept never reaches the log, whoever asks: a job names its meeting from what the database holds.
    if (meeting === undefined || !meeting.keep) return
    // An echo is the other side's words over again, so it never enters the log.
    const lines = meetingLines(db, meetingId).filter((line) => !line.echo)
    store(
      lines.map((line) => segmentOf(line, meeting.title)),
      stretchesOf(lines)
    )
  }

  /** Queues the job that catches a meeting up after the wait: one job for a meeting, however often it is asked for. */
  function catchUpLater(meetingId: string): void {
    enqueue({ db, clock, random }, { kind: CATCH_UP_JOB, key: meetingId, payload: { meetingId }, delayMs: CATCH_UP_WAIT_MS })
  }

  return {
    append(line) {
      try {
        store([segmentOf(line, titleOf(line.meetingId))], stretchesOf([line]))
      } catch (err) {
        // The line is stored in its meeting, so the log owes it a place: nothing else would ever take it there.
        catchUpLater(line.meetingId)
        wake()
        throw err
      }
    },
    catchUp,
    erase(meetingId) {
      // First, and before this returns to whatever else runs: an answer under way would still send the meeting's lines to its model.
      endAnswers(meetingId)
      const now = isoTime(clock.now())
      const range = { accountId: MEETINGS_ACCOUNT, source: SOURCE, meetingId, fromSeq: 0, beforeSeq: Number.MAX_SAFE_INTEGER }
      const lines = liveTranscriptLines(db, range)
      const changed = db.transaction(() => {
        // Named while they are there: the answers asked in the meeting are deleted with its row, by whoever called.
        const asked = answersAskedIn(db, meetingId)
        const { erasedAnswers, changedSubjects } = store(lines.map((line) => removalOf(line, now)))
        // Every chunk of the meeting and every reading sent a line of it went as its lines' removals were stored. The cuts those asked
        // for would find each stretch gone and take only the note of one left unread for its length, which was sent nothing: taken here.
        for (const unitKey of new Set(lines.map((line) => unitKeyOf(line)))) {
          deleteJobs(db, DERIVE_JOB, unitJobKey(unitKey))
          deleteJobs(db, EXTRACT_JOB, unitJobKey(unitKey))
          deleteExtractionRuns(db, unitRuns(db, { accountId: MEETINGS_ACCOUNT, source: SOURCE, unitKey }))
        }
        // The meeting's own rows are deleted with this, and the database's log file holds them until it is emptied.
        truncateLogSoon({ db, clock, random })
        return { answerIds: [...new Set([...asked, ...erasedAnswers])], subjectIds: changedSubjects }
      })
      wake()
      return changed
    },
    handlers: {
      [CATCH_UP_JOB]: (payload) => {
        const { meetingId } = REQUEST_SCHEMA.parse(payload)
        try {
          catchUp(meetingId)
        } catch (err) {
          // Asked for again and not left to fail: a job that fails is given up at its fifth try, and these lines stay owed.
          catchUpLater(meetingId)
          logger.warn(SCOPE, "catch_up_failed", { meetingId, ...errorFields(err) })
        }
      }
    }
  }
}

/** The key the cut and the reading of a unit of the meetings are queued under: a unit of an erased meeting needs neither any more. */
function unitJobKey(unitKey: string): string {
  return JSON.stringify([MEETINGS_ACCOUNT, SOURCE, unitKey])
}

/** The stretches of their meetings that lines fall in, each once: the units they are cut and read in. */
function stretchesOf(lines: readonly MeetingLine[]): string[] {
  const keys = lines.map(({ meetingId, seq, createdAt }) =>
    unitKeyOf({
      kind: "transcript_segment",
      objectId: objectIdOf(meetingId, seq),
      parentId: null,
      containerId: meetingId,
      createdAt,
      hasReplies: false,
      seq
    })
  )
  return [...new Set(keys)]
}

function objectIdOf(meetingId: string, seq: number): string {
  return `transcript_segment:${meetingId}/${seq}`
}

/** A stored line as the event every source's transcript lines are: the channel is the speaker, so nobody is named. */
function segmentOf(line: MeetingLine, meetingTitle: string | null): SourceEvent {
  const { meetingId, seq, channel, startMs, endMs, text, createdAt } = line
  return {
    source: SOURCE,
    kind: "transcript_segment",
    objectId: objectIdOf(meetingId, seq),
    sourceVersion: createdAt,
    op: "upsert",
    via: "push",
    occurredAt: createdAt,
    actorRef: null,
    visibility: "private",
    payload: { url: null, createdAt, authorName: null, meetingId, meetingTitle, seq, channel, startMs, endMs, text }
  }
}

function removalOf(line: LiveMember, now: string): SourceEvent {
  // Never dated before the line it removes, whatever the clock has done since: an older removal would leave the line standing.
  const occurredAt = line.occurredAt > now ? line.occurredAt : now
  return {
    source: SOURCE,
    kind: "transcript_segment",
    objectId: line.objectId,
    // Sorts after the line's own version, which is a time, also when both are of one millisecond.
    sourceVersion: `${occurredAt} erased`,
    op: "tombstone",
    via: "push",
    occurredAt,
    actorRef: null,
    visibility: line.visibility,
    payload: null
  }
}
