import { RpcError } from "@kuroko/protocol"
import type { AnswerEvent, AnswerLine, CitedExcerpt } from "../../answer/engine"
import type { LineState } from "../../answer/fastPath"
import type { PreparedAnswers } from "../../answer/prepared"
import type { Budget } from "../../models/budget"
import type { ModelRole } from "../../models/types"
import type { Clock } from "../../platform/clock"
import { errorFields, type Logger } from "../../platform/logger"
import type { NameMatch } from "../../store/aliases"
import type { AnswerOutcome } from "../../store/answers"
import { noteCandidateAnswer, settleChip, type ChipOutcome } from "../../store/candidates"
import type { Db } from "../../store/database"
import type { LiveState } from "../session"
import { createChips, type ChipState } from "./chips"
import { CandidateEndedError, type Candidate, type CandidateListener } from "./watch"

/** At most this many answers are prepared within `PREPARED_WINDOW_MS`, across meetings, for as long as the core runs. */
export const MOST_PREPARED = 12
export const PREPARED_WINDOW_MS = 3_600_000
// The roles a prepared answer calls: its search's embedding, its answer and its lines' checks.
const PREPARED_ROLES: readonly ModelRole[] = ["answer.fast", "embed", "classify"]

/**
 * Prepares a hidden answer for each ask the watch hands on, offers its chip once its first line is confirmed or comes resting on general
 * knowledge or the meeting alone, and shows it when asked.
 */
export interface Suggestions extends CandidateListener {
  /** The microphone said words that are no echo, in progress or finished, in the meeting in session. */
  userSpoke(meetingId: string): void
  /** The session's state changed: a chip shows only while it is live, and what was prepared and never shown goes once it is idle. */
  sessionChanged(meetingId: string, state: LiveState): void
  /**
   * For a press of Answer: the prepared answer of the line it takes, shown now if it waits to be shown, neither failed nor was cancelled,
   * and, ended having told a line, keeps one standing that no erasure took. A candidate of that line not yet prepared for gets none later.
   */
  adoptHeard(meetingId: string): string | undefined
  /**
   * Shows the prepared answer a chip offered in the meeting in session, if it waits to be shown; false for any other id, for an
   * answer whose first line was never confirmed, and for one an erasure emptied, whose chip then goes.
   */
  open(answerId: string): boolean
  /** Takes the chip of this answer away; nothing for one that is not showing. */
  dismiss(answerId: string): void
  state(): ChipState
}

export interface SuggestionsDeps {
  db: Db
  clock: Clock
  logger: Logger
  answers: PreparedAnswers
  /** Asked for every role a prepared answer calls before one is prepared: while it holds any, the ask is capped. */
  budget: Pick<Budget, "standing">
  /** Whether the user has chips on. */
  enabled(): boolean
  /** The number of the line a question nobody typed would be taken from in the meeting, now; undefined when there is none. */
  heardSeq(meetingId: string): number | undefined
  /** Told the chip's state at each change. */
  tell(state: ChipState): void
}

const SCOPE = "live"

/** A candidate of the meeting held, from its nomination until that meeting's session ends. */
interface Entry {
  readonly candidateId: string
  readonly meetingId: string
  /** The first and the last line of the other side its text was taken from. */
  readonly firstSeq: number
  readonly lastSeq: number
  readonly heardAt: number
  /** The topic the known things its line names give; null when it names none. */
  readonly topic: string | null
  /** What the other side said, until the code is set. */
  heard: string | null
  /** Whether the classifier called it an ask: only an ask gets a code. */
  asked: boolean
  /** Whether the user pressed Answer for its line before anything was prepared for it: nothing is then. */
  taken: boolean
  answerId: string | null
  /** How its answer ended, noted also once the code is set; null while it is worked out, and when none was prepared. */
  outcome: AnswerOutcome | null
  /** The excerpts the answer cited so far, until the code is set. */
  citations: readonly CitedExcerpt[]
  /** The object of the excerpt its first line cites first, as a topic; null when that excerpt has no object. */
  cited: string | null
  chip: ChipOutcome | null
  /** Whether its first line was confirmed, and its chip offered. */
  offered: boolean
  shown: boolean
  /** Lets the candidate's signal no longer end the answer's work. */
  unlink: () => void
}

/** The topic of a line that names known things: their ids, sorted; null when it names none. */
export function namesTopic(names: readonly NameMatch[]): string | null {
  if (names.length === 0) return null
  return names
    .map((name) => (name.kind === "person" ? `person:${name.principalId}` : `entity:${name.entityId}`))
    .sort()
    .join(" ")
}

export function createSuggestions(deps: SuggestionsDeps): Suggestions {
  const { db, clock, logger, answers } = deps
  // The candidates of the one meeting held, by id, and that meeting; the meeting whose session is live.
  const entries = new Map<string, Entry>()
  let held: string | null = null
  let live: string | null = null
  // When each answer of the last hour was prepared, on the monotonic clock, and the meetings with answers to erase at their end.
  let preparedAt: number[] = []
  const preparedIn = new Set<string>()
  const chips = createChips({
    clock,
    logger,
    enabled: () => deps.enabled(),
    tell: (state) => deps.tell(state),
    settled({ candidateId }, chip, chipMs) {
      const entry = entries.get(candidateId)
      if (entry !== undefined) settle(entry, chip, chipMs)
    }
  })

  /** Prepares an answer for an ask that no guard holds back, and lets the candidate's end let it go until it is ready. */
  function prepare(entry: Entry, { text, signal }: Candidate): void {
    const blocked = chips.blocked(entry.topic)
    if (blocked !== null) return settle(entry, blocked, null)
    const now = clock.monotonic()
    preparedAt = preparedAt.filter((at) => now - at < PREPARED_WINDOW_MS)
    if (preparedAt.length >= MOST_PREPARED) return settle(entry, "budget", null)
    let answerId: string
    try {
      if (PREPARED_ROLES.some((role) => deps.budget.standing(role).paused !== null)) return settle(entry, "capped", null)
      answerId = answers.prepare(text, entry.meetingId, (event) => observe(entry, event))
    } catch (err) {
      // A refusal is the engine's word on the request, such as a meeting erased meanwhile; anything else is a fault.
      if (!(err instanceof RpcError)) logger.error(SCOPE, "suggestion_failed", { ...idsOf(entry), ...errorFields(err) })
      return settle(entry, "ended", null)
    }
    preparedAt.push(now)
    preparedIn.add(entry.meetingId)
    entry.answerId = answerId
    write(entry, () => noteCandidateAnswer(db, entry.candidateId, answerId))
    const letWorkGo = (): void => stopWork(entry, answerId, signal.reason)
    signal.addEventListener("abort", letWorkGo, { once: true })
    entry.unlink = () => signal.removeEventListener("abort", letWorkGo)
  }

  /** What the answer tells until it is shown: its first line confirmed makes it ready, and any other end of that line settles it. */
  function observe(entry: Entry, event: AnswerEvent): void {
    // Noted also once the code is set: a press of Answer shows no answer that failed or was cancelled.
    if (event.type === "end") entry.outcome = event.outcome
    if (entry.chip !== null) return
    if (event.type === "citations") {
      entry.citations = event.citations
    } else if (event.type === "line" && event.line.n === 1) {
      entry.cited = objectOf(entry.citations, event.line.cites[0])
      // One that rests on general knowledge or the meeting alone has no check to wait for: it is shown marked as what it rests on.
      if (restsOnNoSource(event.line)) ready(entry, event.answerId)
      else firstLine(entry, event.answerId, event.line.state)
    } else if (event.type === "check" && event.n === 1) {
      firstLine(entry, event.answerId, event.state)
    } else if (event.type === "end" && event.outcome !== "cancelled" && !entry.offered) {
      // Whoever cancels sets the code first; an answer cancelled by anything else is ended with its meeting's session.
      settle(entry, "not_confirmed", null)
    }
  }

  function restsOnNoSource({ cites, general, meeting, state }: AnswerLine): boolean {
    return cites.length === 0 && (general || meeting) && state !== "withdrawn"
  }

  function firstLine(entry: Entry, answerId: string, state: LineState): void {
    if (state === "confirmed") ready(entry, answerId)
    else if (state !== "checking") notConfirmed(entry, answerId)
  }

  /** The first line is confirmed: the answer is the user's to keep, and its chip is offered while its meeting is live. */
  function ready(entry: Entry, answerId: string): void {
    const { candidateId, meetingId, heard, heardAt } = entry
    if (heard === null) return
    entry.offered = true
    entry.unlink()
    if (live !== meetingId) return settle(entry, "ended", null)
    chips.offer({ candidateId, meetingId, answerId, heard, topic: entry.topic ?? entry.cited ?? `answer:${answerId}`, heardAt })
  }

  /** The first line is not confirmed: no chip, and one offered goes, counting toward no pause. The answer runs on. */
  function notConfirmed(entry: Entry, answerId: string): void {
    const { offered } = entry
    entry.offered = false
    // A first line confirmed can still be withdrawn with another, as a side of a conflict is: its chip promised a confirmed line.
    // The chips settle it first, with the time its chip appeared.
    if (offered) chips.withdrawn(answerId, "not_confirmed")
    settle(entry, "not_confirmed", null)
  }

  /** The candidate's work ended before the answer was ready: its code is set first, and then the answer is let go. */
  function stopWork(entry: Entry, answerId: string, reason: unknown): void {
    try {
      const stopped = reason instanceof CandidateEndedError && reason.why === "stopped"
      settle(entry, stopped ? stoppedCode() : "not_ready", null)
      answers.cancel(answerId)
    } catch (err) {
      // An isolation boundary: what a listener of an abort throws would end the core's process.
      logger.error(SCOPE, "suggestion_failed", { ...idsOf(entry), ...errorFields(err) })
    }
  }

  /** A candidate is stopped by its session's pause or end, or by the switch turned off at the other side's next turn end. */
  function stoppedCode(): ChipOutcome {
    return deps.enabled() ? "ended" : "off"
  }

  /** Shows a prepared answer the user asked for, by its chip or by pressing Answer; false when it ended keeping no line it told. */
  function show(entry: Entry, answerId: string): boolean {
    if (!answers.reveal(answerId)) {
      // Its chip goes, counting toward no pause.
      chips.withdrawn(answerId, "erased")
      settle(entry, "erased", null)
      return false
    }
    entry.shown = true
    // The user reads it now: its candidate's end no longer lets it go.
    entry.unlink()
    chips.opened(answerId)
    // The chips settle a chip that showed (opened) or an offer that waited (taken); one never offered is taken, a code set before stays.
    settle(entry, "taken", null)
    return true
  }

  /** Sets an ask's code once, in its record and in the log; what was said goes with it. */
  function settle(entry: Entry, chip: ChipOutcome, chipMs: number | null): void {
    if (entry.chip !== null) return
    entry.chip = chip
    entry.heard = null
    entry.citations = []
    write(entry, () => settleChip(db, entry.candidateId, chip, chipMs))
    logger.info(SCOPE, "suggestion", { ...idsOf(entry), answerId: entry.answerId, chip, chipMs })
  }

  /** Writes an ask's record; a write that fails is logged, and changes nothing else. */
  function write(entry: Entry, change: () => void): void {
    try {
      change()
    } catch (err) {
      // An isolation boundary: an ask goes on as it was, whether or not its record could be written.
      logger.error(SCOPE, "suggestion_not_recorded", { ...idsOf(entry), ...errorFields(err) })
    }
  }

  /** Ends every ask of the meeting held that has no code yet, and forgets the meeting's candidates. */
  function forget(): void {
    for (const entry of entries.values()) if (entry.asked) settle(entry, "ended", null)
    entries.clear()
    held = null
  }

  return {
    nominated({ id, meetingId, text, firstSeq, lastSeq, heardAt, names }) {
      if (held !== null && held !== meetingId) {
        chips.left(held)
        forget()
      }
      held = meetingId
      entries.set(id, {
        candidateId: id,
        meetingId,
        firstSeq,
        lastSeq,
        heardAt,
        topic: namesTopic(names),
        heard: text,
        asked: false,
        taken: false,
        answerId: null,
        outcome: null,
        citations: [],
        cited: null,
        chip: null,
        offered: false,
        shown: false,
        unlink: () => {}
      })
    },
    asked(candidate) {
      const entry = entries.get(candidate.id)
      if (entry === undefined) return
      entry.asked = true
      // The user pressed Answer for its line while it was judged: the answer that press asked for is the one to read.
      if (entry.taken) settle(entry, "taken", null)
      else if (!candidate.signal.aborted) prepare(entry, candidate)
    },
    userSpoke: () => chips.userSpoke(),
    sessionChanged(meetingId, state) {
      live = state === "live" ? meetingId : null
      if (state === "live") return
      chips.left(meetingId)
      if (state !== "idle") return
      if (held === meetingId) forget()
      if (preparedIn.delete(meetingId)) answers.eraseUnshown(meetingId)
    },
    adoptHeard(meetingId) {
      if (held !== meetingId) return undefined
      const seq = deps.heardSeq(meetingId)
      if (seq === undefined) return undefined
      const entry = [...entries.values()].findLast(({ firstSeq, lastSeq }) => firstSeq <= seq && seq <= lastSeq)
      if (entry === undefined) return undefined
      const { answerId, shown, outcome } = entry
      if (answerId === null) {
        entry.taken = true
        return undefined
      }
      // One shown already is asked afresh: its end was told, and whoever waits for the end of the id it is given would wait for good.
      if (shown || outcome === "failed" || outcome === "cancelled") return undefined
      return show(entry, answerId) ? answerId : undefined
    },
    open(answerId) {
      const entry = [...entries.values()].find((noted) => noted.answerId === answerId)
      if (entry === undefined || !entry.offered || entry.shown) return false
      return show(entry, answerId)
    },
    dismiss: (answerId) => chips.dismissed(answerId),
    state: () => chips.state()
  }
}

/** The excerpt numbered `n` among those an answer cited, as the topic of its object; null when there is none, or no object. */
function objectOf(citations: readonly CitedExcerpt[], n: number | undefined): string | null {
  const excerpt = citations.find((cited) => cited.n === n)
  return excerpt === undefined || excerpt.objectId === null ? null : `object:${excerpt.source}:${excerpt.objectId}`
}

/** What names an ask in a line of the log. */
function idsOf({ meetingId, candidateId }: Entry): { meetingId: string; candidateId: string } {
  return { meetingId, candidateId }
}
