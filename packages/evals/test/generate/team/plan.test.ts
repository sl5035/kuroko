import { seededRandom } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import { drawFrom } from "../../../src/generate/draw"
import { TEAM_SETS } from "../../../src/generate/team/command"
import { type DecisionPlan, lastDay, planTeam, PROJECTS, type ProjectPlan } from "../../../src/generate/team/plan"
import type { TeamSet } from "../../../src/generate/team/pools"
import { TEAM_THEMES } from "../../../src/generate/team/topics"

// Seeds of neither set: the test set's themes and wording are checked on these, never on the test set's own seeds.
const OTHER_SEEDS = [7, 31, 64, 90]
const CASES: [number, TeamSet][] = [
  ...TEAM_SETS.practice.map((seed): [number, TeamSet] => [seed, "practice"]),
  ...OTHER_SEEDS.map((seed): [number, TeamSet] => [seed, "test"])
]

function plansOf(seed: number, set: TeamSet): ProjectPlan[] {
  return planTeam(drawFrom(seededRandom(seed)), set)
}

function decisionsOf(plans: readonly ProjectPlan[]): DecisionPlan[] {
  return plans.flatMap((plan) => plan.decisions)
}

function tally(values: readonly string[]): Record<string, number> {
  return Object.fromEntries([...new Set(values)].sort().map((value) => [value, values.filter((one) => one === value).length]))
}

describe.each(CASES)("the plan of seed %i, %s", (seed, set) => {
  const plans = plansOf(seed, set)
  const decisions = decisionsOf(plans)
  const changed = decisions.filter((decision) => decision.changes.length > 0)

  test("has six projects of eight decisions, three changed once, two twice, one four times and two never", () => {
    expect(plans).toHaveLength(PROJECTS)
    for (const plan of plans) {
      expect(plan.decisions.map((decision) => decision.changes.length).sort()).toEqual([0, 0, 1, 1, 1, 2, 2, 4])
    }
  })

  test("is the same for the same seed", () => {
    expect(plansOf(seed, set)).toEqual(plans)
  })

  test("takes its projects' themes from its own set only", () => {
    expect(plans.every((plan) => TEAM_THEMES[set].includes(plan.team))).toBe(true)
    expect(new Set(plans.map((plan) => plan.team)).size).toBe(PROJECTS)
  })

  test("gives two projects or more topics of one kind, whose lines look alike to a search", () => {
    const kinds = plans.map((plan) => new Set(plan.decisions.map((decision) => decision.topic.kind)))
    const shared = [...new Set(kinds.flatMap((own) => [...own]))].filter((kind) => kinds.filter((own) => own.has(kind)).length >= 2)
    expect(shared.length).toBeGreaterThan(0)
  })

  test("states a third of the decisions first in chat, a third in a meeting and a third in the document", () => {
    expect(tally(decisions.map((decision) => decision.first.place))).toEqual({ chat: 16, document: 16, meeting: 16 })
  })

  test("makes a third of the last changes in each place, and words a third the same, a third otherwise and a third by reference", () => {
    const last = changed.flatMap((decision) => decision.changes.slice(-1))
    expect(tally(last.map((change) => change.place))).toEqual({ chat: 12, document: 12, meeting: 12 })
    expect(tally(last.map((change) => change.wording))).toEqual({ other: 12, reference: 12, same: 12 })
  })

  test("never changes the document by reference, which has no earlier line to refer to", () => {
    const inDocument = changed.flatMap((decision) => decision.changes).filter((change) => change.place === "document")
    expect(inDocument.length).toBeGreaterThan(0)
    expect(inDocument.every((change) => change.wording !== "reference")).toBe(true)
  })

  test("leaves the document stale after half the changes in talk to a decision it first wrote, and unsaved after the other half", () => {
    const eligible = decisions.filter(
      (decision) => decision.first.place === "document" && decision.changes.at(-1)?.place !== "document" && decision.changes.length > 0
    )
    expect(decisions.filter((decision) => decision.stale !== null)).toEqual(eligible)
    expect(tally(eligible.map((decision) => String(decision.stale)))).toEqual({ false: 4, true: 4 })
    for (const plan of plans) {
      for (const decision of plan.decisions.filter((one) => one.stale !== null)) {
        if (decision.stale === true) {
          expect(decision.resaved).toBeGreaterThan(lastDay(decision))
          expect(decision.resaved).toBeLessThanOrEqual(plan.lastSave)
        } else {
          expect(decision.resaved).toBeUndefined()
          expect(plan.lastSave).toBeLessThan(lastDay(decision))
        }
      }
    }
  })

  test("gives half the decisions one later line after the last change: an echo, a proposal or a narrower case, a sixth each", () => {
    expect(tally(decisions.map((decision) => decision.lookAlike?.kind ?? "none"))).toEqual({ echo: 8, narrower: 8, none: 24, proposal: 8 })
    for (const decision of decisions) {
      const later = decision.lookAlike
      if (later === undefined) continue
      const holding = decision.changes.at(-1)?.value ?? decision.first.value
      expect(later.day).toBeGreaterThan(lastDay(decision))
      expect(later.value).not.toBe(holding)
      if (later.kind === "echo") {
        // An echo repeats the value the last change replaced, so only a changed decision has one.
        expect(decision.changes.length).toBeGreaterThan(0)
        expect(later.value).toBe(decision.changes.at(-2)?.value ?? decision.first.value)
      }
    }
  })

  test("dates every change after the statement before it", () => {
    for (const decision of changed) {
      const days = [decision.first.day, ...decision.changes.map((change) => change.day)]
      expect(days).toEqual([...days].sort((one, other) => one - other))
      expect(new Set(days).size).toBe(days.length)
    }
  })
})
