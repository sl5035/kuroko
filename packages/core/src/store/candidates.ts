import type { Db } from "./database"

export const CANDIDATE_SHAPES = ["wh", "yes_no", "embedded", "none"] as const
/** How a line is shaped as a question: a question word, an auxiliary before its subject, an indirect ask, or none of those. */
export type CandidateShape = (typeof CANDIDATE_SHAPES)[number]

export const CANDIDATE_VERDICTS = ["ask", "no", "unfinished"] as const
export type CandidateVerdict = (typeof CANDIDATE_VERDICTS)[number]

export const ASK_KINDS = ["owner", "status", "date", "decision", "location", "quantity", "other"] as const
/** What an ask is for. */
export type AskKind = (typeof ASK_KINDS)[number]

export const CANDIDATE_OUTCOMES = ["pending", "judged", "late", "failed", "rationed", "superseded", "stopped"] as const
/**
 * What became of a candidate as far as the classifier goes: still asked, judged (the verdict says how), no reply in time, no
 * verdict for another reason, not asked for the calls of the last minute, joined to the turn after it, or let go by the session.
 */
export type CandidateOutcome = (typeof CANDIDATE_OUTCOMES)[number]

/** A candidate as its row keeps it: numbers, codes and times, and none of what was said. */
export interface CandidateRecord {
  id: string
  meetingId: string
  /** The first and the last line of the other side the judged text was taken from; the microphone's may be numbered between. */
  firstSeq: number
  lastSeq: number
  /** Where the turn ended, in milliseconds into the meeting. */
  turnEndMs: number
  /** The words the rules counted. */
  words: number
  shape: CandidateShape
  /** Whether the text ended in a question mark. */
  mark: boolean
  /** How many known things the text names. */
  names: number
  /** Whether the text holds an earlier turn's. */
  joined: boolean
  /** The version of the instructions the classifier was asked under; null when it was not asked. */
  promptVersion: string | null
  verdict: CandidateVerdict | null
  /** What an ask is for; null for any other verdict. */
  kind: AskKind | null
  outcome: CandidateOutcome
  /** From the request to its end, on the monotonic clock; null when the classifier was not asked or has not answered. */
  classifyMs: number | null
  createdAt: string
}

/** What a candidate came to once the classifier has answered, failed or been let go. */
export type CandidateEnding = Pick<CandidateRecord, "outcome" | "verdict" | "kind" | "classifyMs">

interface CandidateRow extends Omit<CandidateRecord, "mark" | "joined"> {
  mark: number
  joined: number
}

/** Stores a candidate's row. */
export function insertCandidate(db: Db, record: CandidateRecord): void {
  db.run(
    `INSERT INTO question_candidate (id, meeting_id, first_seq, last_seq, turn_end_ms, words, shape, mark, names, joined,
       prompt_version, verdict, kind, outcome, classify_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.id,
    record.meetingId,
    record.firstSeq,
    record.lastSeq,
    record.turnEndMs,
    record.words,
    record.shape,
    record.mark ? 1 : 0,
    record.names,
    record.joined ? 1 : 0,
    record.promptVersion,
    record.verdict,
    record.kind,
    record.outcome,
    record.classifyMs,
    record.createdAt
  )
}

/** Sets what came of a candidate; an id no row has changes nothing, as for a meeting erased meanwhile. */
export function settleCandidate(db: Db, id: string, ending: CandidateEnding): void {
  db.run(
    "UPDATE question_candidate SET outcome = ?, verdict = ?, kind = ?, classify_ms = ? WHERE id = ?",
    ending.outcome,
    ending.verdict,
    ending.kind,
    ending.classifyMs,
    id
  )
}

/** A meeting's candidates in the order they were stored. */
export function meetingCandidates(db: Db, meetingId: string): CandidateRecord[] {
  return db
    .all<CandidateRow>(
      `SELECT id, meeting_id AS meetingId, first_seq AS firstSeq, last_seq AS lastSeq, turn_end_ms AS turnEndMs, words, shape, mark,
         names, joined, prompt_version AS promptVersion, verdict, kind, outcome, classify_ms AS classifyMs, created_at AS createdAt
       FROM question_candidate WHERE meeting_id = ? ORDER BY rowid`,
      meetingId
    )
    .map(({ mark, joined, ...record }) => ({ ...record, mark: mark === 1, joined: joined === 1 }))
}

/** Marks as stopped every candidate a process that died left pending, and says how many. */
export function settleCandidatesLeftPending(db: Db): number {
  return db.run("UPDATE question_candidate SET outcome = 'stopped' WHERE outcome = 'pending'").changes
}

export const CHIP_OUTCOMES = [
  "budget",
  "capped",
  "paused",
  "topic",
  "off",
  "taken",
  "not_ready",
  "not_confirmed",
  "gap",
  "speaking",
  "ended",
  "opened",
  "dismissed",
  "expired",
  "replaced",
  "erased"
] as const
/**
 * What came of an ask's prepared answer and its chip: nothing prepared for the hour's budget, the day's cap on what is spent
 * unasked, a pause, the topic, or because the user asked for that line first; the work let go before its first line was
 * confirmed, or that line not confirmed; no chip for the gap since the last, the user's speech, the switch, or the session's
 * end; a chip that was opened, dismissed, left to expire or replaced; or an answer an erasure emptied before it was shown.
 */
export type ChipOutcome = (typeof CHIP_OUTCOMES)[number]

/** What a candidate's prepared answer and chip came to, as its row keeps it: ids, a code and a number, none of what was said. */
export interface ChipRecord {
  candidateId: string
  /** The answer prepared for it; null when none was, and once it was erased unshown. */
  answerId: string | null
  /** Null while nothing is decided, and for a candidate that was no ask. */
  chip: ChipOutcome | null
  /** From the moment the session took the turn's end to the chip's appearance, on the monotonic clock; null when none appeared. */
  chipMs: number | null
}

/** Notes the answer prepared for a candidate; an id no row has changes nothing. */
export function noteCandidateAnswer(db: Db, candidateId: string, answerId: string): void {
  db.run("UPDATE question_candidate SET answer_id = ? WHERE id = ?", answerId, candidateId)
}

/** Sets what came of a candidate's chip, once: a later call changes nothing, nor does an id no row has. */
export function settleChip(db: Db, candidateId: string, chip: ChipOutcome, chipMs: number | null): void {
  db.run("UPDATE question_candidate SET chip = ?, chip_ms = ? WHERE id = ? AND chip IS NULL", chip, chipMs, candidateId)
}

/** A meeting's records of chips, in the order the candidates were stored. */
export function meetingChips(db: Db, meetingId: string): ChipRecord[] {
  return db.all<ChipRecord>(
    `SELECT id AS candidateId, answer_id AS answerId, chip, chip_ms AS chipMs FROM question_candidate
     WHERE meeting_id = ? ORDER BY rowid`,
    meetingId
  )
}
