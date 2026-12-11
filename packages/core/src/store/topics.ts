import { foldName } from "./aliases"
import type { KeyClaim } from "./claims"
import type { Db } from "./database"
import type { ObjectRef } from "./events"

/** A topic as a statement founds it. Its row holds no word: its label and names are its claims' questions. */
export interface NewTopic {
  id: string
  createdAt: string
}

/** The question a decision claim was read with, and whether that question names the claim's topic. */
export interface DecisionQuestion {
  claimId: string
  /** On one line, as the model wrote it. */
  question: string
  /** False for a claim filed on a topic of its own while another topic went by its question. */
  names: boolean
}

/** A decision claim as a plan reads it: what the fold reads, where its quote stands, the reading it came from, and its question. */
export interface DecisionClaim extends KeyClaim, ObjectRef {
  subjectId: string
  eventSeq: number
  quoteStart: number
  quoteEnd: number
  derivationId: string
  /** Its question, where one was kept. */
  question: Omit<DecisionQuestion, "claimId"> | null
}

interface DecisionClaimRow extends Omit<DecisionClaim, "question"> {
  question: string | null
  names: number | null
}

const BEING_REMOVED = "(SELECT id FROM source_account WHERE status = 'disconnected')"
const DECISION_CLAIM = `
  SELECT c.id, c.op, c.value_kind AS valueKind, c.value_key AS valueKey, c.value_text AS valueText, c.value_category AS valueCategory,
    c.effective_from AS effectiveFrom, c.tier, c.ordinal, c.account_id AS accountId, c.source, c.object_id AS objectId,
    c.subject_id AS subjectId, c.event_seq AS eventSeq, c.quote_start AS quoteStart, c.quote_end AS quoteEnd,
    c.derivation_id AS derivationId, q.question, q.names
  FROM claim c LEFT JOIN decision_question q ON q.claim_id = c.id`

/** Stores a topic a statement founds; one already there keeps its row and its date. */
export function foundTopic(db: Db, topic: NewTopic): void {
  db.run(
    `INSERT INTO entity (id, type, account_id, source, object_id, label, created_at) VALUES (?, 'topic', NULL, NULL, NULL, '', ?)
     ON CONFLICT (id) DO NOTHING`,
    topic.id,
    topic.createdAt
  )
}

/** Stores the questions decision claims were read with, each beside its claim, which must be stored. */
export function keepQuestions(db: Db, questions: readonly DecisionQuestion[]): void {
  for (const { claimId, question, names } of questions) {
    db.run(
      "INSERT INTO decision_question (claim_id, question, question_norm, names) VALUES (?, ?, ?, ?)",
      claimId,
      question,
      foldName(question),
      names ? 1 : 0
    )
  }
}

/** Every decision claim about a topic, of an account in use, in no order. */
export function topicDecisionClaims(db: Db, topicId: string): DecisionClaim[] {
  return db
    .all<DecisionClaimRow>(
      `${DECISION_CLAIM} WHERE c.subject_id = ? AND c.predicate = 'decision' AND c.account_id NOT IN ${BEING_REMOVED}`,
      topicId
    )
    .map(asDecisionClaim)
}

/** Every decision claim read from an object, of any reading, of an account in use, in no order. */
export function objectDecisionClaims(db: Db, { accountId, source, objectId }: ObjectRef): DecisionClaim[] {
  return db
    .all<DecisionClaimRow>(
      `${DECISION_CLAIM}
       WHERE c.account_id = ? AND c.source = ? AND c.object_id = ? AND c.predicate = 'decision' AND c.account_id NOT IN ${BEING_REMOVED}`,
      accountId,
      source,
      objectId
    )
    .map(asDecisionClaim)
}

function asDecisionClaim({ question, names, ...claim }: DecisionClaimRow): DecisionClaim {
  return { ...claim, question: question === null ? null : { question, names: names === 1 } }
}
