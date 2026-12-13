import { describe, expect, test } from "vitest"
import { holdsOneValue, isPredicate, predicateRule, PREDICATES, TIERS } from "../../src/ledger/predicates"
import { KurokoError } from "../../src/platform/errors"

// What a name outside the table is refused with, word for word. It is held at both ends, because `toThrow` takes a
// string as a part of the message, and a list that named a fourth predicate would pass.
function refusalOf(name: string): RegExp {
  return new RegExp(`^predicate = ${name} is not one of owner, status, due_date$`)
}

describe("the predicates", () => {
  test("are three, each with the weakest tier that decides it, and the sources where it holds several", () => {
    expect(PREDICATES).toEqual({
      owner: { authoritativeTier: 1, many: ["github"] },
      status: { authoritativeTier: 1, many: [] },
      due_date: { authoritativeTier: 1, many: [] }
    })
  })

  test("the tiers are the user's, 0, and the tracker's, 1", () => {
    expect(TIERS).toEqual({ user: 0, tracker: 1 })
  })

  test("an owner is one at a time on linear, and several at once on github", () => {
    expect(holdsOneValue("owner", "linear")).toBe(true)
    expect(holdsOneValue("owner", "github")).toBe(false)
  })

  test.each(["status", "due_date"])("%s is one at a time on every source", (predicate) => {
    expect(["linear", "github", "slack"].map((source) => holdsOneValue(predicate, source))).toEqual([true, true, true])
  })

  test("a rule is read by the name a row gives, and a name the table does not hold is refused", () => {
    expect(predicateRule("due_date")).toBe(PREDICATES.due_date)
    expect(() => predicateRule("reviewer")).toThrow(refusalOf("reviewer"))
    expect(() => predicateRule("reviewer")).toThrow(KurokoError)
    expect(() => predicateRule("toString")).toThrow(refusalOf("toString"))
    expect(() => holdsOneValue("reviewer", "linear")).toThrow(refusalOf("reviewer"))
  })

  test("a name is one of them only as the table writes it", () => {
    expect(["owner", "status", "due_date"].map((name) => isPredicate(name))).toEqual([true, true, true])
    expect(["reviewer", "", "Owner", "toString", "decision"].map((name) => isPredicate(name))).toEqual([false, false, false, false, false])
  })
})
