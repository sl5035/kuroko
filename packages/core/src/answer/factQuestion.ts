import { namedKeys } from "../index/keyword"
import type { Predicate } from "../ledger/predicates"

/** The properties of an issue or a pull request that a plain question can ask for, as the fact timeline names them. */
export type AskedPredicate = Exclude<Predicate, "decision">

/** What a plain question asks: one property of the one thing it names by its key. */
export interface FactQuestion {
  /** The key as the question writes it. */
  key: string
  predicate: AskedPredicate
}

const WORD = /[\p{L}\p{N}]+/gu
// Words a question is asked with, which say nothing of what it is about.
const ASKING: ReadonlySet<string> = new Set(
  `a about and are can could currently do does for has have hey in is it its know me now of ok okay on please right s so tell the there
   to today us we what who whose you`.split(/\s+/)
)
// The words that name each property, and the words that only a question for that property is asked with beside them.
const ASKS: Readonly<Record<AskedPredicate, { names: ReadonlySet<string>; beside: ReadonlySet<string> }>> = {
  owner: { names: new Set(["owns", "owner", "assignee"]), beside: new Set() },
  status: { names: new Set(["status", "state"]), beside: new Set() },
  due_date: { names: new Set(["due", "deadline"]), beside: new Set(["when", "by", "date"]) }
}
const PROPERTIES: readonly AskedPredicate[] = ["owner", "status", "due_date"]

/**
 * What a question asks of the record, when it asks nothing else: it names one key, names one property, and every other
 * word of it only asks. Undefined for any other question: a word code cannot place may be what the question is about.
 */
export function factQuestion(question: string): FactQuestion | undefined {
  const keys = namedKeys(question)
  const [key] = keys
  // People write a key in small letters too: the same key written twice is one key.
  if (key === undefined || new Set(keys.map((written) => written.toUpperCase())).size > 1) return undefined
  const rest = keys.reduce((text, written) => text.replaceAll(written, " "), question)
  const words = (rest.match(WORD) ?? []).map((word) => word.toLowerCase())
  const predicate = PROPERTIES.find((asked) => {
    const { names, beside } = ASKS[asked]
    return words.some((word) => names.has(word)) && words.every((word) => names.has(word) || beside.has(word) || ASKING.has(word))
  })
  return predicate === undefined ? undefined : { key, predicate }
}
