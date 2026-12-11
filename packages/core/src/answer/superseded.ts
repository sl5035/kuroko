import { statedSubjects, supersededKeys, type SupersededKey } from "../store/facts"
import type { RecordSeams } from "./entityRoute"
import type { SupersededOf, SupersededValue } from "./evidence"
import { RECORD_FIELDS } from "./factLine"
import type { AskedPredicate } from "./factQuestion"

/**
 * Reads what each chunk it is asked of states of an owner, a status or a due date that a later change replaced, once each item the
 * chunk states such a value of is brought up to date, which it does once for all the chunks it is asked of.
 */
export function supersededOf({ db, bringUpToDate }: RecordSeams): SupersededOf {
  const upToDate = new Set<string>()
  return (chunk) => {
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
}

function replacedValue(field: AskedPredicate, { label, object, endedAt, endedBasis }: SupersededKey): SupersededValue {
  // Dated as the record dates the change, so the mark and the record's "until" name the same day.
  return { field, item: label, object, changedOn: endedBasis === "recorded" ? endedAt.slice(0, 10) : null }
}
