import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ABSTAIN_REASON_SCHEMA, ANSWER_ERROR_SCHEMA, ANSWER_OUTCOMES } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { endInWords, lineMarks, sourceInWords, standingInWords, unconfirmedInWords } from "../src/renderer/lib/answerText"
import { screenQuestion } from "../src/shared/answers"

const REASONS = ABSTAIN_REASON_SCHEMA.options
const ERRORS = ANSWER_ERROR_SCHEMA.options
const STATES = ["retrieving", "generating", ...ANSWER_OUTCOMES] as const

describe("where an answer stands, in a word", () => {
  it("is a word of its own for each thing the core says an answer is doing and each way one can end", () => {
    const words = STATES.map(standingInWords)

    expect(words).toEqual(["Searching…", "Answering…", "Cited", "Partial", "Conflicting", "Not recorded", "Failed", "Cancelled"])
    expect(new Set(words).size).toBe(STATES.length)
  })
})

describe("how an answer ended, beyond the word for it", () => {
  it("is why nothing is recorded, in a sentence of its own for each reason the protocol has", () => {
    const words = REASONS.map((reason) => endInWords({ state: "not_recorded", reason, error: null }))

    expect(new Set(words).size).toBe(REASONS.length)
    for (const sentence of words) expect(sentence).toMatch(/^[A-Z].*\.$/)
    expect(endInWords({ state: "not_recorded", reason: "nothing_found", error: null })).toBe(
      "Nothing in your sources matches the question."
    )
  })

  it("is what failed, in a sentence of its own for each error the protocol has, with what to do next", () => {
    const words = ERRORS.map((error) => endInWords({ state: "failed", reason: null, error }))

    expect(new Set(words).size).toBe(ERRORS.length)
    for (const sentence of words) expect(sentence).toMatch(/^[A-Z].*\.$/)
    expect(endInWords({ state: "failed", reason: null, error: "not_configured" })).toBe(
      "No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings."
    )
  })

  it("says of a conflicting answer that nothing settles it, of a partial one that part was dropped, and nothing of the rest", () => {
    expect(endInWords({ state: "conflicting", reason: null, error: null })).toBe(
      "The sources disagree, and nothing says which of them holds."
    )
    expect(endInWords({ state: "partial", reason: null, error: null })).toBe("Only part of the reply passed its checks.")
    for (const state of ["retrieving", "generating", "cited", "cancelled"] as const) {
      expect(endInWords({ state, reason: null, error: null })).toBeNull()
    }
  })
})

describe("what is drawn of a line and of a source", () => {
  it("marks a line with the number of each source it cites, and with the screen where it rests on that", () => {
    expect(lineMarks({ citations: [1, 3], screenOnly: false })).toBe("[1][3]")
    expect(lineMarks({ citations: [], screenOnly: true })).toBe("[screen]")
    expect(lineMarks({ citations: [], screenOnly: false })).toBe("")
  })

  it("lists a source by its number, with its title where the core told it, and its kind", () => {
    expect(sourceInWords({ n: 1, source: "linear", title: "ENG-101", linked: true })).toBe("[1] ENG-101 · linear")
    expect(sourceInWords({ n: 2, source: "meeting", title: null, linked: null })).toBe("[2] meeting")
  })

  // No core checks what a line claims yet, so every line is unconfirmed: a window says so under them.
  it("says that lines are unconfirmed as long as one of them is", () => {
    expect(unconfirmedInWords([{ confirmed: true }, { confirmed: false }])).toMatch(/^Unconfirmed: /)
    expect(unconfirmedInWords([{ confirmed: true }])).toBeNull()
    expect(unconfirmedInWords([])).toBeNull()
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a message in that list is one a translation can replace.
describe("every one of those texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      ...STATES.map(standingInWords),
      ...REASONS.map((reason) => endInWords({ state: "not_recorded", reason, error: null })),
      ...ERRORS.map((error) => endInWords({ state: "failed", reason: null, error })),
      endInWords({ state: "conflicting", reason: null, error: null }),
      endInWords({ state: "partial", reason: null, error: null }),
      lineMarks({ citations: [], screenOnly: true }),
      unconfirmedInWords([{ confirmed: false }]),
      screenQuestion()
    ]
    for (const text of told) expect(listed).toContain(text)
  })
})
