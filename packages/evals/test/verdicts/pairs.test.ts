import { DECISION_VERDICTS, type DecisionVerdict, METHODS } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import { LABELLED_PAIRS, type LabelledPair } from "../../src/verdicts/pairs"

// What the method takes as a line: one line, which none of these break.
const BREAKS = /[\n\r\f\v\u2028\u2029]/
const MOST_LINE_CHARS = 2_000
// The fewest pairs of each gold verdict: enough to show a gross failure of each.
const FEWEST: Record<DecisionVerdict, number> = { supersedes: 18, same: 7, compatible: 8, scoped: 6, conflicts: 6 }
const FEWEST_PAIRS = 45

function isRealDay(day: string): boolean {
  const time = Date.parse(`${day}T00:00:00.000Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day
}

describe("the labelled pairs", () => {
  test("write each side's line on one line of at most 2,000 characters", () => {
    const sides = LABELLED_PAIRS.flatMap(({ id, params }) => [
      { at: `${id} older`, line: params.older.line },
      { at: `${id} newer`, line: params.newer.line }
    ])

    expect(sides.filter(({ line }) => BREAKS.test(line)).map(({ at }) => at)).toEqual([])
    expect(sides.filter(({ line }) => line.length > MOST_LINE_CHARS).map(({ at }) => at)).toEqual([])
  })

  test("date each side on a real day, the older never after the newer", () => {
    const unreal = LABELLED_PAIRS.filter(({ params }) => !isRealDay(params.older.day) || !isRealDay(params.newer.day))
    const backwards = LABELLED_PAIRS.filter(({ params }) => params.older.day > params.newer.day)

    expect(unreal.map(({ id }) => id)).toEqual([])
    expect(backwards.map(({ id }) => id)).toEqual([])
  })

  test("each have an id of their own", () => {
    const ids = LABELLED_PAIRS.map(({ id }) => id)

    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([])
  })

  test("are each a call that dev.judgeDecisions takes", () => {
    const refused = LABELLED_PAIRS.filter(({ params }) => !METHODS["dev.judgeDecisions"].params.safeParse(params).success)

    expect(refused.map(({ id }) => id)).toEqual([])
  })

  test("hold at least 45 pairs, and of each gold verdict at least as many as show a gross failure of it", () => {
    const counts = Object.fromEntries(
      DECISION_VERDICTS.map((verdict) => [verdict, LABELLED_PAIRS.filter(({ gold }) => gold === verdict).length])
    )

    expect(LABELLED_PAIRS.length).toBeGreaterThanOrEqual(FEWEST_PAIRS)
    for (const verdict of DECISION_VERDICTS) expect(counts[verdict], verdict).toBeGreaterThanOrEqual(FEWEST[verdict])
  })

  test("are a list that whoever imports it cannot change", () => {
    expectTypeOf(LABELLED_PAIRS).toEqualTypeOf<readonly LabelledPair[]>()
  })
})
