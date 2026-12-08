import { describe, expect, test } from "vitest"
import { factQuestion } from "../../src/answer/factQuestion"

describe("factQuestion", () => {
  test.each([
    ["Who owns ENG-101?", "owner", "ENG-101"],
    ["who is the owner of ENG-101", "owner", "ENG-101"],
    ["Who's the assignee for ENG-101 right now?", "owner", "ENG-101"],
    ["Do we know who owns ENG-101 now?", "owner", "ENG-101"],
    ["ENG-101 owner", "owner", "ENG-101"],
    ["What is the status of ENG-101?", "status", "ENG-101"],
    ["What’s the state of ENG-101 today", "status", "ENG-101"],
    ["What state is ENG-101 in?", "status", "ENG-101"],
    ["status ENG-101", "status", "ENG-101"],
    ["When is ENG-101 due?", "due_date", "ENG-101"],
    ["What is the due date of ENG-101?", "due_date", "ENG-101"],
    ["what's the deadline for ENG-101", "due_date", "ENG-101"],
    ["Is ENG-101 due?", "due_date", "ENG-101"],
    ["Who owns #214?", "owner", "#214"]
  ] as const)("takes %j as asking the %s of %s", (question, predicate, key) => {
    expect(factQuestion(question)).toEqual({ key, predicate })
  })

  test("hands the key back as the question writes it, in small letters too", () => {
    expect(factQuestion("who owns eng-101")).toEqual({ key: "eng-101", predicate: "owner" })
  })

  test("takes a key written twice, once in capitals and once in small letters, as one key", () => {
    expect(factQuestion("ENG-101: who owns eng-101?")).toEqual({ key: "ENG-101", predicate: "owner" })
  })

  test.each([
    ["Who owns the billing migration?", "it names no key"],
    ["who owns it", "it names no key"],
    ["Who owns ENG-101 and ENG-102?", "it names two keys"],
    ["What is the status of ENG-101 and #214?", "it names two keys"],
    ["ENG-101?", "it names no property"],
    ["What is ENG-101 about?", "it names no property"],
    ["Who owns ENG-101 and what is its status?", "it names two properties"],
    ["What are the owner and the due date of ENG-101?", "it names two properties"]
  ])("does not take %j: %s", (question) => {
    expect(factQuestion(question)).toBeUndefined()
  })

  test.each([
    // The whole app's tests ask these three, letter for letter, and wait for the line a model writes.
    ["Who owns ENG-101, the billing migration?", "billing"],
    ["Who owns ENG-101, the billing migration, now?", "billing"],
    ["is ENG-101 done", "done"],
    ["Who owns ENG-101, and why?", "why"],
    ["Who owned ENG-101?", "owned"],
    ["Who owned ENG-101 before Theo?", "before"],
    ["Who was the owner of ENG-101 in October?", "was"],
    ["Who will own ENG-101?", "will"],
    ["Does Theo own ENG-101?", "theo"],
    ["Who assigned ENG-101?", "assigned"],
    ["When did the status of ENG-101 change?", "did"],
    ["Why is ENG-101 due so late?", "why"],
    ["Is the status of ENG-101 wrong?", "wrong"],
    ["When is the status of ENG-101 known?", "when"]
  ])("does not take %j, which holds a word it cannot place: %s", (question) => {
    expect(factQuestion(question)).toBeUndefined()
  })

  test("takes when, by and date as asking words beside a word for the due date, and beside no other", () => {
    expect(factQuestion("By when is ENG-101 due?")).toEqual({ key: "ENG-101", predicate: "due_date" })
    expect(factQuestion("By when is the owner of ENG-101?")).toBeUndefined()
    expect(factQuestion("What date is the status of ENG-101?")).toBeUndefined()
  })

  test("takes a key whole, and none that only stands inside a longer word", () => {
    expect(factQuestion("Who owns XENG-1012?")).toEqual({ key: "XENG-1012", predicate: "owner" })
    expect(factQuestion("Who owns ENG-101-b?")).toBeUndefined()
  })

  test("takes neither the word of a property alone nor the empty text", () => {
    expect(factQuestion("status")).toBeUndefined()
    expect(factQuestion("")).toBeUndefined()
  })
})
