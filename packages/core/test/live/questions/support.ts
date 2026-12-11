import fs from "node:fs"
import path from "node:path"
import { METHODS, type MethodParams } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { z } from "zod"
import type { ClaimState } from "../../../src/answer/claimCheck"
import type { AnswerEvent, AnswerLine, AnswerSink, CitedExcerpt } from "../../../src/answer/engine"
import type { LineReason, LineState } from "../../../src/answer/fastPath"
import type { PreparedAnswers } from "../../../src/answer/prepared"
import type { NameLookup } from "../../../src/live/questions/names"
import { readLine } from "../../../src/live/questions/rules"
import {
  CandidateEndedError,
  createQuestionWatch,
  type Candidate,
  type CandidateEnd,
  type CandidateListener,
  type QuestionWatch
} from "../../../src/live/questions/watch"
import type { TranscriptInput } from "../../../src/live/session"
import type { Budget, BudgetStanding } from "../../../src/models/budget"
import type { LlmRequest, ModelRole } from "../../../src/models/types"
import type { Clock } from "../../../src/platform/clock"
import { seededRandom } from "../../../src/platform/random"
import { foldName, type NameMatch } from "../../../src/store/aliases"
import { eraseUnshownAnswers, insertAnswer, showAnswer, type AnswerOutcome } from "../../../src/store/answers"
import { ASK_KINDS, meetingCandidates, type CandidateRecord } from "../../../src/store/candidates"
import type { Db } from "../../../src/store/database"
import { appendMeetingLine, insertMeeting, meetingLines, type MeetingChannel, type MeetingLine } from "../../../src/store/meetings"
import { MemoryLogger, type FakeClock, type ReplyStep } from "../../../src/testing/index"
import { openModelBench, START, type ModelBench } from "../../models/support"
import { CountingClock } from "../../platform/support"
import { modelsOver } from "../../server/support"
import { openBench, request, say as sayOnBench, type Bench } from "../support"

/** The meeting every bench's lines are said in until a test opens another: its id holds no word a test's line says. */
export const MEETING = "meeting-1"

/** A cap that holds no work of any role: five dollars, none of it spent. */
export const OPEN_STANDING: Pick<Budget, "standing"> = {
  standing: () => ({ capUsd: 5, unpromptedUsd: 0, unpricedCalls: 0, paused: null, nextLookAt: null })
}

/** A watch over a meeting of a migrated store, with everything it asks of its seams and tells its listener written down. */
export interface WatchBench {
  noticing: QuestionWatch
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
  /** Why the cap holds the work of every role, as the watch is told when it asks: null, holding nothing, until a test sets it. */
  paused: BudgetStanding["paused"]
  /** Every role the watch asked the cap about, in order. */
  standingAsked: ModelRole[]
  /** Thrown by every read of the cap while it is set. */
  standingFails: Error | null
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
  const seams: Omit<WatchBench, "noticing"> = {
    models,
    clock,
    logger: new MemoryLogger(),
    meetingId: MEETING,
    nextSeq: 1,
    on: true,
    switchAsked: 0,
    known: new Map(),
    looked: [],
    paused: null,
    standingAsked: [],
    standingFails: null,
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
    },
    budget: {
      standing(role) {
        seams.standingAsked.push(role)
        if (seams.standingFails !== null) throw seams.standingFails
        return { ...OPEN_STANDING.standing(role), paused: seams.paused }
      }
    }
  })
  const bench: WatchBench = Object.assign(seams, { noticing: watch })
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
  bench.noticing.stored(line)
  return line
}

/** Tells the watch that a channel's turn ended in the bench's meeting: where the clock is, unless the test says where. */
export function endTurn(bench: WatchBench, channel: MeetingChannel = "system", atMs = bench.clock.monotonic()): void {
  bench.noticing.turnEnded(bench.meetingId, channel, atMs)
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

/** A candidate as the watch hands one on, with what ends its work. */
export interface HeldCandidate {
  candidate: Candidate
  /** Aborts the candidate's signal as the watch ends its work, with a CandidateEndedError that says why. */
  end(why: CandidateEnd): void
}

/** A candidate of one line, naming nothing unless `fields` say otherwise; its features are its text's. */
export function heldCandidate(
  fields: Pick<Candidate, "id" | "meetingId" | "text" | "heardAt"> & Partial<Omit<Candidate, "signal">>
): HeldCandidate {
  const controller = new AbortController()
  const candidate: Candidate = {
    firstSeq: 1,
    lastSeq: 1,
    turnEndMs: 0,
    features: readLine(fields.text),
    names: [],
    joined: false,
    ...fields,
    signal: controller.signal
  }
  return { candidate, end: (why) => controller.abort(new CandidateEndedError(why)) }
}

/** An answer the stand-in prepared, and how far it has gone. */
interface StandInAnswer {
  meetingId: string
  observe: AnswerSink
  ended: boolean
  shown: boolean
  /** Emptied by the test, as an erasure of its source or its account empties an answer while it waits to be shown. */
  emptied: boolean
  erased: boolean
}

/** Prepared answers that work nothing out: the test tells each answer's events, and every call is noted with when it came. */
export interface StandInAnswers extends PreparedAnswers {
  /** Each call in order, as "prepare answer-1 at 300", "reveal answer-1 at 900", "cancel answer-1 at 8000" or "eraseUnshown meeting-1 at 9500". */
  calls: string[]
  /** The question and the meeting each answer was prepared for, by its id. */
  prepared: Map<string, { question: string; meetingId: string }>
  /** Thrown by `prepare` while it is set, which then prepares nothing. */
  prepareFails: Error | null
  /** Handed each call as it is noted, before the call does anything: a test sets it to look at what stands then. */
  onCall: (call: string) => void
  /** Tells the observer of an answer an event of it, as the engine would, until the answer is shown or erased. */
  tell(event: AnswerEvent): void
  /** Empties an answer that waits to be shown, as an erasure of its source does: it can no longer be shown. */
  empty(answerId: string): void
}

/**
 * Prepares each answer as a hidden row of the store, numbered in order from answer-1. As the core's do, `cancel` tells the
 * observer of an answer that has not ended its cancelled end before it returns, and `eraseUnshown` stops those first.
 */
export function standInAnswers(db: Db, clock: Clock): StandInAnswers {
  const answers = new Map<string, StandInAnswer>()

  function note(call: string): void {
    const noted = `${call} at ${clock.monotonic()}`
    stand.calls.push(noted)
    stand.onCall(noted)
  }

  function answerOf(answerId: string): StandInAnswer {
    const answer = answers.get(answerId)
    if (answer === undefined) throw new Error(`the stand-in prepared no answer ${answerId}`)
    return answer
  }

  function cancelled(answerId: string, answer: StandInAnswer): void {
    answer.ended = true
    if (!answer.shown) answer.observe(endOf(answerId, "cancelled"))
  }

  const stand: StandInAnswers = {
    calls: [],
    prepared: new Map(),
    prepareFails: null,
    onCall: () => {},
    prepare(question, meetingId, observe) {
      if (stand.prepareFails !== null) throw stand.prepareFails
      const answerId = `answer-${answers.size + 1}`
      note(`prepare ${answerId}`)
      const askedAt = new Date(clock.now()).toISOString()
      insertAnswer(db, { id: answerId, meetingId, askedAt, trigger: "suggested", question, promptVersion: "made-up-prompt-1" })
      answers.set(answerId, { meetingId, observe, ended: false, shown: false, emptied: false, erased: false })
      stand.prepared.set(answerId, { question, meetingId })
      return answerId
    },
    reveal(answerId) {
      note(`reveal ${answerId}`)
      const answer = answers.get(answerId)
      if (answer === undefined || answer.shown || answer.emptied || answer.erased) return false
      answer.shown = true
      showAnswer(db, answerId, new Date(clock.now()).toISOString())
      return true
    },
    cancel(answerId) {
      note(`cancel ${answerId}`)
      const answer = answers.get(answerId)
      if (answer === undefined || answer.ended || answer.erased) return false
      cancelled(answerId, answer)
      return true
    },
    eraseUnshown(meetingId) {
      note(`eraseUnshown ${meetingId}`)
      for (const [answerId, answer] of answers) {
        if (answer.meetingId === meetingId && !answer.shown && !answer.ended) cancelled(answerId, answer)
      }
      const erased = eraseUnshownAnswers(db, meetingId)
      for (const answerId of erased) answerOf(answerId).erased = true
      return erased.length
    },
    tell(event) {
      const answer = answerOf(event.answerId)
      if (answer.shown || answer.erased) return
      if (event.type === "end") answer.ended = true
      answer.observe(event)
    },
    empty(answerId) {
      answerOf(answerId).emptied = true
    }
  }
  return stand
}

const NO_TIMES = { retrievalMs: null, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 0 }
const REASON_OF: Readonly<Record<ClaimState, LineReason>> = {
  confirmed: "supported",
  not_confirmed: "not_stated",
  withdrawn: "contradicted"
}

/** What an answer cites so far: an excerpt of each object of the fixture source named, numbered from 1; null for one with no object. */
export function citationsOf(answerId: string, ...objectIds: (string | null)[]): AnswerEvent {
  const citations = objectIds.map((objectId, index): CitedExcerpt => {
    const n = index + 1
    return {
      n,
      chunkId: `chunk-${n}`,
      source: "fixture",
      objectId,
      eventSeq: n,
      title: `Excerpt ${n}`,
      url: null,
      ts: "2026-12-01T09:00:00.000Z",
      visibility: "public"
    }
  })
  return { type: "citations", answerId, citations }
}

/** Line n of an answer as the engine hands it on, citing the excerpts numbered `cites`: a headline first, then bullets. */
export function lineOf(answerId: string, n: number, state: LineState, cites = [1], reason?: LineReason): AnswerEvent {
  const line: AnswerLine = {
    n,
    kind: n === 1 ? "headline" : "bullet",
    text: `What line ${n} of the answer says`,
    cites,
    screenOnly: false,
    general: false,
    meeting: false,
    state,
    reason: reason ?? (state === "checking" ? null : REASON_OF[state]),
    confirmed: state === "confirmed"
  }
  return { type: "line", answerId, line }
}

/** What the check of line n of an answer came to. */
export function checkOf(answerId: string, n: number, state: ClaimState, reason = REASON_OF[state]): AnswerEvent {
  return { type: "check", answerId, n, state, reason }
}

/** The end of an answer. */
export function endOf(answerId: string, outcome: AnswerOutcome): AnswerEvent {
  return { type: "end", answerId, outcome, reason: null, timings: NO_TIMES, legs: null }
}

const SESSIONS = path.resolve(import.meta.dirname, "../../../../../fixtures/sessions")
const RECORDING = path.join(SESSIONS, "migration-standup.jsonl")
const LABELS = path.join(SESSIONS, "migration-standup.labels.json")

const MOMENT_SCHEMA = z.looseObject({ atMs: z.int().nonnegative() })
const LABELS_SCHEMA = z.array(
  z.strictObject({
    turnEndMs: z.int().nonnegative(),
    label: z.enum(["answerable", "unanswerable", "not_an_ask", "unfinished"]),
    question: z.string().optional(),
    kind: z.enum(ASK_KINDS).optional()
  })
)

// The other side's turns in the order they end, each by a name of the test's own for what it says.
export const TURNS = [
  "hearMe",
  "migrationOwner",
  "whoOwnsEng102",
  "whoOwnsEng102Now",
  "theoMerged",
  "standupDay",
  "raining",
  "launchDate",
  "cutoverWindow",
  "thirtyMinutes",
  "readOnlyWindow",
  "halfAnHour",
  "webhookRetries",
  "whoReviewed",
  "whoWroteThe",
  "migrationDesign",
  "budgetFor",
  "wholeMigration",
  "sixtyWords",
  "sixtyOneWords",
  "howLongDoes",
  "dualWriteRun",
  ...Array.from({ length: 14 }, (_value, index) => `ask${index + 1}`),
  "goodbye"
]
// How long the classifier takes to reply about a turn of the other side; 300 ms for any turn not named here.
const REPLY_MS: Readonly<Record<string, number>> = { cutoverWindow: 2_000, webhookRetries: 2_499, whoReviewed: 2_500, whoWroteThe: 800 }
const REPLY_MS_OTHERWISE = 300
// Three of the sample workspace's names that the meeting says, folded as the store folds them.
const KNOWN: ReadonlyMap<string, readonly NameMatch[]> = new Map<string, NameMatch[]>([
  [foldName("Theo"), [{ kind: "person", principalId: "person-theo" }]],
  [foldName("ENG-102"), [{ kind: "entity", entityId: "entity-eng-102", type: "issue" }]],
  [foldName("billing migration"), [{ kind: "entity", entityId: "entity-billing-migration", type: "project" }]]
])

export type Recorded = { atMs: number } & MethodParams<"session.transcriptEvent">
export type Label = z.output<typeof LABELS_SCHEMA>[number]

/** A turn of the other side as the recording holds it. */
export interface Turn {
  name: string
  finals: string[]
  /** Where it ended, in milliseconds into the meeting: what its label and its record say. */
  endMs: number
}

/** The recording's events, each read as `kuroko replay` reads one: its moment, and the rest under the method's own schema. */
export function recording(): Recorded[] {
  return fs
    .readFileSync(RECORDING, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { atMs, ...said } = MOMENT_SCHEMA.parse(JSON.parse(line))
      return { atMs, ...METHODS["session.transcriptEvent"].params.parse(said) }
    })
}

export function labels(): Label[] {
  return LABELS_SCHEMA.parse(JSON.parse(fs.readFileSync(LABELS, "utf8")))
}

/** The other side's turns: its finals since its last turn end, up to each of its turn ends. */
export function turnsOf(events: readonly Recorded[]): Turn[] {
  const turns: Turn[] = []
  let finals: string[] = []
  for (const { kind, channel, text, endMs } of events) {
    if (channel !== "system") continue
    if (kind === "final") finals.push(text)
    if (kind !== "turnEnd") continue
    turns.push({ name: TURNS[turns.length] ?? `turn ${turns.length + 1}`, finals, endMs })
    finals = []
  }
  return turns
}

/** The one turn whose last final a heard text ends with; it throws, naming no word, when there is none or more than one. */
export function turnHeard(turns: readonly Turn[], heard: string): Turn {
  const found = turns.filter(({ finals }) => {
    const last = finals.at(-1)
    return last !== undefined && heard.endsWith(last)
  })
  const [turn] = found
  if (turn === undefined || found.length > 1) throw new Error(`the heard text ends with the last final of ${found.length} turns`)
  return turn
}

/** The reply the classifier is scripted to give a request: what the label of its turn says the turn is, once its time has passed. */
function replyTo(turns: readonly Turn[], labelled: readonly Label[], request: LlmRequest): ReplyStep[] {
  const turn = turnHeard(turns, heardIn(request))
  const label = labelled.find(({ turnEndMs }) => turnEndMs === turn.endMs)
  const asks = label?.label === "answerable" || label?.label === "unanswerable"
  const reply = asks
    ? { verdict: "ask", kind: label.kind }
    : { verdict: label?.label === "unfinished" ? "unfinished" : "no", kind: "other" }
  return [{ pauseMs: REPLY_MS[turn.name] ?? REPLY_MS_OTHERWISE }, JSON.stringify(reply)]
}

function heardIn(request: LlmRequest): string {
  return /<heard>(.*)<\/heard>/s.exec(messageOf(request))?.[1] ?? "no line is heard in this message"
}

/** What a client's event is to the session, as the server hands it on. */
function inputOf({ kind, channel, text, startMs, endMs }: Recorded): TranscriptInput {
  return kind === "turnEnd" ? { type: kind, channel, atMs: endMs } : { type: kind, channel, text, startMs, endMs }
}

/**
 * Moves the clock to a moment of the meeting by way of each timer due by then, with a turn of the event loop before the first
 * move and after each: what one timer lets go on is done before the next runs, as a reply at 2,499 ms is before a cut at 2,500.
 */
async function reach(clock: FakeClock, atMs: number): Promise<void> {
  await clock.turn()
  for (let due = clock.nextTimerAt(); due !== undefined && due <= atMs; due = clock.nextTimerAt()) {
    clock.advance(due - clock.monotonic())
    await clock.turn()
  }
  clock.advance(atMs - clock.monotonic())
}

/** The meeting as it was replayed, and everything the watch for questions did with it. */
export interface Replay {
  bench: Bench
  turns: Turn[]
  /** The meeting's stored lines, in order. */
  lines: MeetingLine[]
  /** The meeting's records in the order they were stored, each with the turn it judged. */
  records: (CandidateRecord & { turn: string })[]
  /** Each request to the classifier, in order: the turn it was about, the text it was to judge and the whole message. */
  requests: { turn: string; heard: string; message: string }[]
  /** What the listener was told, and when the work on each candidate ended and why, as "migrationOwner asked owner at 9150". */
  notes: string[]
  /** Every name the lookup was asked, in order. */
  looked: string[]
}

/** What a replay is given in place of its own: the bench it runs on, the events it sends, and what else hears of each candidate. */
export interface ReplayOptions {
  /** A bench the test has set up; a new one when omitted. */
  bench?: Bench
  /** The events sent, in order; the recording's when omitted. */
  events?: readonly Recorded[]
  /** Told each candidate the watch hands on, once the replay has noted it. */
  listener?: CandidateListener
}

/**
 * Replays the labelled meeting through a session that has the real watch for questions, its switch on: each event is sent
 * at its moment on a fake clock, and the session is finished after the last.
 */
export async function replayed({ bench = openBench(), events = recording(), listener: alsoTold }: ReplayOptions = {}): Promise<Replay> {
  const { clock } = bench
  const turns = turnsOf(events)
  const labelled = labels()
  const turnAt = (endMs: number): string => turns.find((turn) => turn.endMs === endMs)?.name ?? `the turn that ended at ${endMs}`
  const { models, providers } = modelsOver(bench, ["openai"])
  providers.openai.replyAlways((asked) => replyTo(turns, labelled, asked))
  const notes: string[] = []
  const note = (what: string): void => void notes.push(`${what} at ${clock.monotonic()}`)
  const listener: CandidateListener = {
    nominated(candidate) {
      const { turnEndMs, signal } = candidate
      note(`${turnAt(turnEndMs)} nominated`)
      const why = (): string => (signal.reason instanceof CandidateEndedError ? signal.reason.why : "a reason that is no candidate's end")
      signal.addEventListener("abort", () => note(`${turnAt(turnEndMs)} ended ${why()}`), { once: true })
      alsoTold?.nominated(candidate)
    },
    asked(candidate, kind) {
      note(`${turnAt(candidate.turnEndMs)} asked ${kind}`)
      alsoTold?.asked(candidate, kind)
    }
  }
  const looked: string[] = []
  bench.questions = createQuestionWatch({
    db: bench.db,
    clock,
    random: bench.random,
    logger: bench.logger,
    runner: models,
    lookUp(name) {
      looked.push(name)
      return KNOWN.get(name) ?? []
    },
    enabled: () => true,
    listener,
    budget: OPEN_STANDING
  })
  const { meetingId } = bench.session.start(request({ source: "transcript" }))
  for (const event of events) {
    await reach(clock, event.atMs)
    sayOnBench(bench, inputOf(event))
  }
  await clock.turn()
  await bench.session.finish()
  return {
    bench,
    turns,
    lines: meetingLines(bench.db, meetingId),
    records: meetingCandidates(bench.db, meetingId).map((record) => ({ ...record, turn: turnAt(record.turnEndMs) })),
    requests: providers.openai.requests.map((asked) => {
      const heard = heardIn(asked)
      return { turn: turnHeard(turns, heard).name, heard, message: messageOf(asked) }
    }),
    notes,
    looked
  }
}

/**
 * Has the stand-in work out each answer as its turn's label says: an answerable one cites an excerpt of its question's object, has its
 * first line confirmed 1,000 ms after it is prepared and ends cited 500 ms later; an unanswerable one ends not recorded after 300 ms.
 */
export function answerAsLabelled(answers: StandInAnswers, clock: Clock, turns: readonly Turn[], labelled: readonly Label[]): void {
  answers.onCall = (call) => {
    const answerId = /^prepare (\S+) at /.exec(call)?.[1]
    if (answerId === undefined) return
    // A call is noted before its answer is kept: what the answer was asked is read as each step runs.
    const label = (): Label | undefined => {
      const turn = turnHeard(turns, answers.prepared.get(answerId)?.question ?? "")
      return labelled.find(({ turnEndMs }) => turnEndMs === turn.endMs)
    }
    clock.setTimeout(() => {
      if (label()?.label === "unanswerable") answers.tell(endOf(answerId, "not_recorded"))
    }, 300)
    clock.setTimeout(() => {
      const answerable = label()
      if (answerable?.label !== "answerable") return
      answers.tell(citationsOf(answerId, answerable.question ?? null))
      answers.tell(lineOf(answerId, 1, "confirmed"))
      clock.setTimeout(() => answers.tell(endOf(answerId, "cited")), 500)
    }, 1_000)
  }
}
