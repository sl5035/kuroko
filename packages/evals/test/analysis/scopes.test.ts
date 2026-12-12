import { describe, expect, test } from "vitest"
import { describeConditions, meets, parseComparison, valueOf, type QuestionView } from "../../src/analysis/scopes"
import { question } from "../scoring/support"

function view(given: Partial<QuestionView> & { labels?: QuestionView["question"]["labels"] } = {}): QuestionView {
  const { labels = {}, ...rest } = given
  return { question: question("q", { kind: "changed", labels }), primary: false, newestShown: null, ...rest }
}

describe("a comparison as the command line names it", () => {
  test("is two versions, over every question", () => {
    expect(parseComparison("timeline,rag")).toEqual({ name: "timeline,rag", first: "timeline", second: "rag", conditions: [] })
  })

  test("takes conditions each after an @: the primary questions, a slice's value, or any value but one", () => {
    expect(parseComparison("timeline,rag-history@primary@lookAlike!=none@staleContainer=true")).toEqual({
      name: "timeline,rag-history@primary@lookAlike!=none@staleContainer=true",
      first: "timeline",
      second: "rag-history",
      conditions: ["primary", { key: "lookAlike", value: "none", equal: false }, { key: "staleContainer", value: "true", equal: true }]
    })
  })

  test.each([
    "timeline",
    "timeline,rag,rag-history",
    "timeline,timeline",
    "timeline,nope",
    "timeline,rag@",
    "timeline,rag@=x",
    "timeline,rag@kind"
  ])("is not understood as %j", (text) => {
    expect(parseComparison(text)).toBeUndefined()
  })

  test("is described by its conditions, or as over all questions", () => {
    expect(describeConditions([])).toBe("all questions")
    expect(describeConditions(["primary", { key: "lookAlike", value: "none", equal: false }])).toBe("primary, lookAlike!=none")
  })
})

describe("the value of a slice for a question", () => {
  test("is a label's value as text, and none where the label is null or missing", () => {
    const labelled = view({ labels: { staleContainer: true, changes: 3, lookAlike: "echo", lastChangePlace: null } })

    expect(["staleContainer", "changes", "lookAlike", "lastChangePlace", "missing"].map((key) => valueOf(labelled, key))).toEqual([
      "true",
      "3",
      "echo",
      "none",
      "none"
    ])
  })

  test("is the question's kind, and yes, no or none for whether the newest statement was shown", () => {
    expect(valueOf(view(), "kind")).toBe("changed")
    expect([true, false, null].map((newestShown) => valueOf(view({ newestShown }), "newestShown"))).toEqual(["yes", "no", "none"])
  })
})

describe("whether a question meets the conditions", () => {
  test("holds when every condition does", () => {
    const echo = view({ primary: true, labels: { lookAlike: "echo" } })
    const none = view({ primary: true, labels: { lookAlike: null } })
    const lookAlike = { key: "lookAlike", value: "none", equal: false }

    expect([echo, none].map((one) => meets(one, ["primary", lookAlike]))).toEqual([true, false])
    expect(meets(view({ labels: { lookAlike: "echo" } }), ["primary", lookAlike])).toBe(false)
    expect(meets(none, [{ key: "lookAlike", value: "none", equal: true }])).toBe(true)
    expect(meets(none, [])).toBe(true)
  })
})
