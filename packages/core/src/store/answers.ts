import { TRAIL_STEP_SCHEMA } from "@kuroko/protocol"
import { z } from "zod"
import { KurokoError } from "../platform/errors"
import { readAccount } from "./accounts"
import type { Db } from "./database"
import { readHead, type ObjectRef } from "./events"

export type AnswerTrigger = "typed" | "manual" | "auto" | "suggested"
export type AnswerState = "running" | "cited" | "partial" | "conflicting" | "not_recorded" | "failed" | "cancelled"
/** How an answer can end. */
export type AnswerOutcome = Exclude<AnswerState, "running">
export type AnswerVerdict = "right" | "wrong"
/** What the check of a line's claim came to. A line whose check is still under way is never stored. */
export type LineCheckState = "confirmed" | "not_confirmed" | "withdrawn"

/** What is kept of one line of an answer beside its text: its number, its kind and what its check came to. */
export interface LineCheck {
  /** The line's number in its answer, from 1. */
  n: number
  kind: "headline" | "bullet"
  state: LineCheckState
  /** Why the check came to that, as a code. */
  reason: string
}

/**
 * One step of a deeper search: a search it ran, by its words, an item it read around, by its title, or an item whose record it looked
 * up, by the key the call gave. Content, as a line is.
 */
export type TrailStep = z.infer<typeof TRAIL_STEP_SCHEMA>

/** How long the stages of an answer took, in milliseconds; null for a stage it never reached. */
export interface AnswerTimings {
  retrievalMs: number | null
  /** From the request to the model being sent to the first piece of its reply. */
  firstTextMs: number | null
  /** From the question to the first line that was shown. */
  firstLineMs: number | null
  /** From the question to the moment a line was first confirmed; null when no line ended confirmed. */
  firstConfirmedMs: number | null
  /** From the question to the end. */
  totalMs: number
}

/** An excerpt an answer rests on: its number there, its chunk, and the version of the object the chunk begins with. */
export interface AnswerCitation {
  n: number
  chunkId: string
  source: string
  objectId: string | null
  eventSeq: number | null
}

export interface NewAnswer {
  id: string
  /** The meeting it was asked in, if any: an answer goes when its meeting does. */
  meetingId: string | null
  askedAt: string
  trigger: AnswerTrigger
  question: string
  /** The version of the instructions the core had when it was asked, whether or not they were used. */
  promptVersion: string
}

export interface AnswerEnd {
  state: AnswerOutcome
  /** Why nothing is recorded, or the code of what failed; null for an answer that needs neither. */
  reason: string | null
  /** The lines that passed their checks and still stand, as they were shown; null when there is none. */
  text: string | null
  /** Every line that was shown, in the order of their numbers, a withdrawn one too, which `text` no longer holds; null when none was. */
  lines: readonly LineCheck[] | null
  /** The steps of its deeper search, in the order they ran; absent, or empty, when it ran none. Erased with the text. */
  trail?: readonly TrailStep[]
  /** The version of the instructions the lines are checked under; null when no line was shown, or code composed every one. */
  checkVersion: string | null
  timings: AnswerTimings
  citations: readonly AnswerCitation[]
  /**
   * Every object the excerpts its model was sent hold words of, in a title too, or the item a line code composed is cited as: the
   * lines can hold their words, and go when one of them is deleted.
   */
  objects: readonly ObjectRef[]
}

export interface StoredAnswer {
  id: string
  meetingId: string | null
  askedAt: string
  trigger: AnswerTrigger
  question: string
  state: AnswerState
  reason: string | null
  text: string | null
  /** Null for an answer with no line, for one whose text was erased, and for one stored before lines were checked. */
  lines: LineCheck[] | null
  /** The steps of its deeper search; null when it ran none, and once its text is erased. */
  trail: TrailStep[] | null
  promptVersion: string | null
  /**
   * The version of the instructions its lines were checked under. It says nothing of the lines, and stays when they are
   * erased. Null for an answer with no line, for one whose every line code composed, and for one stored before lines were checked.
   */
  checkVersion: string | null
  /** Null while the answer is running, and for one that the core working it out died in the middle of. */
  timings: AnswerTimings | null
  /** In the order of their numbers. */
  citations: AnswerCitation[]
  /** What the user made of it; null until they say. */
  verdict: AnswerVerdict | null
}

interface AnswerRow extends Omit<StoredAnswer, "timings" | "citations" | "lines" | "trail"> {
  timingsJson: string | null
  linesJson: string | null
  trailJson: string | null
}

const TIMINGS_SCHEMA = z.strictObject({
  retrievalMs: z.number().nullable(),
  firstTextMs: z.number().nullable(),
  firstLineMs: z.number().nullable(),
  // Timings stored before this time was kept have none: such an answer reads back as one in which no line was confirmed.
  firstConfirmedMs: z.number().nullable().default(null),
  totalMs: z.number()
})

const LINES_SCHEMA = z.array(
  z.strictObject({
    n: z.int().positive(),
    kind: z.enum(["headline", "bullet"]),
    state: z.enum(["confirmed", "not_confirmed", "withdrawn"]),
    reason: z.string().min(1)
  })
)

const TRAIL_SCHEMA = z.array(TRAIL_STEP_SCHEMA)

/** Stores a question as a running answer, shown as it is asked unless it was prepared before anyone asked. */
export function insertAnswer(db: Db, answer: NewAnswer): void {
  db.run(
    `INSERT INTO answer (id, meeting_id, asked_at, trigger, question, state, prompt_version, shown_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
    answer.id,
    answer.meetingId,
    answer.askedAt,
    answer.trigger,
    answer.question,
    answer.promptVersion,
    answer.trigger === "suggested" ? null : answer.askedAt
  )
}

/** Notes that a deeper search started by itself for a running answer: when, and under which version of its instructions. */
export function startFollowUp(db: Db, id: string, { at, version }: { at: string; version: string }): void {
  db.run("UPDATE answer SET follow_up_at = ?, follow_up_version = ? WHERE id = ? AND state = 'running'", at, version, id)
}

/** How many deeper searches started by themselves after `since`, a time as the store writes one. */
export function followUpsSince(db: Db, since: string): number {
  const counted = db.get<{ started: number }>("SELECT count(*) AS started FROM answer WHERE follow_up_at > ?", since)
  if (counted === undefined) throw new KurokoError("counting the deeper searches that started returned no row")
  return counted.started
}

/**
 * Ends a running answer and stores what it cites, all together or not at all. An answer that is not running is left as
 * it is: it has ended already, or it went with the meeting it was asked in.
 */
export function finishAnswer(db: Db, id: string, end: AnswerEnd): void {
  db.transaction(() => {
    // A source that was deleted while the answer was worked out is erased already: what was copied from it is not stored after it.
    const erased = end.objects.some((object) => isErased(db, object) || deletedSinceAsked(db, id, object))
    const text = erased ? null : end.text
    // Such an answer stays as a record with no line: what the checks of its lines came to goes with what they said.
    const lines = erased ? null : end.lines
    // A trail of no step is none, or an answer that has nothing to lose would name objects and be named by their erasures.
    const trail = erased || end.trail === undefined || end.trail.length === 0 ? null : end.trail
    const ended = db.run(
      `UPDATE answer SET state = ?, reason = ?, text = ?, lines_json = ?, trail_json = ?, check_version = ?, timings_json = ?
       WHERE id = ? AND state = 'running'`,
      end.state,
      end.reason,
      text,
      lines === null ? null : JSON.stringify(lines),
      trail === null ? null : JSON.stringify(trail),
      end.checkVersion,
      JSON.stringify(end.timings),
      id
    )
    if (ended.changes === 0) return
    // A trail holds the words its model searched for, the title of each excerpt it read around and the key of each item it looked up:
    // like a text, it names the objects of what they showed.
    for (const { accountId, source, objectId } of text === null && trail === null ? [] : end.objects) {
      db.run(
        "INSERT OR IGNORE INTO answer_object (answer_id, account_id, source, object_id) VALUES (?, ?, ?, ?)",
        id,
        accountId,
        source,
        objectId
      )
    }
    for (const citation of end.citations) {
      db.run(
        "INSERT INTO answer_citation (answer_id, n, chunk_id, source, object_id, event_seq) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        citation.n,
        citation.chunkId,
        citation.source,
        citation.objectId,
        citation.eventSeq
      )
    }
  })
}

/**
 * Whether an object whose excerpts an answer's model was sent is erased, by the rule its end was stored by: an account counts from
 * the moment its removal is asked, before any step of the removal reaches the answer's lines.
 */
export function answerHasErasedObject(db: Db, answerId: string): boolean {
  const sent = db.all<ObjectRef>(
    "SELECT account_id AS accountId, source, object_id AS objectId FROM answer_object WHERE answer_id = ?",
    answerId
  )
  return sent.some((object) => isErased(db, object))
}

/** Whether what an object said is kept no longer: its source deleted it, or its account is removed or on its way out. */
function isErased(db: Db, object: ObjectRef): boolean {
  const account = readAccount(db, object.accountId)
  return account === undefined || account.status === "disconnected" || readHead(db, object)?.op === "tombstone"
}

/**
 * Whether the log received a deletion of an object since an answer was asked. Written anew, or deleted behind a newer version, the
 * object is live again by the answer's end: its newest version does not tell that the one the answer read has lost its content.
 */
function deletedSinceAsked(db: Db, answerId: string, { accountId, source, objectId }: ObjectRef): boolean {
  // At or after the question: of a deletion and a question of one millisecond, nothing says which came first.
  const deletion = db.get(
    `SELECT 1 AS found FROM source_event
     WHERE account_id = ? AND source = ? AND object_id = ? AND op = 'tombstone'
       AND received_at >= (SELECT asked_at FROM answer WHERE id = ?) LIMIT 1`,
    accountId,
    source,
    objectId,
    answerId
  )
  return deletion !== undefined
}

/**
 * Erases what every answer said, and the steps of its deeper search, whose model was sent an excerpt cut from this object or titled
 * after it, or that code composed from its record, and returns their ids. Each answer stays, as the log's row of a deleted object
 * does: its question and its end.
 */
export function eraseAnswersFrom(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  const erased = db.all<{ id: string }>(
    `UPDATE answer SET text = NULL, lines_json = NULL, trail_json = NULL WHERE (text IS NOT NULL OR trail_json IS NOT NULL) AND id IN
       (SELECT answer_id FROM answer_object WHERE account_id = ? AND source = ? AND object_id = ?) RETURNING id`,
    accountId,
    source,
    objectId
  )
  return erased.map(({ id }) => id)
}

/** The ids of the answers that were asked in a meeting, in the order they were asked: they go when the meeting's row does. */
export function answersAskedIn(db: Db, meetingId: string): string[] {
  return db.all<{ id: string }>("SELECT id FROM answer WHERE meeting_id = ? ORDER BY asked_at, id", meetingId).map(({ id }) => id)
}

/**
 * Ends every running answer as failed, with `reason`, and returns how many there were. For a start only: the data folder
 * has one owner, so an answer that runs then was being worked out by a process that died.
 */
export function failRunningAnswers(db: Db, reason: string): number {
  return db.run("UPDATE answer SET state = 'failed', reason = ? WHERE state = 'running'", reason).changes
}

/**
 * Whether an answer was prepared before anyone asked and has not been shown: no client may read it, and none is told anything of
 * it but its id, among the answers an erasure changed.
 */
export function isAnswerHidden(db: Db, id: string): boolean {
  return db.get("SELECT 1 AS found FROM answer WHERE id = ? AND shown_at IS NULL", id) !== undefined
}

/** Notes that a hidden answer is shown, at `at`; false for an answer that is not hidden, an id no row has among them. */
export function showAnswer(db: Db, id: string, at: string): boolean {
  return db.run("UPDATE answer SET shown_at = ? WHERE id = ? AND shown_at IS NULL", at, id).changes === 1
}

/** Erases the answers that were prepared and never shown, of one meeting or of every meeting, and returns their ids. */
export function eraseUnshownAnswers(db: Db, meetingId?: string): string[] {
  const erased = db.all<{ id: string }>(
    "DELETE FROM answer WHERE shown_at IS NULL AND (?1 IS NULL OR meeting_id = ?1) RETURNING id",
    meetingId ?? null
  )
  return erased.map(({ id }) => id)
}

/**
 * Deletes the answers prepared before anyone asked and never shown, in a database of any schema that is about to be migrated,
 * and returns how many there were. A database whose answers have no `shown_at` holds none.
 */
export function deleteUnshownLeftovers(db: Db): number {
  const shownAt = db.get("SELECT 1 AS found FROM pragma_table_info('answer') WHERE name = 'shown_at'")
  if (shownAt === undefined) return 0
  return db.run("DELETE FROM answer WHERE shown_at IS NULL").changes
}

/** The answer with this id, with what it cites and what the user made of it. */
export function readAnswer(db: Db, id: string): StoredAnswer | undefined {
  const row = db.get<AnswerRow>(
    `SELECT a.id, a.meeting_id AS meetingId, a.asked_at AS askedAt, a.trigger, a.question, a.state, a.reason, a.text,
       a.lines_json AS linesJson, a.trail_json AS trailJson, a.prompt_version AS promptVersion, a.check_version AS checkVersion,
       a.timings_json AS timingsJson, f.verdict
     FROM answer a LEFT JOIN answer_feedback f ON f.answer_id = a.id WHERE a.id = ?`,
    id
  )
  if (row === undefined) return undefined
  const citations = db.all<AnswerCitation>(
    `SELECT n, chunk_id AS chunkId, source, object_id AS objectId, event_seq AS eventSeq FROM answer_citation
     WHERE answer_id = ? ORDER BY n`,
    id
  )
  const { timingsJson, linesJson, trailJson, ...answer } = row
  return {
    ...answer,
    lines: linesJson === null ? null : LINES_SCHEMA.parse(JSON.parse(linesJson)),
    trail: trailJson === null ? null : TRAIL_SCHEMA.parse(JSON.parse(trailJson)),
    timings: timingsJson === null ? null : TIMINGS_SCHEMA.parse(JSON.parse(timingsJson)),
    citations
  }
}

/** Stores whether the user found an answer right or wrong; a later verdict replaces the one before it. */
export function saveAnswerVerdict(db: Db, answerId: string, verdict: AnswerVerdict, at: string): void {
  db.run(
    `INSERT INTO answer_feedback (answer_id, verdict, at) VALUES (?, ?, ?)
     ON CONFLICT (answer_id) DO UPDATE SET verdict = excluded.verdict, at = excluded.at`,
    answerId,
    verdict,
    at
  )
}

/** Records that chunks were read for a purpose, a row for each: what was read is on record whether or not it was then used. */
export function recordReads(db: Db, read: { at: string; actor: string; purposeRef: string | null; chunkIds: readonly string[] }): void {
  db.transaction(() => {
    for (const chunkId of read.chunkIds) {
      db.run("INSERT INTO read_audit (at, actor, purpose_ref, chunk_id) VALUES (?, ?, ?, ?)", read.at, read.actor, read.purposeRef, chunkId)
    }
  })
}
