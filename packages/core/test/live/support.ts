import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, AUDIO_SAMPLE_RATE_HZ, RpcError } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import type { KeytermSource } from "../../src/live/keyterms"
import type { QuestionWatch } from "../../src/live/questions/watch"
import {
  createLiveSession,
  type LiveEvent,
  type LiveSession,
  type LiveState,
  type StartRequest,
  type TranscriptInput
} from "../../src/live/session"
import type { SttProvider, SttSegment, SttWord } from "../../src/live/stt/types"
import { seededRandom, type Random } from "../../src/platform/random"
import { meetingLines, openStore, readMeeting, type Db, type MeetingChannel, type MeetingLine } from "../../src/store/index"
import { MemoryLogger, ScriptedStt, type LogRecord, type ScriptedSttOptions, type ScriptedSttStream } from "../../src/testing/index"
import { CountingClock, ownTempHome } from "../platform/support"
import { closing } from "../store/support"

/** 2026-10-10T09:00:00.000Z: where every test's clock starts. */
export const START = Date.UTC(2026, 9, 10, 9)
export const SECOND = 1_000
export const MINUTE = 60 * SECOND
export const CONNECTION = "connection-1"
export const OTHER_CONNECTION = "connection-2"
export const TITLE = "Quarterly okapi census"

const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
const FRAME_MS = 20
const FRAME_SAMPLES = FRAME_MS * SAMPLES_PER_MS
// Words no log line may hold, beside every whole text a test has a stream or a client say.
const TELLING_WORDS = ["okapi", "heron", "rollout", "monday", "friday", "deadline", "kafka", "billing", "budget", "census"]

/** A session on a migrated database in a temporary folder of the test's own, with everything it tells and hands on kept. */
export interface Bench {
  db: Db
  /** Counts the timers the session has set and neither let run nor cancelled. */
  clock: CountingClock
  /** One source for every session on the bench, so that no two of them name a meeting alike. */
  random: Random
  logger: MemoryLogger
  provider: ScriptedStt
  /** Every text a stream or a client of the bench said. */
  spoken: Set<string>
  session: LiveSession
  /** Everything the session emitted, in order. */
  events: LiveEvent[]
  /** The lines handed to the rest of the core. */
  handed: MeetingLine[]
  /** The meetings the rest of the core was told were erased. */
  erased: string[]
  /** The answers the rest of the core says went with a meeting that is erased, or lost their lines to it. */
  changedAnswers: string[]
  /** The subjects whose facts the rest of the core says changed with a meeting that is erased. */
  changedSubjects: string[]
  /** How often the session asked for the provider. */
  providerAsked: number
  /** Thrown by `sttProvider` while it is set. */
  notConfigured: RpcError | null
  /** What the session is told a stream is to listen for: nothing until a test sets it. */
  keyterms: KeytermSource
  /** Called with every event once it is kept; a test sets it to act, or to throw, at the moment the session tells. */
  onEmit: (event: LiveEvent) => void
  onLineStored: (line: MeetingLine) => void
  onMeetingErased: (meetingId: string) => void
  /** What the session tells of its meeting: the bench's own watch, which notes it in `watched`, until a test sets another. */
  questions: QuestionWatch
  /** What the bench's own watch was told, in order, as "stored:<seq>:<channel>:<echo>", "turnEnded:<channel>:<ms>" and "stop". */
  watched: string[]
}

/** A bench's provider as a session is handed it: every text its streams say is written down on the way to the session. */
function noting({ provider, spoken }: Pick<Bench, "provider" | "spoken">): SttProvider {
  const noted = (segment: SttSegment): SttSegment => {
    spoken.add(segment.text)
    return segment
  }
  return {
    name: provider.name,
    maxStreamMs: provider.maxStreamMs,
    open: ({ keyterms, listener }) => {
      const partial = (segment: SttSegment): void => listener.partial(noted(segment))
      const final = (segment: SttSegment): void => listener.final(noted(segment))
      return provider.open({ keyterms, listener: { ...listener, partial, final } })
    }
  }
}

/** Builds another session over a bench's database and seams, as the process that starts after this one would. */
export function sessionOn(bench: Omit<Bench, "session">): LiveSession {
  return createLiveSession({
    db: bench.db,
    clock: bench.clock,
    random: bench.random,
    logger: bench.logger,
    sttProvider() {
      bench.providerAsked += 1
      if (bench.notConfigured !== null) throw bench.notConfigured
      return noting(bench)
    },
    keyterms: (provider) => bench.keyterms(provider),
    emit(event) {
      bench.events.push(event)
      bench.onEmit(event)
    },
    onLineStored(line) {
      bench.onLineStored(line)
      bench.handed.push(line)
    },
    onMeetingErased(meetingId) {
      bench.onMeetingErased(meetingId)
      bench.erased.push(meetingId)
      return { answerIds: bench.changedAnswers, subjectIds: bench.changedSubjects }
    },
    questions: {
      stored: (line) => bench.questions.stored(line),
      turnEnded: (meetingId, channel, atMs) => bench.questions.turnEnded(meetingId, channel, atMs),
      stop: () => bench.questions.stop()
    }
  })
}

/** A watch for questions that only notes what it is told: a line by number, channel and echo flag, a turn's end by channel and time. */
function notingWatch(watched: string[]): QuestionWatch {
  return {
    stored: ({ seq, channel, echo }) => void watched.push(`stored:${seq}:${channel}:${echo}`),
    turnEnded: (_meetingId, channel, atMs) => void watched.push(`turnEnded:${channel}:${atMs}`),
    stop: () => void watched.push("stop")
  }
}

/**
 * Opens a bench, whose provider is the test's to script. When the test finishes, its log is checked for every text a
 * stream or a client said, for the title and for the telling words of the tests' sentences: none may be in it.
 */
export function openBench(stt: ScriptedSttOptions = {}): Bench {
  const clock = new CountingClock(START)
  const logger = new MemoryLogger()
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  const watched: string[] = []
  const seams: Omit<Bench, "session"> = {
    db,
    clock,
    random: seededRandom(1),
    logger,
    provider: new ScriptedStt(stt),
    spoken: new Set(),
    events: [],
    handed: [],
    erased: [],
    changedAnswers: [],
    changedSubjects: [],
    providerAsked: 0,
    notConfigured: null,
    keyterms: () => [],
    onEmit: () => {},
    onLineStored: () => {},
    onMeetingErased: () => {},
    questions: notingWatch(watched),
    watched
  }
  const bench: Bench = Object.assign(seams, { session: sessionOn(seams) })
  onTestFinished(() => logger.assertNoContent([...bench.spoken, TITLE, ...TELLING_WORDS]))
  return bench
}

/** What a test's session starts with unless it says otherwise: audio from the first connection, for a meeting that is kept. */
export function request(rest: Partial<StartRequest> = {}): StartRequest {
  return { connectionId: CONNECTION, title: TITLE, keep: true, source: "audio", ...rest }
}

/** A bench whose session has started, with the id of its meeting. */
export function started(rest: Partial<StartRequest> = {}, stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
  const bench = openBench(stt)
  const { meetingId } = bench.session.start(request(rest))
  return Object.assign(bench, { meetingId })
}

export interface HearOptions {
  /** The connection the frames come from; the one that starts the tests' sessions when omitted. */
  connectionId?: string
  /** What the sample clock read at the moment the tests call 0 ms; 0 when omitted. */
  firstSample?: number
  /** Moves the clock on by a frame's length after each frame, as audio that arrives while it is spoken does. */
  realTime?: boolean
}

/**
 * Sends a channel's audio from `fromMs` up to `toMs` on the sample clock, in frames of 20 ms. The samples of a frame
 * hold the frame's number, so a test can tell which frames a stream was sent.
 */
export function hear(bench: Bench, channel: MeetingChannel, fromMs: number, toMs: number, options: HearOptions = {}): void {
  const { connectionId = CONNECTION, firstSample = 0, realTime = false } = options
  for (let ms = fromMs; ms < toMs; ms += FRAME_MS) {
    const samples = new Int16Array(FRAME_SAMPLES).fill((ms / FRAME_MS) % 30_000)
    const number = channel === "microphone" ? AUDIO_CHANNEL_MICROPHONE : AUDIO_CHANNEL_SYSTEM
    bench.session.audio(connectionId, { channel: number, firstSample: firstSample + ms * SAMPLES_PER_MS, samples })
    if (realTime) bench.clock.advance(FRAME_MS)
  }
}

/** Sends a transcript event from the connection that starts the tests' sessions, unless the test names another. */
export function say(bench: Bench, event: TranscriptInput, connectionId = CONNECTION): void {
  if (event.type !== "turnEnd") bench.spoken.add(event.text)
  bench.session.transcriptEvent(connectionId, event)
}

/** A line's words with a time for each, as the providers give them: the line's own time shared out evenly among them. */
export function timed(text: string, startMs: number, endMs: number): SttWord[] {
  const words = text.split(" ")
  const edge = (index: number): number => Math.round(startMs + (index * (endMs - startMs)) / words.length)
  return words.map((word, index) => ({ text: word, startMs: edge(index), endMs: edge(index + 1) }))
}

/** The moments of the sample clock, in milliseconds, at which the frames a stream was sent begin. */
export function framesSent(stream: ScriptedSttStream): number[] {
  const { samples } = stream
  return Array.from({ length: samples.length / FRAME_SAMPLES }, (_, frame) => (samples[frame * FRAME_SAMPLES] ?? 0) * FRAME_MS)
}

/** How much audio a stream was sent, in milliseconds. */
export function sentMs(stream: ScriptedSttStream): number {
  return stream.samples.length / SAMPLES_PER_MS
}

/** The state the session's latest state event names; idle before the first. */
export function stateOf(bench: Bench): LiveState {
  return bench.events.findLast((event) => event.type === "state")?.state ?? "idle"
}

/** The state events so far, as "state:reason". */
export function states(bench: Bench): string[] {
  return bench.events.flatMap((event) => (event.type === "state" ? [`${event.state}:${event.reason}`] : []))
}

/** The notices so far, as "code:channel". */
export function notices(bench: Bench): string[] {
  return bench.events.flatMap((event) => (event.type === "notice" ? [`${event.code}:${event.channel}`] : []))
}

export function transcriptEvents(bench: Bench): Extract<LiveEvent, { type: "transcript" }>[] {
  return bench.events.filter((event) => event.type === "transcript")
}

/** A meeting's stored lines, each as its number, channel, times, text and whether it is an echo. */
export function stored(bench: Bench, meetingId: string): Pick<MeetingLine, "seq" | "channel" | "startMs" | "endMs" | "text" | "echo">[] {
  return meetingLines(bench.db, meetingId).map(({ seq, channel, startMs, endMs, text, echo }) => ({
    seq,
    channel,
    startMs,
    endMs,
    text,
    echo
  }))
}

/** A meeting's status in the database, or "gone" when it holds no such meeting. */
export function statusOf(bench: Bench, meetingId: string): string {
  return readMeeting(bench.db, meetingId)?.status ?? "gone"
}

/** The log records of the session's own scope with this event name. */
export function logged(bench: Bench, event: string): LogRecord[] {
  return bench.logger.records.filter((record) => record.scope === "live" && record.event === event)
}

/** The error a call throws, or undefined when it returns. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

/** Whether an error is the RpcError with this code. */
export function isRpcError(err: unknown, code: RpcError["code"]): boolean {
  return err instanceof RpcError && err.code === code
}
