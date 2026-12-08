import { onTestFinished } from "vitest"
import type { NameLookup } from "../../../src/live/questions/names"
import { CandidateEndedError, createQuestionWatch, type Candidate, type QuestionWatch } from "../../../src/live/questions/watch"
import type { LlmRequest } from "../../../src/models/types"
import { seededRandom } from "../../../src/platform/random"
import type { NameMatch } from "../../../src/store/aliases"
import { meetingCandidates, type CandidateRecord } from "../../../src/store/candidates"
import { appendMeetingLine, insertMeeting, type MeetingChannel, type MeetingLine } from "../../../src/store/meetings"
import { MemoryLogger } from "../../../src/testing/index"
import { openModelBench, START, type ModelBench } from "../../models/support"
import { CountingClock } from "../../platform/support"

/** The meeting every bench's lines are said in until a test opens another: its id holds no word a test's line says. */
export const MEETING = "meeting-1"

/** A watch over a meeting of a migrated store, with everything it asks of its seams and tells its listener written down. */
export interface WatchBench {
  watch: QuestionWatch
  /** The runner the watch asks, over a scripted model with an OpenAI key, with its store, its meter and its own log. */
  models: ModelBench
  /** Counts the timers that are set and have neither run nor been cancelled. */
  clock: CountingClock
  /** The watch's own log. */
  logger: MemoryLogger
  /** The meeting the bench's lines are said in and its turns end in. */
  meetingId: string
  /** The number the bench's next line is stored under. */
  nextSeq: number
  /** Whether the user has chips on: on until a test turns it off. */
  on: boolean
  /** How often the watch asked whether the switch is on. */
  switchAsked: number
  /** The things the bench's lookup knows, by their folded names. */
  known: Map<string, NameMatch[]>
  /** Every name the bench's lookup was asked, in order. */
  looked: string[]
  /** What the watch looks names up with: the bench's own over `known` until a test sets another. */
  lookUp: NameLookup
  /** Every candidate the listener was handed, in order. */
  candidates: Candidate[]
  /** Called first at each call of the listener, with the candidate it is told of; a test sets it to look at what stands then. */
  onTold: (candidate: Candidate) => void
  /** What the listener was told, and when a candidate's work ended and why, as "nominated 1 at 0", "asked 1 owner at 300", "ended 1 deadline at 8000". */
  told: string[]
  /** Thrown by the listener at every call while it is set. */
  listenerFails: Error | null
  /** Every text a line of the bench said. */
  said: string[]
}

/**
 * Opens a bench whose switch is on, on a clock at 0 ms into its meeting. When the test finishes, both logs are checked for
 * every text a line said: none may be in them.
 */
export function openWatchBench(): WatchBench {
  const clock = new CountingClock(START)
  const models = openModelBench({ clock })
  insertMeeting(models.db, { id: MEETING, title: null, startedAt: new Date(START).toISOString(), keep: true })
  const seams: Omit<WatchBench, "watch"> = {
    models,
    clock,
    logger: new MemoryLogger(),
    meetingId: MEETING,
    nextSeq: 1,
    on: true,
    switchAsked: 0,
    known: new Map(),
    looked: [],
    lookUp: (name) => {
      seams.looked.push(name)
      return seams.known.get(name) ?? []
    },
    candidates: [],
    onTold: () => {},
    told: [],
    listenerFails: null,
    said: []
  }
  const note = (what: string): void => {
    seams.told.push(`${what} at ${clock.monotonic()}`)
  }
  const placeOf = (candidate: Candidate): number => seams.candidates.findIndex(({ id }) => id === candidate.id) + 1
  const watch = createQuestionWatch({
    db: models.db,
    clock,
    random: seededRandom(5),
    logger: seams.logger,
    runner: models.runner,
    lookUp: (name) => seams.lookUp(name),
    enabled: () => {
      seams.switchAsked += 1
      return seams.on
    },
    listener: {
      nominated(candidate) {
        seams.onTold(candidate)
        seams.candidates.push(candidate)
        const place = placeOf(candidate)
        note(`nominated ${place}`)
        candidate.signal.addEventListener("abort", () => note(`ended ${place} ${whyOf(candidate.signal.reason)}`), { once: true })
        if (seams.listenerFails !== null) throw seams.listenerFails
      },
      asked(candidate, kind) {
        seams.onTold(candidate)
        note(`asked ${placeOf(candidate)} ${kind}`)
        if (seams.listenerFails !== null) throw seams.listenerFails
      }
    }
  })
  const bench: WatchBench = Object.assign(seams, { watch })
  onTestFinished(() => {
    for (const logger of [bench.logger, models.logger]) logger.assertNoContent(bench.said)
  })
  return bench
}

function whyOf(reason: unknown): string {
  return reason instanceof CandidateEndedError ? reason.why : "a reason that is no candidate's end"
}

export interface LineOptions {
  /** Where the line begins and ends in the meeting; where the clock is when omitted. */
  startMs?: number
  endMs?: number
  echo?: boolean
  /** The number the line was given before it was stored, as a microphone line held by the echo filter is; the next when omitted. */
  seq?: number
}

/** Stores a finished line of the bench's meeting and tells the watch of it, as the session does. */
export function say(bench: WatchBench, channel: MeetingChannel, text: string, options: LineOptions = {}): MeetingLine {
  const now = bench.clock.monotonic()
  const { startMs = now, endMs = now, echo = false, seq = bench.nextSeq } = options
  const line: MeetingLine = {
    meetingId: bench.meetingId,
    seq,
    channel,
    startMs,
    endMs,
    text,
    words: null,
    echo,
    createdAt: new Date(bench.clock.now()).toISOString()
  }
  appendMeetingLine(bench.models.db, line)
  bench.nextSeq = Math.max(bench.nextSeq, seq + 1)
  bench.said.push(text)
  bench.watch.stored(line)
  return line
}

/** Tells the watch that a channel's turn ended in the bench's meeting: where the clock is, unless the test says where. */
export function endTurn(bench: WatchBench, channel: MeetingChannel = "system", atMs = bench.clock.monotonic()): void {
  bench.watch.turnEnded(bench.meetingId, channel, atMs)
}

/** A turn of the other side: each text a line of the system channel, and then the turn's end. */
export function turnOf(bench: WatchBench, ...texts: string[]): void {
  for (const text of texts) say(bench, "system", text)
  endTurn(bench)
}

/** Stores another meeting, and has the bench's lines said in it from now on, numbered from 1. */
export function openMeeting(bench: WatchBench, meetingId: string): void {
  insertMeeting(bench.models.db, { id: meetingId, title: null, startedAt: new Date(bench.clock.now()).toISOString(), keep: true })
  bench.meetingId = meetingId
  bench.nextSeq = 1
}

/**
 * Lets what is due now go on, then moves the clock on and lets whatever was waiting on it go on. The clock runs every timer
 * of one move before any code that waits on them, so a test moves it to each moment a reply is scripted for.
 */
export async function wait(bench: WatchBench, ms: number): Promise<void> {
  await bench.clock.turn()
  bench.clock.advance(ms)
  await bench.clock.turn()
}

/** A reply as the classifier is asked to write it. */
export function verdict(verdict: string, kind: string): string {
  return JSON.stringify({ verdict, kind })
}

/** The records of the bench's meeting, in the order they were stored. */
export function records(bench: WatchBench): CandidateRecord[] {
  return meetingCandidates(bench.models.db, bench.meetingId)
}

/** The one message each request to the classifier held, in order. */
export function messages(bench: WatchBench): string[] {
  return bench.models.openai.requests.map(messageOf)
}

/** The line each request put to the classifier, in order. */
export function heard(bench: WatchBench): string[] {
  return messages(bench).map((message) => /<heard>(.*)<\/heard>/s.exec(message)?.[1] ?? "no line is heard in this message")
}

function messageOf(request: LlmRequest): string {
  return request.messages.map(({ text }) => text).join("\n")
}

/**
 * Throws when a word of four letters or more that a line said is a value of a record, or anywhere in either log. The test
 * chooses words that no code, id, time or field name holds.
 */
export function assertNoContent(bench: WatchBench): void {
  const words = [...new Set(bench.said.flatMap((text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((word) => word.length >= 4)
  const values = JSON.stringify(
    bench.models.db.all<Record<string, unknown>>("SELECT * FROM question_candidate").map((row) => Object.values(row))
  ).toLowerCase()
  const held = words.filter((word) => values.includes(word))
  if (held.length > 0) throw new Error(`the records hold ${held.length} words that were said`)
  for (const logger of [bench.logger, bench.models.logger]) logger.assertNoContent(words)
}
