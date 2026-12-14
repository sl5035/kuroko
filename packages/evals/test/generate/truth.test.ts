import { describe, expect, test } from "vitest"
import { heldEarlier } from "../../src/generate/truth"

describe("what held before the value an answer replaced", () => {
  test.each([
    [["a"], []],
    [["a", "b"], []],
    [["a", "b", "c"], ["a"]],
    [
      ["a", "b", "c", "d"],
      ["a", "b"]
    ]
  ])("of %j is %j: every value before the last two, oldest first", (values, earlier) => {
    expect(heldEarlier(values)).toEqual(earlier)
  })

  test.each([
    // The first value came back as the answer: it is no earlier value.
    [["a", "b", "a"], []],
    // The first value came back as the one the answer replaced.
    [["b", "a", "b", "c"], ["a"]],
    // A value that held twice before the last two is listed once, where it first held.
    [
      ["a", "b", "a", "c", "d"],
      ["a", "b"]
    ],
    [["a", "b", "c", "a"], ["b"]]
  ])("of %j is %j: a value that came back is left out where it is the answer or what the answer replaced", (values, earlier) => {
    expect(heldEarlier(values)).toEqual(earlier)
  })
})
