import { AUDIO_CHANNEL_MICROPHONE, AUDIO_SAMPLE_RATE_HZ, type AudioFrame, RpcError } from "@kuroko/protocol"
import type { Cancel, Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import { settleCandidatesLeftPending } from "../store/candidates"
import type { Db } from "../store/database"
import {
  appendMeetingLine,
  deleteMeeting,
  insertMeeting,
  meetingLines,
  readMeeting,
  setMeetingStatus,
  unfinishedMeetings,
  type MeetingChannel,
  type MeetingLine
} from "../store/meetings"
import { closeSttUsageLeftOpen } from "../store/sttUsage"
import { ECHO_HOLD_MS, EchoFilter, type EchoLine } from "./echo"
import type { KeytermSource } from "./keyterms"
import type { QuestionWatch } from "./questions/watch"
import { SttError, type SttListener, type SttProvider, type SttProviderName, type SttSegment, type SttStream } from "./stt/types"
import { createSttMeter, type SttTally } from "./sttMeter"

export const LIVE_STATES = ["idle", "starting", "live", "paused", "finishing"] as const
export type LiveState = (typeof LIVE_STATES)[number]

/**
 * Everything that can happen to a session: what a client asks of it, what a speech-to-text stream says or does, and
 * the key its provider was built with being forgotten or replaced.
 */
export const LIVE_INPUTS = [
  "start",
  "pause",
  "resume",
  "finish",
  "discard",
  "audio",
  "transcriptEvent",
  "stop",
  "streamWords",
  "streamFailed",
  "keyChanged"
] as const
export type LiveInput = (typeof LIVE_INPUTS)[number]

/** What an input leads to: "refuse" answers with the RpcError `conflict`, "drop" and "ignore" change nothing. */
export type LiveDecision =
  "begin" | "pause" | "resume" | "finish" | "join" | "discard" | "interrupt" | "send" | "take" | "retry" | "drop" | "ignore" | "refuse"

const DECISIONS: Readonly<Record<LiveState, Readonly<Record<LiveInput, LiveDecision>>>> = {
  idle: {
    start: "begin",
    pause: "refuse",
    resume: "refuse",
    finish: "refuse",
    discard: "refuse",
    audio: "drop",
    transcriptEvent: "refuse",
    stop: "ignore",
    streamWords: "drop",
    streamFailed: "ignore",
    keyChanged: "ignore"
  },
  starting: {
    start: "refuse",
    pause: "refuse",
    resume: "refuse",
    finish: "refuse",
    discard: "refuse",
    audio: "drop",
    transcriptEvent: "refuse",
    stop: "interrupt",
    streamWords: "drop",
    streamFailed: "ignore",
    keyChanged: "ignore"
  },
  live: {
    start: "refuse",
    pause: "pause",
    resume: "ignore",
    finish: "finish",
    discard: "discard",
    audio: "send",
    transcriptEvent: "take",
    stop: "interrupt",
    streamWords: "take",
    streamFailed: "retry",
    keyChanged: "pause"
  },
  // The streams a pause or a finish closes still say their last words, so those are taken; their failures no longer matter.
  paused: {
    start: "refuse",
    pause: "ignore",
    resume: "resume",
    finish: "finish",
    discard: "discard",
    audio: "drop",
    transcriptEvent: "refuse",
    stop: "interrupt",
    streamWords: "take",
    streamFailed: "ignore",
    // A resume asks for the provider again, whatever the pause was for.
    keyChanged: "ignore"
  },
  finishing: {
    start: "refuse",
    pause: "refuse",
    resume: "refuse",
    finish: "join",
    discard: "discard",
    audio: "drop",
    transcriptEvent: "refuse",
    stop: "interrupt",
    streamWords: "take",
    streamFailed: "ignore",
    // Its streams are closing already, and none is opened in their place.
    keyChanged: "ignore"
  }
}

/** The session's one rule book: what each input does in each state. */
export function decide(state: LiveState, input: LiveInput): LiveDecision {
  return DECISIONS[state][input]
}

/** Why a session changed state: the input that asked for it, or what went wrong. */
export type LiveReason =
  "start" | "pause" | "resume" | "finish" | "discard" | "stop" | "stt_failed" | "stt_auth" | "stt_key_changed" | "failed"

export type LiveNoticeCode = "stt_reconnecting" | "stt_recovered" | "stt_failed" | "stt_auth" | "stt_key_changed" | "audio_gap"

/** What clients are told. A line's `seq` is null while its words are still in progress; times are milliseconds into the meeting. */
export type LiveEvent =
  | { type: "state"; state: LiveState; meetingId: string; reason: LiveReason }
  | {
      type: "transcript"
      meetingId: string
      seq: number | null
      channel: MeetingChannel
      text: string
      final: boolean
      startMs: number
      endMs: number
      echo: boolean
    }
  | { type: "notice"; code: LiveNoticeCode; channel: MeetingChannel }
  /** The stored answers that went with a meeting the session erased, or lost their lines to it: told once that is stored. */
  | { type: "answers"; answerIds: string[] }
  /** The subjects whose facts changed with a meeting the session erased: told once that is stored. */
  | { type: "facts"; subjectIds: string[] }

export interface StartRequest {
  /** The connection that owns the session: only its audio and its transcript events are taken. */
  connectionId: string
  title?: string
  /** False for a meeting that is used live and erased when it ends. */
  keep: boolean
  /** "audio" has the core run speech-to-text; "transcript" takes the words of a client that already did. */
  source: "audio" | "transcript"
  /** A meeting that was interrupted, to carry on in: it keeps its title, and stays a meeting that is kept. */
  continues?: string
}

/** Words a client heard itself, with times in milliseconds from the start of the session. */
export type TranscriptInput =
  | { type: "partial" | "final"; channel: MeetingChannel; text: string; startMs: number; endMs: number }
  | { type: "turnEnd"; channel: MeetingChannel; atMs: number }

export interface FinishResult {
  meetingId: string
  /** How many lines the meeting held when it ended, echoes included. */
  lines: number
}

export interface LiveSessionDeps {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /** The configured provider, or throws the RpcError `not_configured` that says which key or setting is missing. */
  sttProvider(): SttProvider
  /**
   * The names and terms a stream at this provider is to listen for now, the most important first, and none while the user has
   * them switched off. What it throws is logged, and the stream goes on with the terms it has.
   */
  keyterms: KeytermSource
  /** Tells clients. What it throws is logged, and undoes nothing that was stored or decided. */
  emit(event: LiveEvent): void
  /** Hands the rest of the core a stored line of a meeting that is kept; never an echo. */
  onLineStored(line: MeetingLine): void
  /**
   * Tells the rest of the core of a meeting the session erases, kept or not, in the transaction that deletes its rows and before
   * they go: whoever took its lines removes what it kept of them, and returns the ids of the answers that go or lose their lines,
   * and of the subjects whose facts changed.
   */
  onMeetingErased(meetingId: string): { answerIds: string[]; subjectIds: string[] }
  /** Told what the meeting in session says while it is live, and to let go when it pauses or ends; what it throws is logged. */
  questions: QuestionWatch
}

/** The one meeting session of a core. Every refusal is the RpcError `conflict`. */
export interface LiveSession {
  /** Stores the meeting as live before it returns. */
  start(request: StartRequest): { meetingId: string }
  /** Closes the speech-to-text streams, which a provider bills for while they are open. */
  pause(): void
  resume(): void
  /** Waits for the streams' last words, then stores the end; a meeting that is not kept is erased instead. */
  finish(): Promise<FinishResult>
  /** Erases the meeting, whether it was to be kept or not. */
  discard(): void
  audio(connectionId: string, frame: AudioFrame): void
  transcriptEvent(connectionId: string, event: TranscriptInput): void
  /**
   * For a provider whose key was forgotten or replaced: a session that is live on it is paused, with a notice for each
   * channel, so that no stream stays open on that key and none is opened with it. A resume builds the provider again.
   */
  keyChanged(provider: SttProviderName): void
  /** For a core that is stopping: the meeting is left interrupted, so that it can be continued. */
  stop(): void
  /**
   * For a start: interrupts every meeting a process that died left live or paused, erases those that were not to be kept,
   * closes the row of every stream that process left open, and marks as stopped the candidates it left pending.
   */
  recover(): void
  /**
   * Where the newest words heard in the meeting in session end, in milliseconds into it: finished or in progress, stored or
   * not. Undefined for any other meeting: of that one the stored lines are all there is.
   */
  saidTo(meetingId: string): number | undefined
}

/** From `sent` samples into a stream on, what the stream hears is the meeting's audio from sample `at` on. */
interface Leg {
  sent: number
  at: number
}

/** A frame as the session keeps it: where it lies in the meeting, in samples, and when it arrived on the monotonic clock. */
interface Heard {
  at: number
  samples: Int16Array
  arrivedAt: number
}

/**
 * A run of a channel's audio that is heard once: by one stream, and by those opened in its place when it fails. What is
 * said of it is compared within it, to tell what was heard twice.
 */
interface Stretch {
  /** Where the stretch begins in the meeting, in samples: a stream that is reopened is sent the kept audio from here on. */
  from: number
  /** Where the newest finished line of the stretch ends, in milliseconds into the meeting. */
  finalToMs: number
}

/** What the session notes about one stream. */
interface StreamRun {
  stretch: Stretch
  legs: Leg[]
  sent: number
  openedAt: number
  limitMs: number | undefined
  /** Whether the stream began with audio kept from before it was opened, which it hears later than it was said. */
  replayed: boolean
  /** The words the stream last said in progress; null once it has said them finished. */
  inProgress: Line | null
  /** Set once the stream was cut off or has closed: nothing it says counts any more. */
  over: boolean
  /** The count kept of the stream for what it costs; null until its provider has opened it. */
  tally: SttTally | null
  /** The key terms the stream was last given. */
  keyterms: string[]
  /** When the stream was last given key terms or asked whether they had changed, on the monotonic clock. */
  keytermsAt: number
}

interface OpenStream extends StreamRun {
  stream: SttStream
}

interface Channel {
  name: MeetingChannel
  open: OpenStream | null
  /** Cancels the reopening of a stream that failed, while that waits. */
  retry: Cancel | null
  /** The sample the next frame starts at when no audio is missing; null before the first frame of a stretch. */
  next: number | null
  /** Where in the meeting the channel has been heard to, in samples; null before its first frame. */
  heardTo: number | null
  ring: Heard[]
  ringSamples: number
  stretch: Stretch
  /** When the channel's streams failed, on the monotonic clock, within the last minute. */
  failures: number[]
  /** Whether a stream of the channel failed and none has been heard from since. */
  recovering: boolean
  /** How many streams in a row the provider refused while they held key terms, with no turn ended on such a stream between them. */
  keytermRefusals: number
  /** What a stream that ended unasked had said in progress and is neither stored nor said finished by a stream since; null when nothing. */
  cutOff: Line | null
}

interface Line extends EchoLine {
  /** When the audio of the line's last word arrived, on the monotonic clock; null when that is not known. */
  heardAt: number | null
  /** The number a line that still waits was given, because a line said after it was stored first; null until then. */
  seq: number | null
}

interface Session {
  meetingId: string
  connectionId: string
  source: StartRequest["source"]
  keep: boolean
  provider: SttProvider | null
  /** Where this session's times begin in the meeting: after the last stored line of a meeting that is continued. */
  offsetMs: number
  /** What places the sample clock in the meeting: sample `sample` is the meeting's sample `at`. */
  base: { sample: number; at: number } | null
  heardTo: number
  /** Where the newest words heard end, in milliseconds into the meeting: finished or in progress, stored or not. */
  saidToMs: number
  channels: Record<MeetingChannel, Channel>
  echo: EchoFilter<Line>
  echoTimer: Cancel | null
  /** Streams that were asked to finish and have not closed yet. */
  retired: Set<OpenStream>
  flushes: Set<Promise<void>>
  /** Ends a finish's wait for those streams at once; null while no finish waits. */
  stopWaiting: (() => void) | null
  /** The number the next line is given. */
  nextSeq: number
  counts: { lines: number; echoes: number; repeats: number; gaps: number }
}

/** How much of each channel's newest audio is kept in memory, to send again to a stream that replaces one that failed. */
export const REPLAY_MS = 5_000
/** A channel whose streams fail this often within the window pauses the session, instead of being reopened for ever. */
export const MAX_STREAM_FAILURES = 5
export const FAILURE_WINDOW_MS = 60_000
/** From this long before a provider's time limit, a stream is replaced at the next end of a turn. */
export const STREAM_LIMIT_MARGIN_MS = 5 * 60_000
/** How long a finish waits for the streams' last words. */
export const FINISH_FLUSH_MS = 2_500
/** How long a stream keeps the key terms it has before they are read again, at the next end of a turn. */
export const KEYTERM_REFRESH_MS = 60_000
/** A channel whose provider refuses this many streams in a row that held key terms goes on without them for the rest of the session. */
export const MAX_KEYTERM_REFUSALS = 2

const SCOPE = "live"
const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
const REPLAY_SAMPLES = REPLAY_MS * SAMPLES_PER_MS
const FIRST_RECONNECT_MS = 500
// How many times faster than it was said a provider takes audio that it is sent at once, at the most: 1.25 is what
// the documentation of both AssemblyAI and Deepgram gave on 2026-12-05.
const BACKLOG_RATE = 1.25

/** How long a failed stream waits to be reopened: half a second, then twice as long for each further failure in the window. */
export function reconnectDelayMs(failures: number): number {
  return FIRST_RECONNECT_MS * 2 ** (failures - 1)
}

/** Builds the session of a core; it holds no meeting until `start`. */
export function createLiveSession(deps: LiveSessionDeps): LiveSession {
  const { db, clock, random, logger } = deps
  const meter = createSttMeter({ db, clock, random, logger })
  let state: LiveState = "idle"
  let session: Session | null = null
  let finishing: Promise<FinishResult> | null = null
  // Frames that were not taken, by why, since they were last logged: a count per frame would flood the log.
  const dropped = { stray: 0, paused: 0, foreign: 0 }

  const isoNow = (): string => new Date(clock.now()).toISOString()

  function refusal(input: LiveInput): RpcError {
    return new RpcError("conflict", `the session is ${state}, so it cannot take ${input}`)
  }

  function tell(event: LiveEvent): void {
    try {
      deps.emit(event)
    } catch (err) {
      // An isolation boundary: what was stored and decided stands, whatever becomes of telling a client about it.
      logger.error(SCOPE, "emit_failed", { event: event.type, ...errorFields(err) })
    }
  }

  /** Runs what a stream or a timer set off. Neither can take a throw, so it is logged by name instead. */
  function contained(fn: () => void): void {
    try {
      fn()
    } catch (err) {
      logger.error(SCOPE, "event_failed", errorFields(err))
    }
  }

  /** Tells the watch for questions what the meeting says, while the session is live: what a paused or ending one stores is not told. */
  function tellWatch(call: (questions: QuestionWatch) => void): void {
    if (state === "live") watching(call)
  }

  /** Has the watch for questions act, whatever state the session is in; what it throws is logged and changes nothing else. */
  function watching(call: (questions: QuestionWatch) => void): void {
    try {
      call(deps.questions)
    } catch (err) {
      // An isolation boundary: noticing a question is never worth a line of the transcript.
      logger.error(SCOPE, "questions_failed", errorFields(err))
    }
  }

  /**
   * Deletes a meeting with its lines, and has the rest of the core let go of what it holds of it: together or not at all.
   * Returns the ids of the answers that went with it or lost their lines to it, and of the subjects whose facts changed.
   */
  function erase(meetingId: string): { answerIds: string[]; subjectIds: string[] } {
    return db.transaction(() => {
      // Asked first: the answers that were asked in the meeting go with its row, and can be named only while it is there.
      const changed = deps.onMeetingErased(meetingId)
      deleteMeeting(db, meetingId)
      return changed
    })
  }

  /** Erases the meeting of the session, and tells clients which answers and subjects' facts changed with it once that is stored. */
  function eraseAndTell(meetingId: string): void {
    const { answerIds, subjectIds } = erase(meetingId)
    if (answerIds.length > 0) tell({ type: "answers", answerIds })
    if (subjectIds.length > 0) tell({ type: "facts", subjectIds })
  }

  function reportDropped(): void {
    if (dropped.stray + dropped.paused + dropped.foreign === 0) return
    logger.info(SCOPE, "frames_dropped", { ...dropped })
    dropped.stray = dropped.paused = dropped.foreign = 0
  }

  function enter(next: LiveState, meetingId: string, reason: LiveReason): void {
    reportDropped()
    state = next
    tell({ type: "state", state: next, meetingId, reason })
  }

  /** The interrupted meeting a session is to carry on in, or throws the RpcError that says why it cannot. */
  function continuable(id: string, keep: boolean): string {
    const meeting = readMeeting(db, id)
    if (meeting === undefined) throw new RpcError("not_found", "no meeting has the id the session was to continue")
    if (meeting.status !== "interrupted") {
      throw new RpcError("conflict", `a meeting that is ${meeting.status} cannot be continued: only an interrupted one can`)
    }
    // An interrupted meeting is one that is kept: carried on as one that is not, its earlier lines would outlast it.
    if (!keep) throw new RpcError("conflict", "a meeting that is continued stays a meeting that is kept")
    return meeting.id
  }

  /** Numbers the microphone lines that still wait and began before a line about to be stored: said first, they come first. */
  function numberEarlier(live: Session, line: Line): void {
    for (const waiting of live.echo.waiting()) {
      if (waiting.startMs >= line.startMs) return
      if (waiting.seq === null) {
        waiting.seq = live.nextSeq
        live.nextSeq += 1
      }
    }
  }

  /** Stores a finished line, and only then tells of it: a line a client has seen is never one a crash can lose. */
  function keepLine(live: Session, line: Line, echo: boolean): void {
    const { channel, startMs, endMs, text, words } = line
    const seq = line.seq ?? live.nextSeq
    const stored = { meetingId: live.meetingId, seq, channel, startMs, endMs, text, words, echo, createdAt: isoNow() }
    appendMeetingLine(db, stored)
    // Used up only by a line that is stored: one the database refused leaves its number to the next.
    if (line.seq === null) live.nextSeq = seq + 1
    live.counts.lines += 1
    if (echo) live.counts.echoes += 1
    if (line.heardAt !== null) {
      // The delay speech-to-text adds: from the arrival of the last word's audio to the line being stored.
      logger.info(SCOPE, "line_timing", { meetingId: live.meetingId, seq, channel, sttMs: Math.round(clock.monotonic() - line.heardAt) })
    }
    tell({ type: "transcript", meetingId: live.meetingId, seq, channel, text, final: true, startMs, endMs, echo })
    tellWatch((questions) => questions.stored(stored))
    if (!live.keep || echo) return
    try {
      deps.onLineStored(stored)
    } catch (err) {
      // An isolation boundary: the line is stored, and what the rest of the core failed to do with it is its own to make up for.
      logger.error(SCOPE, "line_handler_failed", { meetingId: live.meetingId, seq, ...errorFields(err) })
    }
  }

  /**
   * Stores the microphone lines the echo filter is done with: all of them when `all`, else those whose wait is over. One
   * that cannot be stored stays in the filter with the lines after it, and the failure is thrown.
   */
  function judge(live: Session, all: boolean): void {
    live.echo.release(clock.monotonic(), all, ({ line, echo }) => keepLine(live, line, echo))
  }

  function scheduleEcho(live: Session): void {
    const due = live.echo.nextRelease()
    if (live.echoTimer !== null || due === null) return
    const wait = due - clock.monotonic()
    live.echoTimer = clock.setTimeout(
      () =>
        contained(() => {
          live.echoTimer = null
          try {
            judge(live, false)
          } finally {
            // Also when a line could not be stored: it still waits, and so do the lines after it.
            scheduleEcho(live)
          }
        }),
      // A line that waits for a stream to be reopened has no time to be judged at yet, and one whose time has passed could
      // not be stored: each is looked at again after the usual wait.
      wait > 0 && wait !== Infinity ? wait : ECHO_HOLD_MS
    )
  }

  /**
   * Takes words in progress or a finished line, whoever heard them: a stream, or a client that did its own speech-to-text.
   * Throws the RpcError `invalid_params` for a line timed beyond what a number holds exactly, before anything is done with it.
   */
  function take(live: Session, heard: Line, stretch: Stretch): void {
    if (heard.text.trim() === "") return
    // Whoever timed it so, a provider or a client whose meeting has been carried on: stored, the line could not be read back.
    if (!Number.isSafeInteger(heard.endMs)) {
      throw new RpcError("invalid_params", `a line cannot end ${heard.endMs} ms into its meeting: no number holds that many exactly`)
    }
    // A stream that replaces a failed one hears the channel's last seconds again: what it says of them is known already.
    const line = unheard(heard, stretch.finalToMs)
    if (line === null) {
      if (heard.final) live.counts.repeats += 1
      return
    }
    // Before the line is stored or held: a microphone line waits a second for its row, and words in progress never have one.
    live.saidToMs = Math.max(live.saidToMs, line.endMs)
    if (!line.final) {
      const { channel, text, startMs, endMs } = line
      const echo = live.echo.feed(line, clock.monotonic())
      tell({ type: "transcript", meetingId: live.meetingId, seq: null, channel, text, final: false, startMs, endMs, echo })
      return
    }
    if (line.channel === "microphone") {
      // A microphone line waits in the echo filter for what the other side said at the same time.
      live.echo.feed(line, clock.monotonic())
      scheduleEcho(live)
    } else {
      numberEarlier(live, line)
      keepLine(live, line, false)
      live.echo.feed(line, clock.monotonic())
    }
    // Moved on only once the line is stored, or held to be: one that could not be stored is taken when it is said again.
    stretch.finalToMs = line.endMs
  }

  /**
   * Stores what a channel's stream had said in progress when it ended unasked, as far as it began before `fromMs`, where
   * the audio the next stream is sent begins: no stream will say those words again.
   */
  function keepCutOff(live: Session, channel: Channel, fromMs: number): void {
    if (channel.cutOff === null) return
    const [lost, sentAgain] = cutAt(channel.cutOff, fromMs)
    // Still owed until the next stream has said them finished: what it says of them in progress is lost with it if it ends first.
    channel.cutOff = sentAgain
    if (lost !== null) contained(() => take(live, { ...lost, final: true }, channel.stretch))
  }

  /** Asks a stream for its last words and lets it close; until it has, what it says still counts. */
  function retire(live: Session, open: OpenStream): void {
    live.retired.add(open)
    const flush = open.stream
      .finish()
      .catch((err: unknown) => logger.warn(SCOPE, "stream_finish_failed", { meetingId: live.meetingId, ...errorFields(err) }))
      .finally(() => {
        live.retired.delete(open)
        live.flushes.delete(flush)
      })
    live.flushes.add(flush)
  }

  /** Stops a channel's stream, so that the next frame begins a new stretch of audio on a new one. */
  function quiet(live: Session, channel: Channel): void {
    channel.retry?.()
    channel.retry = null
    // What a failed stream had said in progress is stored now: either no stream is opened in its place, or the one that
    // was is closing and may say none of it.
    keepCutOff(live, channel, Infinity)
    if (channel.open !== null) retire(live, channel.open)
    channel.open = null
    channel.next = null
  }

  function pauseSession(live: Session, reason: LiveReason): void {
    setMeetingStatus(db, live.meetingId, { status: "paused", endedAt: null })
    for (const channel of channelsOf(live)) quiet(live, channel)
    // Only now: closing the streams can store words they owed while the session is still live, and nothing said before the
    // pause may wait to be joined to what is said after it.
    watching((questions) => questions.stop())
    logger.info(SCOPE, "paused", { meetingId: live.meetingId, reason })
    enter("paused", live.meetingId, reason)
  }

  /** Counts a failure of a channel's stream, and reopens the stream after a wait or, when that cannot help, pauses the session. */
  function streamFailed(live: Session, channel: Channel, error: SttError): void {
    const now = clock.monotonic()
    // Time alone forgets a failure: a stream that works between two failures does not.
    channel.failures = [...channel.failures.filter((at) => now - at < FAILURE_WINDOW_MS), now]
    const failures = channel.failures.length
    const { failure, code } = error
    channel.recovering = true
    logger.warn(SCOPE, "stream_failed", { meetingId: live.meetingId, channel: channel.name, failure, code, failures })
    const hopeless = failure === "auth" ? "stt_auth" : failures >= MAX_STREAM_FAILURES ? "stt_failed" : null
    if (hopeless !== null) {
      tell({ type: "notice", code: hopeless, channel: channel.name })
      pauseSession(live, hopeless)
      return
    }
    tell({ type: "notice", code: "stt_reconnecting", channel: channel.name })
    channel.retry = clock.setTimeout(
      () =>
        contained(() => {
          channel.retry = null
          const open = openStream(live, channel)
          channel.open = open
          if (open === null) return
          // The words spoken across the break are in the audio kept from before it and since, as far as the stretch goes back.
          open.replayed = true
          const kept = channel.ring.filter((heard) => heard.at >= channel.stretch.from)
          keepCutOff(live, channel, (kept[0]?.at ?? Infinity) / SAMPLES_PER_MS)
          for (const heard of kept) sendTo(open, heard)
        }),
      reconnectDelayMs(failures)
    )
  }

  function listenerFor(live: Session, channel: Channel, run: StreamRun): SttListener {
    const counts = (): boolean => !run.over && session === live && decide(state, "streamWords") === "take"
    const proven = (): void => {
      if (!channel.recovering || channel.open !== run) return
      channel.recovering = false
      tell({ type: "notice", code: "stt_recovered", channel: channel.name })
    }
    const said = (segment: SttSegment, final: boolean): void => {
      if (!counts()) return
      proven()
      const line = lineOf(channel, run, segment, final)
      run.inProgress = final ? null : line
      // What the stream before it had said stays owed until this one has said it finished: said again only in progress, it
      // would be lost with this stream.
      if (final && channel.open === run && channel.cutOff !== null) channel.cutOff = unheard(channel.cutOff, line.endMs)
      take(live, line, run.stretch)
    }
    return {
      partial: (segment) => contained(() => said(segment, false)),
      final: (segment) => contained(() => said(segment, true)),
      turnEnd: (atMs) =>
        contained(() => {
          if (!counts()) return
          proven()
          // First: nothing else the session does at a turn's end may hold back the request about a question.
          tellWatch((questions) => questions.turnEnded(live.meetingId, channel.name, meetingMs(run, atMs, "end")))
          const open = channel.open
          if (open !== run) return
          // A stream that ends a turn with its key terms was not refused for them.
          if (open.keyterms.length > 0) channel.keytermRefusals = 0
          // A turn has just ended, so no word is cut in two by changing streams here, and new key terms meet no word half said.
          if (pastLimit(run, STREAM_LIMIT_MARGIN_MS)) replaceStream(live, channel)
          else refreshKeyterms(live, channel, open)
        }),
      dropped: (samples) =>
        contained(() => {
          if (!counts()) return
          logger.warn(SCOPE, "audio_dropped", { meetingId: live.meetingId, channel: channel.name, samples, reopened: run.replayed })
          // What the stream before it had said in progress of the audio this one let go of will be said by no stream now.
          if (channel.open === run) keepCutOff(live, channel, meetingMs(run, samples / SAMPLES_PER_MS, "start"))
          // Of a stream opened in place of one that failed the clients know: they were told of the break when it happened.
          if (run.replayed) return
          live.counts.gaps += 1
          tell({ type: "notice", code: "audio_gap", channel: channel.name })
        }),
      closed: (error) =>
        contained(() => {
          const counted = counts()
          run.over = true
          // Whatever the session makes of it: a stream that has closed is over for its provider, and so is its count.
          run.tally?.close()
          if (channel.open !== run) return
          channel.open = null
          if (!counted) return
          // What was owed before it, and what it had said in progress beyond that, is kept until it is known how much of it
          // the next stream is sent: the rest would be lost with this one.
          channel.cutOff = owedWith(channel.cutOff, run.inProgress)
          if (error !== undefined && decide(state, "streamFailed") === "retry") {
            // What a provider refuses of a stream may be its key terms: nothing else a stream is sent is the user's own text.
            if (error.failure === "bad_request" && run.keyterms.length > 0) refusedWithKeyterms(live, channel)
            streamFailed(live, channel, error)
          } else {
            keepCutOff(live, channel, Infinity)
          }
        })
    }
  }

  /**
   * Opens a stream for a channel that has none. A provider that cannot open one answers null, and has failed as a stream
   * that closes with an error has: the session must not stay live and deaf.
   */
  function openStream(live: Session, channel: Channel): OpenStream | null {
    const provider = live.provider
    if (provider === null) throw new KurokoError("a session that takes transcript events has no provider to open a stream at")
    const { stretch } = channel
    const openedAt = clock.monotonic()
    const run: StreamRun = {
      stretch,
      legs: [],
      sent: 0,
      openedAt,
      limitMs: provider.maxStreamMs,
      replayed: false,
      inProgress: null,
      over: false,
      tally: null,
      keyterms: withoutKeyterms(channel) ? [] : (keytermsNow(live, provider.name) ?? []),
      keytermsAt: openedAt
    }
    const listener = listenerFor(live, channel, run)
    try {
      const stream = provider.open({ keyterms: run.keyterms, listener })
      // Begun only once the provider has opened the stream: one that could not be opened is billed for nothing, and has no row.
      run.tally = meter.open({
        meetingId: live.meetingId,
        channel: channel.name,
        provider: provider.name,
        keyterms: run.keyterms.length > 0,
        sentSamples: () => run.sent
      })
      // How many and never which: a key term is a name.
      if (run.keyterms.length > 0) {
        logger.info(SCOPE, "keyterms_given", { meetingId: live.meetingId, channel: channel.name, terms: run.keyterms.length })
      }
      return Object.assign(run, { stream })
    } catch (err) {
      // By its kind alone: what such an error says can quote the address or the key the stream was to be opened with.
      logger.warn(SCOPE, "stream_not_opened", { meetingId: live.meetingId, channel: channel.name, ...errorFields(err) })
      streamFailed(live, channel, new SttError(provider.name, "bad_request"))
      return null
    }
  }

  /** The key terms a stream at a provider is to have now, or null when they could not be read. */
  function keytermsNow(live: Session, provider: SttProviderName): string[] | null {
    try {
      return deps.keyterms(provider)
    } catch (err) {
      // The isolation boundary: a meeting is heard all the same, whether or not its key terms could be read.
      logger.error(SCOPE, "keyterms_failed", { meetingId: live.meetingId, ...errorFields(err) })
      return null
    }
  }

  /** Reads the key terms again for a stream that has had its own for long enough, and replaces them when they are others. */
  function refreshKeyterms(live: Session, channel: Channel, open: OpenStream): void {
    const now = clock.monotonic()
    if (live.provider === null || withoutKeyterms(channel) || now - open.keytermsAt < KEYTERM_REFRESH_MS) return
    open.keytermsAt = now
    const terms = keytermsNow(live, live.provider.name)
    if (terms === null || sameTerms(terms, open.keyterms)) return
    open.keyterms = terms
    open.stream.updateKeyterms(terms)
    // A provider can bill a stream for its key terms, and nothing says for how much of it: the whole stream counts as having them.
    if (terms.length > 0) open.tally?.keytermsSent()
    logger.info(SCOPE, "keyterms_given", { meetingId: live.meetingId, channel: channel.name, terms: terms.length })
  }

  /** Counts a stream its provider refused while it held key terms: from the second in a row the channel goes on without them. */
  function refusedWithKeyterms(live: Session, channel: Channel): void {
    channel.keytermRefusals += 1
    if (channel.keytermRefusals !== MAX_KEYTERM_REFUSALS) return
    logger.warn(SCOPE, "keyterms_dropped", { meetingId: live.meetingId, channel: channel.name })
  }

  function pastLimit(run: StreamRun, marginMs: number): boolean {
    return run.limitMs !== undefined && clock.monotonic() - run.openedAt >= run.limitMs - marginMs
  }

  function replaceStream(live: Session, channel: Channel): void {
    const old = channel.open
    if (old === null) return
    channel.open = null
    // Let go of first: when no stream can be opened in its place, the channel has failed, and that finds none left to close.
    retire(live, old)
    // The new stream hears other audio than the old one, which may still say its last words: each is compared with its own.
    channel.stretch = newStretch(endOfAudio(old))
    channel.open = openStream(live, channel)
    if (channel.open !== null) logger.info(SCOPE, "stream_replaced", { meetingId: live.meetingId, channel: channel.name })
  }

  /** Where a frame lies in the meeting, in samples. A sample clock that went back carries on from where the meeting was heard to. */
  function place(live: Session, channel: Channel, firstSample: number): number {
    live.base ??= { sample: firstSample, at: live.heardTo }
    const at = live.base.at + firstSample - live.base.sample
    if (channel.heardTo === null || at >= channel.heardTo) return at
    logger.warn(SCOPE, "sample_clock_went_back", { meetingId: live.meetingId, channel: channel.name })
    live.base = { sample: firstSample, at: live.heardTo }
    return live.heardTo
  }

  function hear(live: Session, frame: AudioFrame): void {
    const channel = live.channels[frame.channel === AUDIO_CHANNEL_MICROPHONE ? "microphone" : "system"]
    if (channel.next !== null && frame.firstSample !== channel.next) {
      live.counts.gaps += 1
      logger.warn(SCOPE, "audio_gap", { meetingId: live.meetingId, channel: channel.name, samples: frame.firstSample - channel.next })
      tell({ type: "notice", code: "audio_gap", channel: channel.name })
    }
    const heard: Heard = { at: place(live, channel, frame.firstSample), samples: frame.samples, arrivedAt: clock.monotonic() }
    // A new stretch: the audio kept from before a pause is not what a stream that reopens should hear.
    if (channel.next === null) channel.stretch = newStretch(heard.at)
    channel.next = frame.firstSample + frame.samples.length
    channel.heardTo = heard.at + frame.samples.length
    live.heardTo = Math.max(live.heardTo, channel.heardTo)
    remember(channel, heard)
    // While a failed stream waits to be reopened the audio is only kept: the stream that replaces it is sent all of it.
    if (channel.retry !== null) return
    if (channel.open === null) channel.open = openStream(live, channel)
    // No turn ended in time, so the stream is replaced before its provider ends it.
    else if (pastLimit(channel.open, 0)) replaceStream(live, channel)
    // With no stream opened the audio is only kept, as while a failed one waits to be reopened.
    if (channel.open !== null) sendTo(channel.open, heard)
  }

  /** Ends the session in memory: what happens to the meeting in the database is decided before this is called. */
  function end(live: Session, reason: "finish" | "discard" | "stop"): void {
    live.echoTimer?.()
    for (const channel of channelsOf(live)) {
      channel.retry?.()
      if (channel.open !== null) cut(channel.open)
    }
    for (const open of live.retired) cut(open)
    live.stopWaiting?.()
    watching((questions) => questions.stop())
    session = null
    logger.info(SCOPE, "ended", { meetingId: live.meetingId, reason, kept: live.keep && reason !== "discard", ...live.counts })
    enter("idle", live.meetingId, reason)
  }

  /** Resolves once every stream that was asked to finish has closed, the wait for them has run out, or the session has ended. */
  function flushed(live: Session): Promise<void> {
    return new Promise((resolve) => {
      const cancel = clock.setTimeout(() => live.stopWaiting?.(), FINISH_FLUSH_MS)
      live.stopWaiting = () => {
        cancel()
        live.stopWaiting = null
        resolve()
      }
      // A flush never rejects: its failure is logged where the stream is retired.
      void Promise.all(live.flushes).then(() => live.stopWaiting?.())
    })
  }

  async function wrapUp(live: Session): Promise<FinishResult> {
    enter("finishing", live.meetingId, "finish")
    watching((questions) => questions.stop())
    for (const channel of channelsOf(live)) quiet(live, channel)
    await flushed(live)
    if (session !== live || state !== "finishing") {
      throw new RpcError("cancelled", "the session was discarded or stopped while it was finishing")
    }
    try {
      judge(live, true)
      const lines = readMeeting(db, live.meetingId)?.lines ?? 0
      if (live.keep) setMeetingStatus(db, live.meetingId, { status: "finished", endedAt: isoNow() })
      else eraseAndTell(live.meetingId)
      end(live, "finish")
      return { meetingId: live.meetingId, lines }
    } catch (err) {
      // What could not be stored is still to be finished: the session waits, paused, for another try.
      enter("paused", live.meetingId, "failed")
      throw err
    }
  }

  return {
    start(request) {
      if (decide(state, "start") !== "begin") throw refusal("start")
      // Asked for before anything is stored, so a session that cannot hear says so instead of starting.
      const provider = request.source === "audio" ? deps.sttProvider() : null
      const continued = request.continues === undefined ? undefined : continuable(request.continues, request.keep)
      const meetingId = continued ?? newId(clock, random)
      const live = newSession(meetingId, request, provider, continued === undefined ? [] : meetingLines(db, continued))
      session = live
      enter("starting", meetingId, "start")
      // Whoever was told may have stopped the core by now.
      if (session !== live) throw new RpcError("cancelled", "the session was stopped while it was starting")
      try {
        if (continued === undefined)
          insertMeeting(db, { id: meetingId, title: request.title ?? null, startedAt: isoNow(), keep: request.keep })
        else setMeetingStatus(db, meetingId, { status: "live", endedAt: null })
      } catch (err) {
        session = null
        enter("idle", meetingId, "failed")
        throw err
      }
      logger.info(SCOPE, "started", { meetingId, source: request.source, keep: request.keep, continued: continued !== undefined })
      enter("live", meetingId, "start")
      return { meetingId }
    },

    pause() {
      const decision = decide(state, "pause")
      if (decision === "ignore") return
      if (decision !== "pause" || session === null) throw refusal("pause")
      pauseSession(session, "pause")
    },

    resume() {
      const decision = decide(state, "resume")
      if (decision === "ignore") return
      if (decision !== "resume" || session === null) throw refusal("resume")
      // Asked for again: a pause for a key the provider refused ends once another key is set.
      if (session.source === "audio") session.provider = deps.sttProvider()
      setMeetingStatus(db, session.meetingId, { status: "live", endedAt: null })
      logger.info(SCOPE, "resumed", { meetingId: session.meetingId })
      enter("live", session.meetingId, "resume")
    },

    async finish() {
      const decision = decide(state, "finish")
      if (decision === "join" && finishing !== null) return finishing
      if (decision !== "finish" || session === null) throw refusal("finish")
      const wrappingUp = wrapUp(session)
      finishing = wrappingUp
      try {
        return await wrappingUp
      } finally {
        if (finishing === wrappingUp) finishing = null
      }
    },

    discard() {
      const live = session
      if (decide(state, "discard") !== "discard" || live === null) throw refusal("discard")
      eraseAndTell(live.meetingId)
      end(live, "discard")
    },

    audio(connectionId, frame) {
      const live = session
      if (decide(state, "audio") !== "send" || live === null) dropped[state === "paused" ? "paused" : "stray"] += 1
      else if (live.source !== "audio" || live.connectionId !== connectionId) dropped.foreign += 1
      else if (frame.samples.length > 0) hear(live, frame)
    },

    transcriptEvent(connectionId, event) {
      const live = session
      if (decide(state, "transcriptEvent") !== "take" || live === null) throw refusal("transcriptEvent")
      if (live.source !== "transcript") throw new RpcError("conflict", "the session takes audio, so it cannot take transcript events")
      if (live.connectionId !== connectionId) {
        throw new RpcError("conflict", "only the connection that started the session may send it transcript events")
      }
      if (event.type === "turnEnd") {
        const atMs = Math.round(live.offsetMs + event.atMs)
        if (!Number.isSafeInteger(atMs)) {
          throw new RpcError("invalid_params", `a turn cannot end ${atMs} ms into its meeting: no number holds that many exactly`)
        }
        // This session has no stream to replace at a turn's end: only the watch for questions hears of it.
        tellWatch((questions) => questions.turnEnded(live.meetingId, event.channel, atMs))
        return
      }
      take(
        live,
        {
          channel: event.channel,
          text: event.text,
          final: event.type === "final",
          startMs: Math.round(live.offsetMs + event.startMs),
          endMs: Math.round(live.offsetMs + event.endMs),
          words: null,
          heardAt: null,
          seq: null
        },
        live.channels[event.channel].stretch
      )
    },

    keyChanged(provider) {
      const live = session
      if (decide(state, "keyChanged") !== "pause" || live === null || live.provider?.name !== provider) return
      for (const channel of channelsOf(live)) tell({ type: "notice", code: "stt_key_changed", channel: channel.name })
      pauseSession(live, "stt_key_changed")
    },

    stop() {
      const live = session
      if (decide(state, "stop") !== "interrupt" || live === null) {
        reportDropped()
        return
      }
      try {
        // What a failed stream had said in progress and the lines the echo filter still held were heard in full. Each is
        // stored before the meeting is left, and has its own try: no later one is left for a line that another held up.
        for (const channel of channelsOf(live)) keepCutOff(live, channel, Infinity)
        live.echo.release(clock.monotonic(), true, ({ line, echo }) => contained(() => keepLine(live, line, echo)))
        if (live.keep) setMeetingStatus(db, live.meetingId, { status: "interrupted", endedAt: null })
        else eraseAndTell(live.meetingId)
      } finally {
        // Whatever could not be stored, a core that stops leaves no stream open: a provider bills for it.
        end(live, "stop")
      }
    },

    recover() {
      const left = unfinishedMeetings(db)
      db.transaction(() => {
        for (const meeting of left) {
          if (meeting.keep) setMeetingStatus(db, meeting.id, { status: "interrupted", endedAt: null })
          // Nobody is told which answers went: a core serves no connection before it has settled what was left.
          else erase(meeting.id)
        }
      })
      const kept = left.filter((meeting) => meeting.keep).length
      if (left.length > 0) logger.info(SCOPE, "recovered", { interrupted: kept, erased: left.length - kept })
      // No stream outlives its process, so a row that process left open counts a stream that is over.
      const rows = closeSttUsageLeftOpen(db)
      if (rows > 0) logger.info(SCOPE, "stt_usage_closed", { rows })
      // Nor does a call to the classifier, or the work on its candidate.
      const candidates = settleCandidatesLeftPending(db)
      if (candidates > 0) logger.info(SCOPE, "candidates_settled", { rows: candidates })
    },

    saidTo: (meetingId) => (session?.meetingId === meetingId ? session.saidToMs : undefined)
  }
}

function newStretch(from: number): Stretch {
  return { from, finalToMs: -Infinity }
}

function newChannel(name: MeetingChannel): Channel {
  return {
    name,
    open: null,
    retry: null,
    next: null,
    heardTo: null,
    ring: [],
    ringSamples: 0,
    stretch: newStretch(0),
    failures: [],
    recovering: false,
    keytermRefusals: 0,
    cutOff: null
  }
}

/** A session in a meeting that holds the lines `earlier`: it goes on after them, later in time and under higher numbers. */
function newSession(meetingId: string, request: StartRequest, provider: SttProvider | null, earlier: MeetingLine[]): Session {
  const channels = { microphone: newChannel("microphone"), system: newChannel("system") }
  const offsetMs = earlier.reduce((end, line) => Math.max(end, line.endMs), 0)
  return {
    meetingId,
    connectionId: request.connectionId,
    source: request.source,
    keep: request.keep,
    provider,
    offsetMs,
    base: null,
    heardTo: offsetMs * SAMPLES_PER_MS,
    saidToMs: offsetMs,
    channels,
    echo: new EchoFilter<Line>((line) => behindBy(channels.system, line)),
    echoTimer: null,
    retired: new Set(),
    flushes: new Set(),
    stopWaiting: null,
    nextSeq: earlier.reduce((last, line) => Math.max(last, line.seq), 0) + 1,
    counts: { lines: 0, echoes: 0, repeats: 0, gaps: 0 }
  }
}

/**
 * How long after the audio of a line's end arrived a channel's stream can have heard that moment, in milliseconds. A stream
 * that was reopened takes the seconds it was sent again at BACKLOG_RATE, so for a while it runs behind what is said.
 */
function behindBy(channel: Channel, line: Line): number {
  // While a failed stream waits to be reopened, nobody can say when the channel will be heard again.
  if (channel.retry !== null) return Infinity
  const { open } = channel
  if (open === null || !open.replayed || open.legs.length === 0 || line.heardAt === null) return 0
  // Only the audio it was sent takes the stream time: a stretch of the meeting it was sent nothing of takes it none.
  const heardBy = open.openedAt + sentBefore(open, line.endMs) / BACKLOG_RATE
  return Math.max(0, heardBy - line.heardAt)
}

function withoutKeyterms(channel: Channel): boolean {
  return channel.keytermRefusals >= MAX_KEYTERM_REFUSALS
}

function sameTerms(terms: readonly string[], others: readonly string[]): boolean {
  return terms.length === others.length && terms.every((term, index) => term === others[index])
}

function channelsOf(live: Session): Channel[] {
  return [live.channels.microphone, live.channels.system]
}

function cut(open: OpenStream): void {
  open.over = true
  open.stream.abort()
  // Not left for the stream to say that it closed: a session that has ended has closed its rows when the call returns.
  open.tally?.close()
}

/** Where in the meeting the audio a stream was sent ends, in samples. */
function endOfAudio(run: StreamRun): number {
  const leg = run.legs.at(-1)
  return leg === undefined ? 0 : leg.at + run.sent - leg.sent
}

/** Sends a stream a frame, noting where in the meeting the frame lies whenever it does not follow on from the one before. */
function sendTo(open: OpenStream, heard: Heard): void {
  const leg = open.legs.at(-1)
  if (leg === undefined || leg.at + (open.sent - leg.sent) !== heard.at) open.legs.push({ sent: open.sent, at: heard.at })
  open.sent += heard.samples.length
  open.stream.send(heard.samples)
}

/** Keeps a frame among the channel's newest audio, and lets go of what is older than a stream that reopens is sent. */
function remember(channel: Channel, heard: Heard): void {
  channel.ring.push(heard)
  channel.ringSamples += heard.samples.length
  let oldest = channel.ring[0]
  while (oldest !== undefined && channel.ringSamples - oldest.samples.length >= REPLAY_SAMPLES) {
    channel.ringSamples -= oldest.samples.length
    channel.ring.shift()
    oldest = channel.ring[0]
  }
}

/**
 * A time on a stream's own clock as milliseconds into the meeting, by the samples the stream was sent. Where audio is missing
 * the stream's clock stands at two moments of the meeting at once: something starts at the later one and ends at the earlier.
 */
function meetingMs(run: StreamRun, streamMs: number, edge: "start" | "end"): number {
  const sent = streamMs * SAMPLES_PER_MS
  // An end lies in the leg that holds the sample before it: in the first one when it is the very start of the stream.
  const leg =
    edge === "start"
      ? run.legs.findLast((candidate) => candidate.sent <= sent)
      : (run.legs.findLast((candidate) => candidate.sent < sent) ?? run.legs[0])
  return leg === undefined ? 0 : Math.max(0, Math.round((leg.at + sent - leg.sent) / SAMPLES_PER_MS))
}

/** A span of a stream's own clock as milliseconds into the meeting; one of no length at a gap ends where it starts. */
function meetingSpan(run: StreamRun, span: { startMs: number; endMs: number }): { startMs: number; endMs: number } {
  const startMs = meetingMs(run, span.startMs, "start")
  return { startMs, endMs: Math.max(startMs, meetingMs(run, span.endMs, "end")) }
}

/**
 * How much of the audio a stream was sent lies before a moment of the meeting, in milliseconds: `meetingMs` the other way
 * round. Where audio is missing, or was not sent yet, that is all the stream was sent of the meeting up to there.
 */
function sentBefore(run: StreamRun, ms: number): number {
  const at = ms * SAMPLES_PER_MS
  const index = run.legs.findLastIndex((leg) => leg.at <= at)
  const leg = run.legs[index]
  if (leg === undefined) return 0
  return Math.min(leg.sent + at - leg.at, run.legs[index + 1]?.sent ?? run.sent) / SAMPLES_PER_MS
}

/** When the audio that ends at a moment of the meeting arrived; null once the channel no longer holds it, or never did. */
function arrivalOf(channel: Channel, ms: number): number | null {
  const end = ms * SAMPLES_PER_MS
  const oldest = channel.ring[0]
  if (oldest === undefined || end <= oldest.at) return null
  return channel.ring.findLast((heard) => heard.at < end)?.arrivedAt ?? null
}

/**
 * A line without the words its stretch has heard before, up to `heardToMs`, or null when none of it is new. A second hearing
 * times the same words a little differently, so each word is judged by itself; a line with no word times is taken or dropped whole.
 */
function unheard(line: Line, heardToMs: number): Line | null {
  if (line.words === null) return line.endMs <= heardToMs ? null : line
  // A word was heard before when at least half of it lies before that moment.
  const from = line.words.findIndex((word) => (word.startMs + word.endMs) / 2 > heardToMs)
  const first = line.words[from]
  if (first === undefined) return null
  if (from === 0) return line
  const words = line.words.slice(from)
  return { ...line, text: words.map((word) => word.text).join(" "), startMs: first.startMs, words }
}

/**
 * What a channel owes once a stream of it has ended unasked: the words it owed before, as they were first heard, and then
 * those the stream had said in progress beyond them. Null when there are neither.
 */
function owedWith(owed: Line | null, inProgress: Line | null): Line | null {
  if (owed === null || inProgress === null) return owed ?? inProgress
  const beyond = unheard(inProgress, owed.endMs)
  if (beyond === null) return owed
  const words = owed.words === null || beyond.words === null ? null : [...owed.words, ...beyond.words]
  return { ...owed, text: `${owed.text} ${beyond.text}`, endMs: beyond.endMs, words }
}

/**
 * A line cut in two at a moment: the words that began before it, and those that began at it or later, which a stream that
 * hears the meeting from that moment on says itself. Either is null when it holds no word; a line without word times stays whole.
 */
function cutAt(line: Line, ms: number): [before: Line | null, since: Line | null] {
  if (line.words === null) return line.startMs < ms ? [line, null] : [null, line]
  const since = line.words.filter((word) => word.startMs >= ms)
  const before = line.words.slice(0, line.words.length - since.length)
  const [last, first] = [before.at(-1), since[0]]
  if (last === undefined) return [null, line]
  if (first === undefined) return [line, null]
  const text = (words: typeof before): string => words.map((word) => word.text).join(" ")
  return [
    { ...line, text: text(before), endMs: last.endMs, words: before },
    { ...line, text: text(since), startMs: first.startMs, words: since }
  ]
}

/** What a stream said, with its times turned into the meeting's. */
function lineOf(channel: Channel, run: StreamRun, segment: SttSegment, final: boolean): Line {
  const words = segment.words.map((word) => ({ text: word.text, ...meetingSpan(run, word) }))
  const { startMs, endMs } = meetingSpan(run, segment)
  return {
    channel: channel.name,
    text: segment.text,
    final,
    startMs,
    endMs,
    words: words.length === 0 ? null : words,
    heardAt: final ? arrivalOf(channel, words.at(-1)?.endMs ?? endMs) : null,
    seq: null
  }
}
