import { hasEndMark } from "../../answer/conversation"
import type { Budget } from "../../models/budget"
import type { ModelRunner } from "../../models/types"
import type { Cancel, Clock } from "../../platform/clock"
import { KurokoError } from "../../platform/errors"
import { errorFields, type Logger } from "../../platform/logger"
import { newId, type Random } from "../../platform/random"
import type { NameMatch } from "../../store/aliases"
import { insertCandidate, settleCandidate, type AskKind, type CandidateEnding, type CandidateRecord } from "../../store/candidates"
import type { Db } from "../../store/database"
import type { MeetingChannel, MeetingLine } from "../../store/meetings"
import { classify, type ClassifierResult } from "./classifier"
import { namesIn, type NameLookup } from "./names"
import { TRIGGER_PROMPT } from "./prompt"
import { isCandidate, judgedText, readLine, type LineFeatures } from "./rules"

/** The same channel's next line beginning within this long of the end of a turn with no end mark makes the two one turn. */
export const SUPERSEDE_GAP_MS = 1_200
/** A turn the classifier calls unfinished is joined to the channel's next turn when that begins within this long of its end. */
export const UNFINISHED_KEEP_MS = 10_000
/** The classifier is asked at most this often within any `CLASSIFIER_WINDOW_MS`. */
export const CLASSIFIER_CALLS_PER_WINDOW = 12
export const CLASSIFIER_WINDOW_MS = 60_000
/** A candidate's work is cancelled this long after the session took its turn's end. */
export const CANDIDATE_DEADLINE_MS = 8_000
/** The lines before a candidate that the classifier is shown. */
export const LINES_BEFORE = 6

/** Why the work on a candidate was let go. */
export type CandidateEnd = "superseded" | "declined" | "deadline" | "stopped"

/** What a candidate's signal aborts with. */
export class CandidateEndedError extends KurokoError {
  constructor(readonly why: CandidateEnd) {
    super(`the work on a candidate ended: ${why}`)
  }
}

/** A turn of the other side that the rules took for a question, as the classifier is shown it. */
export interface Candidate {
  readonly id: string
  readonly meetingId: string
  /** The judged text: the turn's finals, after any earlier text joined to them, cut to the last 60 words. Held in memory only. */
  readonly text: string
  /** The first and the last line of the other side the text was taken from; the microphone's may be numbered between. */
  readonly firstSeq: number
  readonly lastSeq: number
  /** Where the turn ended, in milliseconds into the meeting. */
  readonly turnEndMs: number
  readonly features: LineFeatures
  /** The known things the text names, each found as one thing alone. */
  readonly names: readonly NameMatch[]
  /** Whether the text holds an earlier turn's. */
  readonly joined: boolean
  /** When the session took the turn's end, on the monotonic clock. */
  readonly heardAt: number
  /**
   * Aborts with a CandidateEndedError 8,000 ms after `heardAt`, or once the turn with no end mark went on within 1,200 ms, the reply is no
   * `ask`, the switch is off at an ask or the next turn's end, or the session pauses or ends; what is ready is its receiver's.
   */
  readonly signal: AbortSignal
}

/** Whoever prepares answers for candidates. Told on the core's thread; what it throws is logged and changes nothing. */
export interface CandidateListener {
  /**
   * The classifier's request for the candidate is started and goes out once this returns: return at once, and begin what runs
   * beside it, such as a search, after a turn of the event loop.
   */
  nominated(candidate: Candidate): void
  /** The classifier found that the candidate asks for something the records could answer, and for what; told while the switch is on. */
  asked(candidate: Candidate, kind: AskKind): void
}

/**
 * What the session tells while it is live, and when it stops being live. None of it throws but a read that fails, of the switch at
 * a stored line or a turn's end or of the cap at a turn's end, which the session logs as `questions_failed`.
 */
export interface QuestionWatch {
  /** A finished line was stored, of either channel, an echo or not: the other side's first after a turn's end may join that turn. */
  stored(line: MeetingLine): void
  /** A channel's turn ended `atMs` into the meeting: a turn of the other side is judged now. */
  turnEnded(meetingId: string, channel: MeetingChannel, atMs: number): void
  /** The session paused or is ending: the work under way is let go, and nothing waits to be joined. */
  stop(): void
}

export interface QuestionWatchDeps {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  runner: Pick<ModelRunner, "stream">
  lookUp: NameLookup
  /** Whether the user has chips on: asked at each stored line, at each end of a turn of the other side and before an ask is handed on. */
  enabled(): boolean
  listener: CandidateListener
  /** Asked for the classify role before each question to the classifier: while it holds that work, the candidate is rationed. */
  budget: Pick<Budget, "standing">
}

const SCOPE = "live"

/** The other side's lines stored since its last turn's end, after the text of any turn carried into them. */
interface Turn {
  /** Where its first line begins, in milliseconds into the meeting. */
  startMs: number
  firstSeq: number
  lastSeq: number
  /** The judged text of a turn carried into it, if one was, and then the texts of its own lines. */
  texts: string[]
  /** The kept lines as they were when its first line was stored, oldest first; a carried turn's own once one is carried. */
  before: readonly MeetingLine[]
  /** Whether an earlier turn's text was carried into it. */
  joined: boolean
  /** Whether it holds a text carried on after the classifier called it unfinished: such a text is carried on so only once. */
  afterUnfinished: boolean
  /** The turn before, when only the classifier's verdict on it, still to come, may carry it into this one. */
  waitingOn: EndedTurn | null
}

/** A turn of the other side that has ended, as the next line of that side may carry it on. */
interface EndedTurn {
  /** Where it ended, in milliseconds into the meeting. */
  turnEndMs: number
  /** Its judged text. */
  text: string
  firstSeq: number
  before: readonly MeetingLine[]
  afterUnfinished: boolean
  /** The work on its candidate, once the classifier is asked about it. */
  work: Work | null
}

/** A candidate whose request was started, with its record as it now stands and what ends its work. */
interface Work {
  candidate: Candidate
  record: CandidateRecord
  controller: AbortController
  cancelDeadline: Cancel
}

// What the record of a call still under way says once its candidate ends: a candidate is declined only after its reply.
const UNANSWERED: Readonly<Record<Exclude<CandidateEnd, "declined">, CandidateRecord["outcome"]>> = {
  superseded: "superseded",
  stopped: "stopped",
  deadline: "late"
}

/** Builds what watches a core's meetings for questions; it holds the meeting it was last told of, and the calls of the last minute. */
export function createQuestionWatch(deps: QuestionWatchDeps): QuestionWatch {
  const { db, clock, random, logger, runner } = deps
  let watched: string | null = null
  let turn: Turn | null = null
  // The other side's last turn that ended, until the next line of that side looks at it.
  let last: EndedTurn | null = null
  // The last lines of either channel that are no echo, oldest first by number: an echo is the other side's line heard twice.
  let kept: readonly MeetingLine[] = []
  // Whether the other side said a line since its last turn's end, held or dropped with the switch off: only then does that end act.
  let otherSideSpoke = false
  // When the classifier was asked within the last minute, on the monotonic clock.
  let calls: number[] = []
  // The candidates whose work has not ended.
  const working = new Set<Work>()

  /** Lets go of what the watch holds of one meeting before it is told of another. */
  function follow(meetingId: string): void {
    if (meetingId === watched) return
    letGo()
    watched = meetingId
  }

  function letGo(): void {
    endAll()
    forget()
    otherSideSpoke = false
  }

  /** Drops every line the watch holds, so that none of them is joined, carried or shown to the classifier. */
  function forget(): void {
    turn = null
    last = null
    kept = []
  }

  function endAll(): void {
    for (const work of [...working]) end(work, "stopped")
  }

  /** A line of the other side joins its turn; the first after a turn's end looks once at the turn that ended. */
  function addToTurn(line: MeetingLine): void {
    if (turn === null) {
      const opened: Turn = {
        startMs: line.startMs,
        firstSeq: line.seq,
        lastSeq: line.seq,
        texts: [],
        before: kept,
        joined: false,
        afterUnfinished: false,
        waitingOn: null
      }
      if (last !== null) lookBack(opened, last)
      last = null
      turn = opened
    }
    turn.lastSeq = line.seq
    turn.texts.push(line.text)
  }

  /** Carries the turn that ended into the one just opened when the other side went on at once, or broke off as the classifier found. */
  function lookBack(opened: Turn, ended: EndedTurn): void {
    const gapMs = opened.startMs - ended.turnEndMs
    if (gapMs < SUPERSEDE_GAP_MS && !hasEndMark(ended.text)) {
      if (ended.work !== null) end(ended.work, "superseded")
      carry(opened, ended, false)
    } else if (gapMs < UNFINISHED_KEEP_MS && !ended.afterUnfinished && ended.work !== null) {
      // A verdict still to come carries it on when it comes, if the turn just opened has not ended by then.
      if (ended.work.record.verdict === "unfinished") carry(opened, ended, true)
      else if (ended.work.record.outcome === "pending") opened.waitingOn = ended
    }
  }

  function carry(into: Turn, ended: EndedTurn, unfinished: boolean): void {
    into.texts.unshift(ended.text)
    into.firstSeq = ended.firstSeq
    into.before = ended.before
    into.joined = true
    into.afterUnfinished = unfinished || ended.afterUnfinished
  }

  /** Reads a turn of the other side that has ended, and puts it to the classifier when the rules take it for a question. */
  function judge(meetingId: string, ended: Turn, turnEndMs: number): void {
    const text = judgedText(ended.texts)
    const features = readLine(text)
    const { firstSeq, lastSeq, before, joined, afterUnfinished } = ended
    // Judged or not, rationed or asked, it is the turn the next line looks at.
    const gone: EndedTurn = { turnEndMs, text, firstSeq, before, afterUnfinished, work: null }
    last = gone
    if (!isCandidate(features)) return
    const heardAt = clock.monotonic()
    calls = calls.filter((at) => heardAt - at < CLASSIFIER_WINDOW_MS)
    const { words, shape, mark } = features
    const record: CandidateRecord = {
      id: newId(clock, random),
      meetingId,
      firstSeq,
      lastSeq,
      turnEndMs,
      words,
      shape,
      mark,
      names: 0,
      joined,
      promptVersion: TRIGGER_PROMPT.version,
      verdict: null,
      kind: null,
      outcome: "pending",
      classifyMs: null,
      createdAt: new Date(clock.now()).toISOString()
    }
    if (calls.length >= CLASSIFIER_CALLS_PER_WINDOW || deps.budget.standing("classify").paused !== null) {
      // Names are looked up only for a candidate the classifier is asked about.
      const rationed: CandidateRecord = { ...record, promptVersion: null, outcome: "rationed" }
      write(rationed, () => insertCandidate(db, rationed))
      logCandidate(rationed)
      return
    }
    calls.push(heardAt)
    const { id } = record
    const controller = new AbortController()
    const { signal } = controller
    const candidate: Candidate = { id, meetingId, text, firstSeq, lastSeq, turnEndMs, features, names: [], joined, heardAt, signal }
    const work: Work = {
      candidate,
      record,
      controller,
      cancelDeadline: clock.setTimeout(() => end(work, "deadline"), CANDIDATE_DEADLINE_MS)
    }
    // Started before the rest: the request goes out once the core's thread is free, so what follows comes out of its 2,500 ms.
    void classify(runner, clock, { heard: text, before }, { signal, purposeRef: id })
      .then((result) => answered(work, result))
      .catch((err: unknown) => threw(work, err))
    const names = namesOf(record, text)
    work.candidate = { ...candidate, names }
    work.record = { ...work.record, names: names.length }
    write(work.record, () => insertCandidate(db, work.record))
    working.add(work)
    gone.work = work
    tell(work, () => deps.listener.nominated(work.candidate))
  }

  /** Takes what the classifier made of a candidate whose work has not ended: a call is cancelled only when its candidate ends. */
  function answered(work: Work, result: ClassifierResult): void {
    if (!working.has(work) || result.outcome === "cancelled") return
    const classifyMs = Math.round(result.tookMs)
    if (result.outcome !== "judged") {
      settle(work, { outcome: result.outcome, verdict: null, kind: null, classifyMs }, result.failure)
      end(work, "declined")
      return
    }
    const { verdict, kind } = result
    settle(work, { outcome: "judged", verdict, kind, classifyMs })
    if (verdict !== "ask" || kind === null) end(work, "declined")
    else if (!deps.enabled()) end(work, "stopped")
    else tell(work, () => deps.listener.asked(work.candidate, kind))
    if (verdict === "unfinished" && turn?.waitingOn?.work === work) carry(turn, turn.waitingOn, true)
  }

  /** What neither the classifier nor the taking of its answer was to throw: a candidate still asked fails, and its work ends. */
  function threw(work: Work, err: unknown): void {
    if (working.has(work) && work.record.outcome === "pending") {
      settle(work, { outcome: "failed", verdict: null, kind: null, classifyMs: null }, "error")
    }
    logger.error(SCOPE, "classify_failed", { ...idsOf(work.record), ...errorFields(err) })
    end(work, "declined")
  }

  /** Ends a candidate's work once: its deadline is cancelled, its signal aborted, and the record of a call under way settled. */
  function end(work: Work, why: CandidateEnd): void {
    if (!working.delete(work)) return
    work.cancelDeadline()
    work.controller.abort(new CandidateEndedError(why))
    const { outcome, verdict, kind, classifyMs } = work.record
    if (outcome === "pending" && why !== "declined") {
      settle(work, { outcome: UNANSWERED[why], verdict: null, kind: null, classifyMs: null }, why === "deadline" ? "timeout" : undefined)
    } else if (outcome === "judged" && why === "superseded") {
      // An ask already handed on keeps its verdict: what came of it is that its turn went on.
      settle(work, { outcome: "superseded", verdict, kind, classifyMs })
    }
  }

  function settle(work: Work, ending: CandidateEnding, failure?: string): void {
    work.record = { ...work.record, ...ending }
    write(work.record, () => settleCandidate(db, work.record.id, ending))
    logCandidate(work.record, failure)
  }

  /** Writes a candidate's row; a row that cannot be written is logged, and changes nothing else. */
  function write(record: CandidateRecord, change: () => void): void {
    try {
      change()
    } catch (err) {
      // An isolation boundary: a candidate goes on as it was, whether or not its row could be written.
      logger.error(SCOPE, "candidate_not_recorded", { ...idsOf(record), ...errorFields(err) })
    }
  }

  /** The known things a candidate's text names; a lookup that throws is logged, and the candidate names nothing. */
  function namesOf(record: CandidateRecord, text: string): NameMatch[] {
    try {
      return namesIn(text, deps.lookUp)
    } catch (err) {
      // An isolation boundary: the candidate's request is started already, and a name is only a feature of a candidate.
      logger.error(SCOPE, "candidate_lookup_failed", { ...idsOf(record), ...errorFields(err) })
      return []
    }
  }

  // What the record says of the line stays out of the log: the record goes with its meeting, and the log outlives it.
  function logCandidate(record: CandidateRecord, failure?: string): void {
    const { outcome, classifyMs } = record
    logger.info(SCOPE, "candidate", { ...idsOf(record), outcome, classifyMs, failure })
  }

  function tell(work: Work, call: () => void): void {
    try {
      call()
    } catch (err) {
      // An isolation boundary: whoever prepares answers can neither hold up nor undo what the watch has decided.
      logger.error(SCOPE, "candidate_listener_failed", { ...idsOf(work.record), ...errorFields(err) })
    }
  }

  return {
    stored(line) {
      follow(line.meetingId)
      if (line.channel === "system") otherSideSpoke = true
      if (!deps.enabled()) {
        // Nothing said with the switch off, nor before it, is ever shown; no work ends here, as the user's line must end none.
        forget()
        return
      }
      if (line.channel === "system") addToTurn(line)
      if (!line.echo) kept = [...kept, line].sort((a, b) => a.seq - b.seq).slice(-LINES_BEFORE)
    },
    turnEnded(meetingId, channel, atMs) {
      follow(meetingId)
      if (channel !== "system" || !otherSideSpoke) return
      const ended = turn
      turn = null
      otherSideSpoke = false
      if (!deps.enabled()) endAll()
      else if (ended !== null) judge(meetingId, ended, atMs)
    },
    stop: letGo
  }
}

/** What names a candidate in a line of the log. */
function idsOf({ meetingId, id }: CandidateRecord): { meetingId: string; candidateId: string } {
  return { meetingId, candidateId: id }
}
