import { resolveName } from "../store/aliases"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import type { ObjectRef } from "../store/events"
import { subjectFacts, type DatedFact } from "../store/facts"
import { factLine, type FactLine } from "./factLine"
import type { FactQuestion } from "./factQuestion"

/**
 * Brings one subject's facts up to date with the log before they are read. It throws only for a defect or a failure of the
 * store: a version the event's schema refuses is passed over.
 */
export type BringUpToDate = (subjectId: string) => void

export interface RecordSeams {
  db: Db
  bringUpToDate: BringUpToDate
}

/** The one issue or pull request a key names, as its own record stands once its facts are up to date. */
export interface ItemRecord {
  /** The item: every fact here was read from its own versions, and a line of them is cited as its own text. */
  object: ObjectRef
  /** Its key as it is named now. */
  label: string
  /** Its believed stretches, by predicate and within one newest first. */
  facts: DatedFact[]
}

/** What the record says to a plain question, as a line code composed. */
export interface RecordedLine extends FactLine {
  /** The issue or pull request whose own record says it: the line is cited as that object's text, and goes when it does. */
  object: ObjectRef
}

/**
 * The record of the one issue or pull request a key names, read once its facts are brought up to date, so a version or an
 * absence stored a moment ago is read first. Undefined for a key that names nothing, a person, two things or anything else.
 */
export function itemRecord({ db, bringUpToDate }: RecordSeams, key: string): ItemRecord | undefined {
  const matches = resolveName(db, key)
  const [named] = matches
  // A key that names nothing, a person or two things names no one item.
  if (matches.length !== 1 || named?.kind !== "entity" || (named.type !== "issue" && named.type !== "pull_request")) return undefined
  bringUpToDate(named.entityId)
  const subject = readEntity(db, named.entityId)
  if (subject === undefined || subject.accountId === null || subject.source === null || subject.objectId === null) return undefined
  const { accountId, source, objectId, label } = subject
  return { object: { accountId, source, objectId }, label, facts: subjectFacts(db, subject.id) }
}

/**
 * What the fact timeline says to a question about one property of the one issue or pull request its key names, in the item's
 * own words. Undefined wherever it holds no one answer: the search then answers as for any question.
 */
export function recordedLine(seams: RecordSeams, asked: FactQuestion): RecordedLine | undefined {
  const record = itemRecord(seams, asked.key)
  if (record === undefined) return undefined
  const line = factLine(
    record.label,
    asked.predicate,
    record.facts.filter(({ predicate }) => predicate === asked.predicate)
  )
  return line === undefined ? undefined : { object: record.object, ...line }
}
