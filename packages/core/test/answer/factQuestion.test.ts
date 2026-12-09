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
    ["Who owns #214?", "owner", "#214"],
    ["what's the state of #214", "status", "#214"],
    // With the rows above, these ask with every word a question is asked with, so none of those words can leave the list unnoticed.
    ["tell me the deadline for ENG-101 please", "due_date", "ENG-101"],
    ["Hey, can you tell us who's the assignee on ENG-101?", "owner", "ENG-101"],
    ["Could you tell me the status of ENG-101?", "status", "ENG-101"],
    ["Okay, so what's the status of ENG-101 currently?", "status", "ENG-101"],
    ["Ok, and what about the owner of ENG-101?", "owner", "ENG-101"],
    ["Does ENG-101 have a due date?", "due_date", "ENG-101"],
    ["Is there a due date to ENG-101?", "due_date", "ENG-101"],
    ["When are we due on ENG-101?", "due_date", "ENG-101"],
    ["ENG-101 has a deadline, what is it?", "due_date", "ENG-101"],
    ["Whose is ENG-101, who's its owner?", "owner", "ENG-101"]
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
    "Who owns ENG-101, the billing migration?",
    "Who owns ENG-101, the billing migration, now?",
    "is ENG-101 done"
  ])("does not take %j, which the whole app's tests ask", (question) => {
    expect(factQuestion(question)).toBeUndefined()
  })

  test.each([
    ["Who owns ENG-101, and why?", "why"],
    ["Who owned ENG-101?", "owned"],
    ["Who owned ENG-101 before Theo?", "owned, before or theo"],
    ["Who was the owner of ENG-101?", "was"],
    ["Who was the owner of ENG-101 in October?", "was or october"],
    ["Who will own ENG-101?", "will or own"],
    ["Does Theo own ENG-101?", "theo or own"],
    ["Who assigned ENG-101?", "assigned"],
    ["What status did ENG-101 have?", "did"],
    ["When did the status of ENG-101 change?", "when, did or change"],
    ["Why is ENG-101 due so late?", "why or late"],
    ["Is the status of ENG-101 wrong?", "wrong"],
    ["When is the status of ENG-101 known?", "when or known"]
  ])("does not take %j, as it cannot place %s", (question) => {
    expect(factQuestion(question)).toBeUndefined()
  })

  test("takes when, by and date as asking words only beside a word for the due date, which none of them is", () => {
    expect(factQuestion("By when is ENG-101 due?")).toEqual({ key: "ENG-101", predicate: "due_date" })
    expect(factQuestion("By when is the owner of ENG-101?")).toBeUndefined()
    expect(factQuestion("What date is the status of ENG-101?")).toBeUndefined()
    expect(factQuestion("When is the status of ENG-101?")).toBeUndefined()
    expect(factQuestion("Who owns ENG-101 by now?")).toBeUndefined()
    expect(factQuestion("When is ENG-101?")).toBeUndefined()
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
