import { describe, expect, test } from "vitest"
import { type GoldStatement, labelledUnits, type LabelledUnit } from "../../src/extraction/labelled"
import { type ExtractionScore, type PassedStatement, PRECISION_FLOOR, scoreExtraction, staysOnModel } from "../../src/extraction/score"

/** A unit written for the test, whose gold is Sam as ENG-104's owner on each of so many lines. */
function ownersOn(id: string, lines: number): LabelledUnit {
  const gold = Array.from({ length: lines }, (_, index): GoldStatement => {
    return { line: index + 1, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" }
  })
  return { id, holds: { source: "slack", objectId: `message:C01/${id}` }, gold, tempts: [] }
}

/** A gold statement as a reading tells it once it passed the checks. */
function passedAs({ line, predicate, subject, value }: GoldStatement): PassedStatement {
  return { line, speechAct: "states", subject, predicate, value }
}

/** A unit's reading in which its first so many gold statements passed, and then so many statements that no gold says. */
function reading(unit: LabelledUnit, correct: number, wrong: number): { unit: LabelledUnit; passed: PassedStatement[] } {
  const said = unit.gold.slice(0, correct).map(passedAs)
  const wrongly = Array.from({ length: wrong }, (_, index): PassedStatement => {
    return { line: index + 1, speechAct: "states", subject: "ENG-104", predicate: "owner", value: "Theo Brandt" }
  })
  return { unit, passed: [...said, ...wrongly] }
}

function decisionOn(line: number, value: string): GoldStatement {
  return { line, predicate: "decision", subject: null, value }
}

function decided(line: number, sentence: string): PassedStatement {
  return { line, speechAct: "decides", subject: null, predicate: "decision", value: sentence }
}

function unitOf(gold: GoldStatement[]): LabelledUnit {
  return { id: "thread", holds: { source: "slack", objectId: "message:C01/1793196000.000000" }, gold, tempts: [] }
}

describe("the score of a reading of the labelled units", () => {
  test("is each number as counted by hand, over units read with statements correct, wrong and missing", () => {
    const score = scoreExtraction([
      reading(ownersOn("first", 4), 3, 1),
      reading(ownersOn("second", 2), 0, 2),
      reading(ownersOn("third", 3), 3, 0)
    ])

    expect(score).toEqual<ExtractionScore>({ units: 3, passed: 9, correct: 6, gold: 9, found: 6, precision: 6 / 9, recall: 6 / 9 })
  })

  test("keeps the model at 0.9 and moves it below, the floor as the number it is", () => {
    const nineOfTen = scoreExtraction([reading(ownersOn("ten", 10), 9, 1)])
    const eightOfNine = scoreExtraction([reading(ownersOn("nine", 9), 8, 1)])
    const fortyFiveOfFifty = scoreExtraction(
      [10, 9, 9, 9, 8].map((correct, index) => reading(ownersOn(`unit-${index}`, 10), correct, 10 - correct))
    )

    expect(PRECISION_FLOOR).toBe(0.9)
    expect([nineOfTen.correct, nineOfTen.passed, nineOfTen.precision]).toEqual([9, 10, 0.9])
    expect(staysOnModel(nineOfTen)).toBe(true)
    expect([eightOfNine.correct, eightOfNine.passed, eightOfNine.precision]).toEqual([8, 9, 8 / 9])
    expect(eightOfNine.precision).toBeLessThan(0.89)
    expect(staysOnModel(eightOfNine)).toBe(false)
    expect([fortyFiveOfFifty.correct, fortyFiveOfFifty.passed, fortyFiveOfFifty.precision]).toEqual([45, 50, 0.9])
    expect(staysOnModel(fortyFiveOfFifty)).toBe(true)
  })

  test("has no precision when nothing passed, and then does not keep the model; no recall where there is no gold", () => {
    const nothingPassed = scoreExtraction([reading(ownersOn("quiet", 3), 0, 0)])
    const nothingAtAll = scoreExtraction([{ unit: unitOf([]), passed: [] }])
    const noUnits = scoreExtraction([])

    expect(nothingPassed).toEqual<ExtractionScore>({ units: 1, passed: 0, correct: 0, gold: 3, found: 0, precision: null, recall: 0 })
    expect(staysOnModel(nothingPassed)).toBe(false)
    expect(nothingAtAll).toEqual<ExtractionScore>({ units: 1, passed: 0, correct: 0, gold: 0, found: 0, precision: null, recall: null })
    expect(staysOnModel(nothingAtAll)).toBe(false)
    expect(noUnits).toEqual<ExtractionScore>({ units: 0, passed: 0, correct: 0, gold: 0, found: 0, precision: null, recall: null })
    expect(staysOnModel({ ...nothingPassed, recall: 1 })).toBe(false)
  })

  test("counts a statement said twice once, as correct and as found", () => {
    const unit = ownersOn("twice", 1)
    const [owner] = unit.gold
    if (owner === undefined) throw new Error("the unit has no gold statement")

    const score = scoreExtraction([{ unit, passed: [passedAs(owner), passedAs(owner)] }])

    expect(score).toEqual<ExtractionScore>({ units: 1, passed: 2, correct: 1, gold: 1, found: 1, precision: 0.5, recall: 1 })
  })

  test("matches a decision by its number, a day or a choice standing as words in the sentence, in any case", () => {
    const unit = unitOf([decisionOn(5, "3"), decisionOn(6, "two weeks")])
    const correctOf = (passed: PassedStatement) => scoreExtraction([{ unit, passed: [passed] }]).correct

    expect(correctOf(decided(5, "Cap webhook retries at 3."))).toBe(1)
    expect(correctOf(decided(5, "3 retries at most, then the event is dropped."))).toBe(1)
    expect(correctOf(decided(6, "Dual-write runs for Two Weeks before reads switch."))).toBe(1)
    expect(correctOf(decided(5, "Cap webhook retries at 30."))).toBe(0)
    expect(correctOf(decided(5, "Cap webhook retries at 13."))).toBe(0)
    expect(correctOf(decided(5, "Retries wait 3.5 seconds."))).toBe(0)
    expect(correctOf(decided(5, "Retries stop at 2.3"))).toBe(0)
    expect(correctOf(decided(5, "Retries stop on 11/3"))).toBe(0)
    expect(correctOf(decided(5, "Retries stop at 3,000 events."))).toBe(0)
    expect(correctOf(decided(5, "Retries are capped at three."))).toBe(0)
    expect(correctOf(decided(6, "Dual-write runs for two more weeks."))).toBe(0)
    expect(correctOf(decided(6, "Cap webhook retries at 3."))).toBe(0)
  })

  test("matches an owner by name, a status by category and a day as they are, only on the gold's line, subject and predicate", () => {
    const gold: GoldStatement[] = [
      { line: 1, predicate: "owner", subject: "ENG-104", value: "Sam Whitlock" },
      { line: 2, predicate: "status", subject: "ENG-104", value: "started" },
      { line: 3, predicate: "due_date", subject: "ENG-104", value: "2026-11-20" }
    ]
    const unit = unitOf(gold)
    const correctOf = (passed: PassedStatement) => scoreExtraction([{ unit, passed: [passed] }]).correct
    const said = (line: number, predicate: PassedStatement["predicate"], value: string, subject: string | null = "ENG-104") => {
      return { line, speechAct: "states", subject, predicate, value } as const
    }

    expect(gold.map((statement) => correctOf(passedAs(statement)))).toEqual([1, 1, 1])
    expect(correctOf({ ...said(1, "owner", "Sam Whitlock"), speechAct: "reports" })).toBe(1)
    expect(correctOf(said(1, "owner", "Sam"))).toBe(0)
    expect(correctOf(said(1, "owner", "sam whitlock"))).toBe(0)
    expect(correctOf(said(2, "status", "In Review"))).toBe(0)
    expect(correctOf(said(2, "status", "done"))).toBe(0)
    expect(correctOf(said(3, "due_date", "2026-11-21"))).toBe(0)
    expect(correctOf(said(2, "owner", "Sam Whitlock"))).toBe(0)
    expect(correctOf(said(1, "owner", "Sam Whitlock", "ENG-105"))).toBe(0)
    expect(correctOf(said(1, "owner", "Sam Whitlock", null))).toBe(0)
    expect(correctOf(said(1, "decision", "Sam Whitlock"))).toBe(0)
    expect(correctOf(said(3, "decision", "2026-11-20", null))).toBe(0)
  })

  test("finds as many gold statements as it can, whatever order the statements passed in", () => {
    const unit = unitOf([decisionOn(7, "5"), decisionOn(7, "30 seconds")])
    const both = decided(7, "Webhook retries are capped at 5, 30 seconds apart.")
    const one = decided(7, "Webhook retries are capped at 5.")

    for (const passed of [
      [both, one],
      [one, both]
    ]) {
      expect(scoreExtraction([{ unit, passed }])).toEqual<ExtractionScore>({
        units: 1,
        passed: 2,
        correct: 2,
        gold: 2,
        found: 2,
        precision: 1,
        recall: 1
      })
    }
    expect(scoreExtraction([{ unit, passed: [both] }])).toMatchObject({ correct: 1, found: 1 })
  })

  test("matches a statement only with the gold of its own unit", () => {
    const [first, second] = [ownersOn("first", 1), unitOf([decisionOn(1, "3")])]

    const score = scoreExtraction([
      { unit: first, passed: [decided(1, "Cap webhook retries at 3.")] },
      { unit: second, passed: first.gold.map(passedAs) }
    ])

    expect(score).toMatchObject({ passed: 2, correct: 0, gold: 2, found: 0 })
  })

  test("finds every labelled statement in a reading that says each of them, and passed nothing more", () => {
    const units = labelledUnits()

    const score = scoreExtraction(units.map((unit) => ({ unit, passed: unit.gold.map(passedAs) })))

    expect(score.units).toBe(units.length)
    expect([score.correct, score.found]).toEqual([score.gold, score.gold])
    expect([score.precision, score.recall]).toEqual([1, 1])
  })
})
