import { VERSIONS, type Question, type Version } from "../scoring/files"

/** A question with what the analysis knows of it besides its gold: whether it is primary, and whether its newest evidence was shown. */
export interface QuestionView {
  question: Question
  primary: boolean
  /** Whether the newest statement of the gold answer was among the excerpts shown; null where that cannot be told. */
  newestShown: boolean | null
}

/** A condition on the questions a comparison is made over: the primary ones, or those whose value of a slice is or is not one. */
export type Condition = "primary" | { key: string; value: string; equal: boolean }

/** Two versions set against each other over the questions that meet every condition. */
export interface ComparisonSpec {
  /** The comparison as the command line names it, in one written form: `first,second`, then `@` and each condition. */
  name: string
  first: Version
  second: Version
  conditions: Condition[]
}

/** The slice that says whether the newest statement of a question's gold answer was among the excerpts its versions were shown. */
export const NEWEST_SHOWN = "newestShown"
/** The slice of a question's kind. */
export const KIND = "kind"
/** The value of a slice that does not apply to a question, as a label that is null or missing. */
export const NO_VALUE = "none"

const PRIMARY = "primary"
const CONDITION = /^([A-Za-z][\w-]*)(!?=)(.+)$/

/** The value of one slice for a question, as text: a label's value, the question's kind, or yes or no for the newest statement. */
export function valueOf({ question, newestShown }: QuestionView, key: string): string {
  if (key === KIND) return question.kind
  if (key === NEWEST_SHOWN) return newestShown === null ? NO_VALUE : newestShown ? "yes" : "no"
  const label = question.labels[key]
  return label === undefined || label === null ? NO_VALUE : String(label)
}

/** Whether a question meets every condition. */
export function meets(view: QuestionView, conditions: readonly Condition[]): boolean {
  return conditions.every((condition) =>
    condition === PRIMARY ? view.primary : (valueOf(view, condition.key) === condition.value) === condition.equal
  )
}

/**
 * Reads a comparison as the command line names it: two versions, `timeline,rag`, then any conditions each after an `@`: `primary`,
 * `<slice>=<value>` or `<slice>!=<value>`, as `timeline,rag@primary@lookAlike!=none`. Undefined when it cannot be read.
 */
export function parseComparison(text: string): ComparisonSpec | undefined {
  const [pair = "", ...written] = text.split("@")
  const versions = pair.split(",")
  const [first, second] = versions
  if (versions.length !== 2 || !isVersion(first) || !isVersion(second) || first === second) return undefined
  const conditions: Condition[] = []
  for (const condition of written) {
    const found = CONDITION.exec(condition)
    if (condition === PRIMARY) conditions.push(PRIMARY)
    else if (found?.[1] !== undefined && found[3] !== undefined)
      conditions.push({ key: found[1], value: found[3], equal: found[2] === "=" })
    else return undefined
  }
  return { name: [pair, ...written].join("@"), first, second, conditions }
}

/** The conditions as words, for a table: `all questions` where there are none. */
export function describeConditions(conditions: readonly Condition[]): string {
  if (conditions.length === 0) return "all questions"
  return conditions
    .map((condition) => (condition === PRIMARY ? PRIMARY : `${condition.key}${condition.equal ? "=" : "!="}${condition.value}`))
    .join(", ")
}

function isVersion(name: string | undefined): name is Version {
  return VERSIONS.some((version) => version === name)
}
