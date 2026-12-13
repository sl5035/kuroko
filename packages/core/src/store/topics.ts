import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { foldName } from "./aliases"
import type { ChunkRow } from "./chunks"
import type { KeyClaim } from "./claims"
import type { Db } from "./database"
import type { ObjectRef } from "./events"
import { readOnlyAddress } from "./restore"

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

/** How many topics the store holds, each once: an evaluation counts what a workspace's reading founded. */
export function countTopics(db: Db): number {
  return db.get<{ topics: number }>("SELECT count(*) AS topics FROM entity WHERE type = 'topic'")?.topics ?? 0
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

const STORED_DECISION_CLAIM_SCHEMA = z.strictObject({
  id: z.string(),
  topicId: z.string(),
  source: z.string(),
  objectId: z.string(),
  occurredAt: z.string(),
  quoteStart: z.int(),
  quoteEnd: z.int(),
  quote: z.string(),
  speechAct: z.string(),
  tier: z.int()
})

/** A decision claim on a topic as an evaluation reads it: where its words stand in which version of which object, and how they were said. */
export type StoredDecisionClaim = z.infer<typeof STORED_DECISION_CLAIM_SCHEMA>

/**
 * Every decision claim a model read onto a topic that a database file holds, of an account in use, in the order of their ids, read
 * with nothing written beside the file: what an evaluation measures a home's reading by.
 */
export function readDecisionClaims(dbFile: string): StoredDecisionClaim[] {
  const database = new DatabaseSync(readOnlyAddress(dbFile), { readOnly: true })
  try {
    const rows = database
      .prepare(
        `SELECT c.id, c.subject_id AS topicId, c.source, c.object_id AS objectId, e.occurred_at AS occurredAt, c.quote_start AS quoteStart,
           c.quote_end AS quoteEnd, c.value_text AS quote, c.speech_act AS speechAct, c.tier
         FROM claim c JOIN entity t ON t.id = c.subject_id JOIN source_event e ON e.seq = c.event_seq
         WHERE c.predicate = 'decision' AND c.method = 'llm' AND t.type = 'topic' AND c.account_id NOT IN ${BEING_REMOVED}
         ORDER BY c.id`
      )
      .all()
    return rows.map((row) => STORED_DECISION_CLAIM_SCHEMA.parse(row))
  } finally {
    database.close()
  }
}

/** A decision claim a chunk states: its topic, and its words. */
export interface ChunkDecision {
  topicId: string
  quote: string
}

/**
 * The topics whose decision claims were read from one of the chunk's objects at the version the chunk was cut from, with the claim's
 * words inside the chunk's text of that object: each once, in the order of the spans, none of an account on its way out.
 */
export function chunkTopics(db: Db, chunk: Pick<ChunkRow, "accountId" | "source" | "spans" | "text">): string[] {
  return [...new Set(chunkDecisionQuotes(db, chunk).map(({ topicId }) => topicId))]
}

/** The decision claims behind `chunkTopics`, each with its words, in the order of the spans and of where each quote starts. */
export function chunkDecisionQuotes(db: Db, chunk: Pick<ChunkRow, "accountId" | "source" | "spans" | "text">): ChunkDecision[] {
  const read = db.all<{ span: number; subjectId: string; valueText: string }>(
    `SELECT span.key AS span, c.subject_id AS subjectId, c.value_text AS valueText
     FROM json_each(?3) AS span
     CROSS JOIN claim c ON c.account_id = ?1 AND c.source = ?2 AND c.object_id = span.value ->> 'objectId'
       AND c.event_seq = span.value ->> 'eventSeq'
     JOIN entity e ON e.id = c.subject_id
     WHERE c.predicate = 'decision' AND e.type = 'topic' AND ?1 NOT IN ${BEING_REMOVED}
     ORDER BY span.key, c.quote_start, c.id`,
    chunk.accountId,
    chunk.source,
    JSON.stringify(chunk.spans)
  )
  return read.flatMap(({ span, subjectId, valueText }) => {
    const fragment = chunk.spans[span]
    // A span counts from the chunk's text and a quote from its version's, so a claim is held to a fragment by its words alone.
    const stated = fragment !== undefined && chunk.text.slice(fragment.start, fragment.end).includes(valueText)
    return stated ? [{ topicId: subjectId, quote: valueText }] : []
  })
}

/** A decision a chunk states: its topic, and the believed stretch of the topic's decisions that the claim it states supports. */
export interface StatedDecision {
  topicId: string
  episodeId: string
}

/**
 * The decisions the chunk states, each a claim held to the chunk as `chunkTopics` holds one, as the believed stretch of its topic the
 * claim is the basis of or corroborates: each once, in the order of the spans, none of an account on its way out.
 */
export function chunkDecisions(db: Db, chunk: Pick<ChunkRow, "accountId" | "source" | "spans" | "text">): StatedDecision[] {
  const read = db.all<StatedDecision & { span: number; valueText: string }>(
    `SELECT span.key AS span, c.subject_id AS topicId, f.episode_id AS episodeId, c.value_text AS valueText
     FROM json_each(?3) AS span
     CROSS JOIN claim c ON c.account_id = ?1 AND c.source = ?2 AND c.object_id = span.value ->> 'objectId'
       AND c.event_seq = span.value ->> 'eventSeq'
     JOIN entity e ON e.id = c.subject_id
     CROSS JOIN fact_claim link ON link.claim_id = c.id
     CROSS JOIN fact f ON f.id = link.fact_id
     WHERE c.predicate = 'decision' AND e.type = 'topic' AND ?1 NOT IN ${BEING_REMOVED}
       AND link.role IN ('basis', 'corroborates') AND f.retracted_at IS NULL
     ORDER BY span.key, c.quote_start, c.id`,
    chunk.accountId,
    chunk.source,
    JSON.stringify(chunk.spans)
  )
  const stated = new Map<string, StatedDecision>()
  for (const { span, topicId, episodeId, valueText } of read) {
    const fragment = chunk.spans[span]
    if (fragment !== undefined && chunk.text.slice(fragment.start, fragment.end).includes(valueText)) {
      stated.set(episodeId, stated.get(episodeId) ?? { topicId, episodeId })
    }
  }
  return [...stated.values()]
}
