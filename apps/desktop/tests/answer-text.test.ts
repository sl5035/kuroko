import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ABSTAIN_REASON_SCHEMA, ANSWER_ERROR_SCHEMA, ANSWER_OUTCOMES, LEG_STATUS_SCHEMA } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import type { AnswerLine, AnswerView } from "../src/renderer/lib/answerState"
import {
  askerInWords,
  endInWords,
  goneInWords,
  needsKey,
  screenOnlyInWords,
  searchInWords,
  sourceOrigin,
  sourceTitle,
  standingInWords,
  unconfirmedInWords
} from "../src/renderer/lib/answerText"
import { screenQuestion } from "../src/shared/answers"

type Reason = NonNullable<AnswerView["reason"]>
type AnswerError = NonNullable<AnswerView["error"]>
type LegStatus = NonNullable<AnswerView["legs"]>["vector"]

const REASONS = ABSTAIN_REASON_SCHEMA.options
const ERRORS = ANSWER_ERROR_SCHEMA.options
const LEG_STATUSES = LEG_STATUS_SCHEMA.options
const STATES = ["retrieving", "generating", "checking", ...ANSWER_OUTCOMES] as const

const CITING: AnswerLine = {
  n: 1,
  kind: "headline",
  text: "ENG-101 is In Review",
  citations: [1],
  screenOnly: false,
  state: "checking",
  reason: null,
  confirmed: false
}
const OF_THE_SCREEN: AnswerLine = {
  n: 2,
  kind: "bullet",
  text: "The dialog asks for a token",
  citations: [],
  screenOnly: true,
  state: "not_confirmed",
  reason: "unavailable",
  confirmed: false
}

// Written out for each value the protocol's types allow: a value the protocol gains leaves a table short, which the
// compiler refuses, and the lists it exports are held to the same tables below.
const STANDING: Record<AnswerView["state"], string> = {
  retrieving: "Searching…",
  generating: "Writing…",
  checking: "Checking…",
  cited: "Cited",
  partial: "Partial",
  conflicting: "Sources disagree",
  not_recorded: "Not recorded",
  failed: "Failed",
  cancelled: "Stopped"
}
const WHY_NOT_RECORDED: Record<Reason, string> = {
  nothing_found: "Nothing in your sources matches the question.",
  source_stale: "The sources changed while Kuroko was answering, so it did not answer from them. Ask again in a moment.",
  model_said_so: "The model read what was found and said that the answer is not recorded there.",
  needs_deep_search: "The question needs a deeper search, which Kuroko does not have yet.",
  unsupported: "The model's answer did not hold up against its sources, so none of it is shown."
}
const WHAT_FAILED: Record<AnswerError, string> = {
  not_configured: "No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings.",
  rate_limited: "The model's provider is limiting requests. Ask again in a moment.",
  provider_error: "The model's provider failed. Ask again in a moment.",
  internal: "Kuroko's core failed while it worked the answer out. Ask again: if it fails again, its log says more.",
  interrupted: "Kuroko's core stopped before the answer had ended. Ask again."
}
const BY_KEYWORD_ALONE: Record<LegStatus, string | null> = {
  ok: null,
  partial: null,
  off: "Keyword search only: search by meaning is not set up.",
  timed_out: "Keyword search only: search by meaning was too slow this time.",
  failed: "Keyword search only: search by meaning failed this time."
}

/** How an answer ended, as much of it as the words for its end are made of. */
function ended(over: Partial<Parameters<typeof endInWords>[0]>): Parameters<typeof endInWords>[0] {
  return { state: "cited", reason: null, error: null, lines: [CITING], stored: true, ...over }
}

const legs = (vector: LegStatus): NonNullable<AnswerView["legs"]> => ({ exact: "ok", keyword: "ok", vector })

describe("where an answer stands, in a word or two", () => {
  it("is words of its own for each thing the core says an answer is doing and each way one can end", () => {
    expect(Object.keys(STANDING).sort()).toEqual([...STATES].sort())
    for (const state of STATES) expect(standingInWords({ state, error: null })).toBe(STANDING[state])
    expect(new Set(Object.values(STANDING)).size).toBe(STATES.length)
  })

  it("never holds a number: how an answer ended is said in words", () => {
    for (const words of Object.values(STANDING)) expect(words).not.toMatch(/[\d%]/)
  })

  // The core's process went under the answer, which is no failure of the answer's: the words say which it was.
  it("says of an answer that went with its core that it was interrupted, and of every other failure that it failed", () => {
    for (const error of ERRORS) {
      expect(standingInWords({ state: "failed", error })).toBe(error === "interrupted" ? "Interrupted" : "Failed")
    }
  })
})

describe("how an answer ended, beyond the words for it", () => {
  it("is why nothing is recorded, in a sentence of its own for each reason the protocol has", () => {
    expect(Object.keys(WHY_NOT_RECORDED).sort()).toEqual([...REASONS].sort())
    for (const reason of REASONS) {
      expect(endInWords(ended({ state: "not_recorded", reason, lines: [] }))).toBe(WHY_NOT_RECORDED[reason])
    }
    expect(new Set(Object.values(WHY_NOT_RECORDED)).size).toBe(REASONS.length)
  })

  it("is what failed, in a sentence of its own for each error the protocol has, with what to do next", () => {
    expect(Object.keys(WHAT_FAILED).sort()).toEqual([...ERRORS].sort())
    for (const error of ERRORS) expect(endInWords(ended({ state: "failed", error, lines: [] }))).toBe(WHAT_FAILED[error])
    expect(new Set(Object.values(WHAT_FAILED)).size).toBe(ERRORS.length)
    for (const sentence of Object.values(WHAT_FAILED)) expect(sentence).toMatch(/(Ask again|Add a key under Keys in Settings)/)
  })

  it("leads to Keys for an answer that failed for want of a key that works, and for no other failure", () => {
    expect(ERRORS.filter(needsKey)).toEqual(["not_configured"])
  })

  it("says of sources that disagree that nothing settles it, and nothing more of an answer that is cited or was stopped", () => {
    expect(endInWords(ended({ state: "conflicting" }))).toBe("Nothing says which of them holds.")
    expect(endInWords(ended({ state: "cited" }))).toBeNull()
    expect(endInWords(ended({ state: "cancelled", lines: [] }))).toBeNull()
    for (const state of ["retrieving", "generating"] as const) expect(endInWords(ended({ state, lines: [], stored: false }))).toBeNull()
  })

  // An answer is partial when its headline did not pass, and when no line of it rests on a source at all.
  it("says of a partial answer what it lacks: part of the reply, or any source at all", () => {
    expect(endInWords(ended({ state: "partial" }))).toBe("Only part of the reply passed its checks.")
    expect(endInWords(ended({ state: "partial", lines: [CITING, OF_THE_SCREEN] }))).toBe("Only part of the reply passed its checks.")
    expect(endInWords(ended({ state: "partial", lines: [OF_THE_SCREEN] }))).toBe(
      "It rests on your screen alone: no source was checked against it."
    )
  })

  it("says in the place of an answer the core has no more that it went with the meeting it was asked in", () => {
    expect(goneInWords()).toBe("An answer that was here is no longer kept: the meeting it was asked in has been erased.")
  })

  // The core keeps that an answer was given and how it ended, and none of its lines once a source it read is deleted.
  it("says what became of the lines of an answer the core has stored none of, and not while its lines are still to be read", () => {
    const gone = "Its lines are no longer kept: a source it was written from has been deleted."

    for (const state of ["cited", "partial", "conflicting"] as const) {
      expect(endInWords(ended({ state, lines: [] }))).toBe(gone)
      expect(endInWords(ended({ state, lines: [], stored: false }))).not.toBe(gone)
    }
  })
})

describe("whose words an answer's question is", () => {
  it("is the user's for a question that was typed, and what was heard for one the core took from a meeting", () => {
    expect(askerInWords({ heard: false })).toBe("You")
    expect(askerInWords({ heard: true })).toBe("Heard")
  })
})

describe("how an answer's search went", () => {
  it("is said when it went by keyword alone, with why search by meaning took no part, for each way that leg can end", () => {
    expect(Object.keys(BY_KEYWORD_ALONE).sort()).toEqual([...LEG_STATUSES].sort())
    for (const status of LEG_STATUSES) expect(searchInWords({ state: "cited", legs: legs(status) })).toBe(BY_KEYWORD_ALONE[status])
  })

  it("is said of every answer that says something of the sources, nothing found among them", () => {
    for (const state of ["cited", "partial", "conflicting", "not_recorded"] as const) {
      expect(searchInWords({ state, legs: legs("off") })).toBe(BY_KEYWORD_ALONE.off)
    }
  })

  it("is not said of an answer that failed or was stopped, nor where no end told how the search went", () => {
    for (const state of ["failed", "cancelled"] as const) expect(searchInWords({ state, legs: legs("off") })).toBeNull()
    for (const state of STATES) expect(searchInWords({ state, legs: null })).toBeNull()
  })
})

describe("what is drawn of a source", () => {
  // Midday by this Mac's clock, so that the day is the same one in every time zone the tests run in.
  const now = new Date(2026, 10, 5, 12)
  const ts = new Date(2026, 10, 3, 12).toISOString()

  it("is its title, or its kind where the core's store names that alone", () => {
    expect(sourceTitle({ title: "ENG-101", source: "linear" })).toBe("ENG-101")
    expect(sourceTitle({ title: null, source: "linear" })).toBe("linear")
  })

  it("is where it is from and the day it dates from, or where it is from alone while the day is not known", () => {
    expect(sourceOrigin({ source: "linear", ts }, now)).toBe("linear · Tuesday, November 3")
    expect(sourceOrigin({ source: "meeting", ts: new Date(2026, 10, 5, 9).toISOString() }, now)).toBe("meeting · Today")
    expect(sourceOrigin({ source: "linear", ts: null }, now)).toBe("linear")
  })
})

describe("what is said of the lines", () => {
  // No core checks what a line claims yet, so every line is unconfirmed: a window says so under them.
  it("is that they are unconfirmed as long as one of them is", () => {
    expect(unconfirmedInWords([{ confirmed: true }, { confirmed: false }])).toMatch(/^Unconfirmed: /)
    expect(unconfirmedInWords([{ confirmed: true }])).toBeNull()
    expect(unconfirmedInWords([])).toBeNull()
  })

  it("is of a line that rests on the screen alone that nothing was checked against it", () => {
    expect(screenOnlyInWords()).toBe("This line rests on your screen alone: no source was checked against it.")
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a message in that list is one a translation can replace.
describe("every one of those texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      ...Object.values(STANDING),
      "Interrupted",
      ...Object.values(WHY_NOT_RECORDED),
      ...Object.values(WHAT_FAILED),
      ...Object.values(BY_KEYWORD_ALONE).filter((words) => words !== null),
      endInWords(ended({ state: "conflicting" })),
      endInWords(ended({ state: "partial" })),
      endInWords(ended({ state: "partial", lines: [OF_THE_SCREEN] })),
      endInWords(ended({ state: "cited", lines: [] })),
      screenOnlyInWords(),
      unconfirmedInWords([{ confirmed: false }]),
      askerInWords({ heard: false }),
      askerInWords({ heard: true }),
      screenQuestion()
    ]
    for (const text of told) expect(listed).toContain(text)
  })
})
