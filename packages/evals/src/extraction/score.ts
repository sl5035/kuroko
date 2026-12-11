import type { MethodResult } from "@kuroko/protocol"
import type { GoldStatement, LabelledUnit } from "./labelled"

/** The precision on the labelled units at or above which extraction stays on its model; below it, the role moves up a tier. */
export const PRECISION_FLOOR = 0.9

export interface ExtractionScore {
  units: number
  passed: number
  correct: number
  gold: number
  found: number
  /** correct / passed; null when nothing passed. */
  precision: number | null
  /** found / gold; null when there is no gold. */
  recall: number | null
}

/** A statement that passed every check made in code, as `dev.extractUnit` tells it. */
export type PassedStatement = Extract<MethodResult<"dev.extractUnit">, { outcome: "read" }>["passed"][number]

/**
 * The score of readings of labelled units. A passed statement is correct where a gold statement of its unit has its line,
 * predicate, subject and value, and each gold statement is found by one passed statement at most.
 */
export function scoreExtraction(read: readonly { unit: LabelledUnit; passed: readonly PassedStatement[] }[]): ExtractionScore {
  const passed = read.reduce((total, reading) => total + reading.passed.length, 0)
  const gold = read.reduce((total, { unit }) => total + unit.gold.length, 0)
  const correct = read.reduce((total, { unit, passed: statements }) => total + pairsOf(unit.gold, statements), 0)
  const precision = passed === 0 ? null : correct / passed
  return { units: read.length, passed, correct, gold, found: correct, precision, recall: gold === 0 ? null : correct / gold }
}

/** Whether the model stays: precision at or above the floor. */
export function staysOnModel(score: ExtractionScore): boolean {
  return score.precision !== null && score.precision >= PRECISION_FLOOR
}

/**
 * The most pairs of a passed statement and a gold statement it says, each in one pair at most: a statement said twice counts
 * once, and a sentence that holds two decisions of its line cannot take the one a later statement alone says.
 */
function pairsOf(gold: readonly GoldStatement[], passed: readonly PassedStatement[]): number {
  const finder: (number | undefined)[] = gold.map(() => undefined)
  const pair = (statement: number, tried: Set<number>): boolean =>
    gold.some((each, index) => {
      const said = passed[statement]
      if (tried.has(index) || said === undefined || !says(said, each)) return false
      tried.add(index)
      const before = finder[index]
      if (before !== undefined && !pair(before, tried)) return false
      finder[index] = statement
      return true
    })
  return passed.filter((_, statement) => pair(statement, new Set())).length
}

function says(statement: PassedStatement, gold: GoldStatement): boolean {
  if (statement.line !== gold.line || statement.predicate !== gold.predicate || statement.subject !== gold.subject) return false
  // A decision's sentence is the model's own words: it says the gold where the number, day or choice stands in it as words.
  return gold.predicate === "decision" ? standsIn(statement.value, gold.value) : statement.value === gold.value
}

// A number stands only whole: never with a point, a comma, a colon, a slash or a hyphen joining it to another digit.
function standsIn(sentence: string, words: string): boolean {
  const literal = words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  return new RegExp(`(?<![\\p{L}\\p{N}])(?<!\\p{N}[.,:/-])${literal}(?![\\p{L}\\p{N}])(?![.,:/-]\\p{N})`, "iu").test(sentence)
}
