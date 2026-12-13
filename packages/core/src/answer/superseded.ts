import type { ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import type { ObjectRef } from "../store/events"
import { factEvidence, statedSubjects, subjectFacts, supersededKeys, type SupersededKey } from "../store/facts"
import { chunkDecisions, topicDecisionClaims, type DecisionClaim } from "../store/topics"
import type { RecordSeams } from "./entityRoute"
import type { ReplacedDecision, SupersededOf, SupersededValue } from "./evidence"
import { RECORD_FIELDS } from "./factLine"
import type { AskedPredicate } from "./factQuestion"

/**
 * Reads what each chunk it is asked of states of an owner, a status or a due date that a later change replaced, once each item the
 * chunk states such a value of is brought up to date, which it does once for all the chunks it is asked of; then, unless `decisions` is
 * false, each topic whose decision the chunk states that a later written decision replaced.
 */
export function supersededOf({ db, bringUpToDate }: RecordSeams, decisions = true): SupersededOf {
  const upToDate = new Set<string>()
  const valuesOf = (chunk: ChunkRow): SupersededValue[] => {
    const subjects = statedSubjects(db, chunk, RECORD_FIELDS)
    if (subjects.length === 0) return []
    for (const subjectId of subjects.filter((subject) => !upToDate.has(subject))) {
      bringUpToDate(subjectId)
      upToDate.add(subjectId)
    }
    const rows = supersededKeys(db, chunk, RECORD_FIELDS)
    // The mark names an item's fields in the order its record writes them, where the read sorts them by name, a key's latest end first.
    return [...new Set(rows.map(({ subjectId }) => subjectId))].flatMap((subjectId) =>
      RECORD_FIELDS.flatMap((field) => {
        const row = rows.find((each) => each.subjectId === subjectId && each.predicate === field)
        return row === undefined ? [] : [replacedValue(field, row)]
      })
    )
  }
  return (chunk) => [...valuesOf(chunk), ...(decisions ? replacedDecisions(db, chunk) : [])]
}

function replacedValue(field: AskedPredicate, { label, object, endedAt, endedBasis }: SupersededKey): SupersededValue {
  // Dated as the record dates the change, so the mark and the record's "until" name the same day.
  return { field, item: label, object, changedOn: endedBasis === "recorded" ? endedAt.slice(0, 10) : null }
}

/** A mark for each topic with a decision the chunk states that a later asserted one replaced, dated by the latest such end. */
function replacedDecisions(db: Db, chunk: ChunkRow): ReplacedDecision[] {
  const stated = chunkDecisions(db, chunk)
  return [...new Set(stated.map(({ topicId }) => topicId))].flatMap((topicId): ReplacedDecision[] => {
    const facts = subjectFacts(db, topicId).filter(({ predicate }) => predicate === "decision")
    const states = facts.filter(({ episodeId }) => stated.some((each) => each.topicId === topicId && each.episodeId === episodeId))
    const holding = facts.filter(({ status, validTo }) => status === "asserted" && validTo === null)
    // A chunk that states the decision in force speaks of now, whatever older one it states beside it, as does one whose value holds again.
    if (states.some(({ valueKey }) => holding.some((each) => each.valueKey === valueKey))) return []
    // A proposal or a dispute, all that speech can make, closes nothing: only an asserted decision replaces one.
    const [latest] = states
      .flatMap(({ status, validTo, closedBy }) =>
        status === "asserted" &&
        validTo !== null &&
        closedBy !== null &&
        facts.some((each) => each.episodeId === closedBy && each.status === "asserted")
          ? [{ validTo, closedBy }]
          : []
      )
      .sort((a, b) => compare(b.validTo, a.validTo))
    if (latest === undefined) return []
    const named = labelOf(topicDecisionClaims(db, topicId))
    const replacing = factEvidence(db, latest.closedBy).find(({ role }) => role === "basis")
    if (named === undefined || replacing === undefined) return []
    // Dated as a decision's record dates the replacement, so the mark and the record's "replaced on" name the same day.
    return [{ field: "decision", topic: named.label, objects: eachOnce([named.object, replacing]), changedOn: latest.validTo.slice(0, 10) }]
  })
}

/** A topic's label and the object of the claim it is the question of, as the store reads a label: the earliest claim that kept one. */
function labelOf(claims: readonly DecisionClaim[]): { label: string; object: ObjectRef } | undefined {
  const [first] = claims
    .flatMap(({ question, ...claim }) => (question === null ? [] : [{ ...claim, label: question.question }]))
    .sort((a, b) => compare(a.effectiveFrom, b.effectiveFrom) || compare(a.id, b.id))
  return first === undefined ? undefined : { label: first.label, object: first }
}

function compare(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** The objects, each once, in the order they are first named. */
function eachOnce(objects: readonly ObjectRef[]): ObjectRef[] {
  const once = new Map<string, ObjectRef>()
  for (const { accountId, source, objectId } of objects)
    once.set(JSON.stringify([accountId, source, objectId]), { accountId, source, objectId })
  return [...once.values()]
}
