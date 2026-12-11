import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { hasEndMark, isCandidate, judgedText, readLine } from "../../../src/live/questions/rules"

const RULES_SOURCE = path.resolve(import.meta.dirname, "../../../src/live/questions/rules.ts")

// Made-up lines of a meeting under two labels: whether a line asks anything, and whether a team's own records could answer
// it. The counts the tests hold are those the rules were first measured at on these lines.

/** Questions shaped as statements: only the question mark says that they ask. */
const DECLARATIVE = [
  "So the release is still planned for Thursday?",
  "Marcus is the owner of the search rewrite?",
  "We already closed ENG-88?",
  "The budget for contractors got approved?"
]
/** Questions a team's records could answer: by a question word, an auxiliary before its subject, an indirect ask or the mark. */
const ANSWERABLE = [
  "Who owns the billing migration?",
  "When is the mobile release going out?",
  "What's the status of ENG-142?",
  "What did we decide about the rate limiter?",
  "Which repo has the ingest worker?",
  "Where did we land on the pricing page copy?",
  "Why did we roll back the auth change last week?",
  "How many customers are on the legacy plan?",
  "Who's on call this week?",
  "What was the due date for the SOC 2 audit?",
  "Is the checkout fix merged yet?",
  "Did Priya finish the load test?",
  "Has anyone reviewed the pull request for the cache layer?",
  "Are we still shipping the dashboard on Friday?",
  "Was the Postgres upgrade approved?",
  "Do we have a ticket for the flaky login test?",
  "Does the new onboarding flow need legal review?",
  "Can we still hit the March deadline for Atlas?",
  "Do we know who is leading the Atlas project now?",
  "Does anyone remember when we promised the export feature to Acme?",
  "I'm wondering who signed off on the schema change.",
  "Remind me what the decision was on SSO pricing.",
  "Can someone tell me where the incident review lives?",
  "Any idea when the vendor contract renews?",
  "I'd like to know whether the migration script was run in staging.",
  "Not sure who has the ball on the data retention policy.",
  "Tell me again which team owns notifications.",
  "Any update on the Stripe webhook bug?",
  ...DECLARATIVE
]
/** Questions no record could answer: about the call itself, a feeling, an opinion or a plan to be made now. */
const UNANSWERABLE = [
  "How's everyone doing today?",
  "Can you all hear me okay?",
  "Can you see my screen?",
  "Does that make sense?",
  "Any questions before we move on?",
  "Should we take a five minute break?",
  "What do you think about switching to trunk-based development?",
  "How was your weekend?",
  "Could you share the link in the chat?",
  "Who wants to go first?",
  "Is it okay if I record this?",
  "Right?",
  "You know what I mean?",
  "Sorry, can you repeat that?",
  "What time works for everyone next week?",
  "Would you mind muting?",
  "Shall we start?",
  "How would you approach the caching problem?"
]
/** Lines that ask nothing, among them some that hold a question word or look like an ask. */
const STATEMENTS = [
  "That's what I meant by the retry logic.",
  "I know when the release is, it's Thursday.",
  "Let me show you how the pipeline works.",
  "We decided to keep the rate limiter at one hundred requests.",
  "Priya owns the billing migration now.",
  "The checkout fix was merged this morning.",
  "I'll follow up with Marcus about the search rewrite.",
  "Which is why we moved the deadline.",
  "So basically the worker retries three times and then gives up.",
  "Whoever picks this up should talk to the platform team.",
  "It depends on what the customer wants.",
  "Okay, sounds good.",
  "Yeah, I think so.",
  "Thanks everyone, talk soon.",
  "Let's move on to the next item.",
  "I was going to say the same thing.",
  "We can check the status of that after the call.",
  "Please update the ticket when you are done.",
  "The question is whether we ship before the holidays.",
  "Do the migration first and then the cleanup.",
  "Is what I was thinking too.",
  "Did it yesterday, it took about an hour.",
  "Can do.",
  "When we get there we will see.",
  "How we handle retries is documented in the runbook.",
  "Who knows.",
  "No idea, honestly.",
  "ENG-142 is blocked on the vendor.",
  "Atlas ships in March.",
  "I have not looked at the pull request yet."
]
/** Questions of what something is or how it works, which general knowledge answers: some of two or three words. */
const GENERAL = [
  "What's Kafka?",
  "What's a monorepo?",
  "Sorry, what is n-point jogging?",
  "What are webhooks?",
  "What is a feature flag, exactly?",
  "How does consistent hashing work?",
  "What does idempotent mean here?"
]
const QUESTIONS = [...ANSWERABLE, ...UNANSWERABLE]

/** A line as a provider that writes no end marks would give it. */
const unmarked = (line: string): string => line.replace(/[?.!]+\s*$/, "")

/** Whether the rules take a line for a question at all: shaped as one, or ending in a question mark. */
function asks(line: string): boolean {
  const { shape, mark } = readLine(line)
  return shape !== "none" || mark
}

/** Whether the rules make a candidate of a line. */
const nominated = (line: string): boolean => isCandidate(readLine(line))

describe("the rules over made-up lines of a meeting", () => {
  test("find every question of the lines with their marks, and none of the other lines", () => {
    expect([QUESTIONS.length, STATEMENTS.length]).toEqual([50, 30])
    expect(QUESTIONS.filter((line) => !asks(line))).toEqual([])
    expect(STATEMENTS.filter(asks)).toEqual([])
  })

  test("without their end marks find 43 of the 50 questions, and still none of the other lines", () => {
    const missed = QUESTIONS.filter((line) => !asks(unmarked(line)))

    expect(missed).toEqual([...DECLARATIVE, "Any questions before we move on?", "Right?", "You know what I mean?"])
    expect(QUESTIONS.length - missed.length).toBe(43)
    expect(STATEMENTS.filter((line) => asks(unmarked(line)))).toEqual([])
  })

  test("make a candidate of each of the 32 lines the records could answer and of none of the other 48, and without marks of 28", () => {
    const others = [...UNANSWERABLE, ...STATEMENTS]

    expect([ANSWERABLE.length, others.length]).toEqual([32, 48])
    expect(ANSWERABLE.filter((line) => !nominated(line))).toEqual([])
    expect(others.filter(nominated)).toEqual([])
    expect(ANSWERABLE.filter((line) => !nominated(unmarked(line)))).toEqual(DECLARATIVE)
    expect(others.filter((line) => nominated(unmarked(line)))).toEqual([])
  })
})

describe("the rules over questions of what something is", () => {
  test("make a candidate of each, the shortest of two words where it ends in a question mark", () => {
    expect(GENERAL.filter((line) => !nominated(line))).toEqual([])
    expect(GENERAL.map((line) => readLine(line).words)).toEqual([2, 3, 4, 3, 6, 5, 5])
  })

  test("without their end marks leave out those of fewer than 4 words: only the mark says that so short a line asks", () => {
    expect(GENERAL.filter((line) => !nominated(unmarked(line)))).toEqual(["What's Kafka?", "What's a monorepo?", "What are webhooks?"])
  })

  test("make no candidate of a short line that asks anything else, or that has no mark: the classifier judges the rest, small talk included", () => {
    expect(["Who owns ENG-102?", "Why not?", "Who's next?", "What?", "What's up"].filter(nominated)).toEqual([])
    expect(["What's that?", "What's up?"].map(nominated)).toEqual([true, true])
  })
})

describe("the rules' expressions", () => {
  test("are the eight the rules were measured with, character for character", () => {
    const source = fs.readFileSync(RULES_SOURCE, "utf8")
    const written = [...source.matchAll(/^const [A-Z_]+ =\s+(\/.+\/[a-z]*)$/gm)].map(([, literal]) => literal)

    expect(written).toHaveLength(8)
    // Many of their alternatives change nothing on the lines above: a change to any of them is measured again, then this hash changes.
    expect(createHash("sha256").update(written.join("\n")).digest("hex")).toBe(
      "19b49a338a4d4b50ae3bf41d1bc6b802b9bc3c4cb45d7deeaee8d4ed9add601e"
    )
  })
})

describe("reading a line", () => {
  test("counts the words after the openers, taken off twice", () => {
    expect(readLine("So, okay, who owns it?").words).toBe(3)
    expect(readLine("So, okay, well, who owns it?").words).toBe(4)
    expect([readLine("Who owns ENG-102 now?").words, nominated("Who owns ENG-102 now?")]).toEqual([4, true])
    expect([readLine("Who owns ENG-102?").words, nominated("Who owns ENG-102?")]).toEqual([3, false])
  })

  test("reads the first letter in either case, and a name after an auxiliary by its capital", () => {
    expect(readLine("Did Priya finish the load test?").shape).toBe("yes_no")
    expect(readLine("did Priya finish the load test?").shape).toBe("yes_no")
    expect(readLine("did priya finish the load test")).toEqual({ words: 6, mark: false, shape: "none", social: false, asksWhatIs: false })
  })

  test("takes a question mark only at the end: a tag question that a statement follows in the same turn makes no candidate", () => {
    const line = readLine("Okay, that's the ledger, right? Moving on to billing now.")

    expect(line).toEqual({ words: 9, mark: false, shape: "none", social: false, asksWhatIs: false })
    expect(isCandidate(line)).toBe(false)
  })

  test.each([
    ["Sorry, can you repeat that last part about the rollout of the search index?", "yes_no", 13],
    ["How's everyone feeling about the search index now that it has slipped again?", "wh", 13],
    ["What do you think about moving the search index to the next quarter?", "wh", 13],
    ["Should we take the rest of the search index work offline after this call?", "yes_no", 14]
  ])("never makes a candidate of a social line, also with a mark and many words: %s", (text, shape, words) => {
    const line = readLine(text)

    expect(line).toEqual({ words, mark: true, shape, social: true, asksWhatIs: false })
    expect([isCandidate(line), isCandidate({ ...line, social: false })]).toEqual([false, true])
  })
})

describe("judging a turn", () => {
  test("joins its texts with one space and keeps the last 60 words: 60 come back whole, and of 61 the first goes", () => {
    const words = Array.from({ length: 61 }, (_value, index) => `word${index + 1}`)

    expect(judgedText([words.slice(0, 30).join(" "), words.slice(30, 60).join(" ")])).toBe(words.slice(0, 60).join(" "))
    expect(judgedText([words.slice(0, 30).join(" "), words.slice(30).join(" ")])).toBe(words.slice(1).join(" "))
    expect(judgedText(["  So who owns\t the", "search\n\nindex  now? "])).toBe("So who owns the search index now?")
  })

  test("tells an end mark: a full stop, a question mark or an exclamation mark at the end, also before blanks, and none within", () => {
    expect(["We merged it.", "Who owns it?", "Ship it!", "Who owns it? \n"].map(hasEndMark)).toEqual([true, true, true, true])
    expect(["the", "2.5 ms"].map(hasEndMark)).toEqual([false, false])
  })
})
