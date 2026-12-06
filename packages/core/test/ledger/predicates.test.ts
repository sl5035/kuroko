import { describe, expect, test } from "vitest"
import { holdsOneValue, predicateRule, PREDICATES, TIERS } from "../../src/ledger/predicates"
import { KurokoError } from "../../src/platform/errors"

// What a name outside the table is refused with, word for word. It is held at both ends, because `toThrow` takes a
// string as a part of the message, and a list that named a fifth predicate would pass.
function refusalOf(name: string): RegExp {
  return new RegExp(`^predicate = ${name} is not one of owner, status, due_date, decision$`)
}

describe("the predicates", () => {
  test("are four, each with its kind of value, the weakest tier that decides it, and the sources where it holds several", () => {
    expect(PREDICATES).toEqual({
      owner: { valueKind: "identity", authoritativeTier: 1, many: ["github"] },
      status: { valueKind: "category", authoritativeTier: 1, many: [] },
      due_date: { valueKind: "date", authoritativeTier: 1, many: [] },
      decision: { valueKind: "text", authoritativeTier: 2, many: [] }
    })
  })

  test("the tiers run from the user, 0, to speech, 3", () => {
    expect(TIERS).toEqual({ user: 0, tracker: 1, written: 2, spoken: 3 })
  })

  test("an owner is one at a time on linear and for a topic, and several at once on github", () => {
    expect(holdsOneValue("owner", "linear")).toBe(true)
    expect(holdsOneValue("owner", null)).toBe(true)
    expect(holdsOneValue("owner", "github")).toBe(false)
  })

  test.each(["status", "due_date", "decision"])("%s is one at a time on every source", (predicate) => {
    expect(["linear", "github", "slack", null].map((source) => holdsOneValue(predicate, source))).toEqual([true, true, true, true])
  })

  test("a rule is read by the name a row gives, and a name the table does not hold is refused", () => {
    expect(predicateRule("decision")).toBe(PREDICATES.decision)
    expect(() => predicateRule("reviewer")).toThrow(refusalOf("reviewer"))
    expect(() => predicateRule("reviewer")).toThrow(KurokoError)
    expect(() => predicateRule("toString")).toThrow(refusalOf("toString"))
    expect(() => holdsOneValue("reviewer", "linear")).toThrow(refusalOf("reviewer"))
    expect(() => holdsOneValue("reviewer", null)).toThrow(refusalOf("reviewer"))
  })
})
