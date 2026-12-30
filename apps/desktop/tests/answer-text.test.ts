import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  ABSTAIN_REASON_SCHEMA,
  ANSWER_ERROR_SCHEMA,
  ANSWER_LINE_REASONS,
  ANSWER_LINE_STATES,
  ANSWER_OUTCOMES,
  LEG_STATUS_SCHEMA,
  TRAIL_TOOLS,
  VISIBILITY_SCHEMA
} from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import type { AnswerLine, AnswerSource, AnswerView } from "../src/renderer/lib/answerState"
import {
  askerInWords,
  checkInWords,
  checkReasonInWords,
  codePlace,
  endInWords,
  generalInWords,
  goneInWords,
  heardInWords,
  labelledLine,
  needsKey,
  notConfirmedInWords,
  screenOnlyInWords,
  searchInWords,
  sourceOrigin,
  sourceTitle,
  standingInWords,
  trailStepInWords,
  visibilityInWords
} from "../src/renderer/lib/answerText"
import { screenQuestion } from "../src/shared/answers"
import { interfaceSource } from "./shellSource"

type Reason = NonNullable<AnswerView["reason"]>
type AnswerError = NonNullable<AnswerView["error"]>
type LegStatus = NonNullable<AnswerView["legs"]>["vector"]
type LineState = AnswerLine["state"]
type LineReason = NonNullable<AnswerLine["reason"]>
type TrailStep = AnswerView["trail"][number]
type Visibility = NonNullable<AnswerSource["visibility"]>

const REASONS = ABSTAIN_REASON_SCHEMA.options
const ERRORS = ANSWER_ERROR_SCHEMA.options
const LEG_STATUSES = LEG_STATUS_SCHEMA.options
const STATES = ["retrieving", "generating", "following_up", "checking", ...ANSWER_OUTCOMES] as const

const CITING: AnswerLine = {
  n: 1,
  kind: "headline",
  text: "ENG-101 is In Review",
  citations: [1],
  screenOnly: false,
  general: false,
  meeting: false,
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
  general: false,
  meeting: false,
  state: "not_confirmed",
  reason: "unavailable",
  confirmed: false
}
const OF_GENERAL_KNOWLEDGE: AnswerLine = {
  n: 1,
  kind: "headline",
  text: "N-point jogging teaches a robot where its tool's tip is",
  citations: [],
  screenOnly: false,
  general: true,
  meeting: false,
  state: "not_confirmed",
  reason: "unavailable",
  confirmed: false
}
const OF_THE_MEETING: AnswerLine = {
  ...OF_GENERAL_KNOWLEDGE,
  n: 2,
  kind: "bullet",
  text: "Ravi tried it on the arm",
  general: false,
  meeting: true
}
const WITHDRAWN: AnswerLine = {
  n: 3,
  kind: "bullet",
  text: "",
  citations: [],
  screenOnly: false,
  general: false,
  meeting: false,
  state: "withdrawn",
  reason: "contradicted",
  confirmed: false
}

// Written out for each value the protocol's types allow: a value the protocol gains leaves a table short, which the
// compiler refuses, and the lists it exports are held to the same tables below.
const STANDING: Record<AnswerView["state"], string> = {
  retrieving: "Searching…",
  generating: "Writing…",
  following_up: "Searching further…",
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
  needs_deep_search:
    "The question needs a deeper search, which was not started: Kuroko runs one at a time, at most 20 a day, none for a suggestion or a question about your screen, and none while the cap on what it spends by itself holds that work.",
  unsupported: "The model's answer did not hold up against its sources, so none of it is shown.",
  deep_unavailable:
    "The question needs a deeper search, which Kuroko can run only on an OpenAI model for Deep answers, with an OpenAI key, so far.",
  limit_reached: "The deeper search reached its limit before it found an answer.",
  not_in_code: "Neither your sources nor the code of your repositories answers the question."
}
const WHAT_FAILED: Record<AnswerError, string> = {
  not_configured: "No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings.",
  rate_limited: "The model's provider is limiting requests. Ask again in a moment.",
  provider_error: "The model's provider failed. Ask again in a moment.",
  internal: "Kuroko's core failed while it worked the answer out. Ask again: if it fails again, its log says more.",
  interrupted: "Kuroko's core stopped before the answer had ended. Ask again."
}
const CHECKS: Record<LineState, string> = {
  checking: "Checking",
  confirmed: "Confirmed",
  not_confirmed: "Not confirmed",
  withdrawn: "Withdrawn"
}
/** What the chip of a line Kuroko wrote from a tracker's record says in place of its state's word. */
const RECORD = "From the record"
const BEING_CHECKED = "A second model is being asked whether this line's sources say it."
/** Why a line that stands is in its state. */
const WHY: Record<LineReason, string> = {
  supported: "A second model found that this line's sources say it. That is its opinion, and no proof.",
  not_stated: "A second model did not find that this line's sources say it.",
  contradicted: "A second model found that a source of this line says otherwise.",
  superseded: "A second model found that something later in this line's sources replaced what it says.",
  unordered: "A second model said that something later replaced what this line says, and the dates of its sources do not bear that out.",
  bad_pointer: "A second model's answer on this line does not fit what it pointed at in the sources, so it does not count.",
  pointer_mismatch: "What a second model pointed at does not hold every name and number of this line, so its answer does not count.",
  unavailable: "No check of this line was made, or the check failed or came too late.",
  other_withdrawn: "The line that was here was taken back with another line of this answer, which a second model's check found against.",
  record: "Kuroko wrote this line from the record its source keeps: no model wrote it, and none was asked to check it."
}
/** Why a line went, where that is said in other words than of a line that stands. */
const WHY_WITHDRAWN: Partial<Record<LineReason, string>> = {
  contradicted: "A second model found that a source of the line that was here says otherwise, so the line was taken back.",
  superseded: "A second model found that something later replaced what the line that was here said, so the line was taken back."
}
const NOT_CONFIRMED =
  "Not confirmed: the check did not find that a line's sources say it, or could not be made. Read each such line with its source."
const FOUND_AGAINST =
  "Not confirmed: the check found that a source of a line says otherwise, or that something later replaced what it says. Read each such line with its source."
const BY_KEYWORD_ALONE: Record<LegStatus, string | null> = {
  ok: null,
  partial: null,
  off: "Keyword search only: search by meaning is not set up.",
  timed_out: "Keyword search only: search by meaning was too slow this time.",
  failed: "Keyword search only: search by meaning failed this time."
}
/** The mark beside a source's title for where it was said: none where anyone at the source can read it. */
const MARKS: Record<Visibility, string | null> = {
  public: null,
  private: "Private",
  dm: "Direct message"
}

/** How an answer ended, as much of it as the words for its end are made of. */
function ended(over: Partial<Parameters<typeof endInWords>[0]>): Parameters<typeof endInWords>[0] {
  return { state: "cited", reason: null, error: null, lines: [CITING], stored: true, ...over }
}

const legs = (vector: LegStatus): NonNullable<AnswerView["legs"]> => ({ exact: "ok", keyword: "ok", vector })

/** A step of each tool the protocol has, and the row it is drawn as under the question. */
const STEPS: Record<TrailStep["tool"], { step: TrailStep; row: string }> = {
  search: { step: { round: 1, tool: "search", say: "webhook retries", found: 3 }, row: "Searched for webhook retries · 3 found" },
  read: {
    step: { round: 2, tool: "read", say: "Billing migration design › Webhooks", found: 2 },
    row: "Read around Billing migration design › Webhooks · 2 shown"
  },
  timeline: { step: { round: 2, tool: "timeline", say: "ENG-142", found: 1 }, row: "Looked up the record of ENG-142 · 1 shown" },
  find_files: { step: { round: 1, tool: "find_files", say: "embedder", found: 2 }, row: "Looked for files named embedder · 2 found" },
  search_code: { step: { round: 1, tool: "search_code", say: "MAX_BATCH", found: 4 }, row: "Searched the code for MAX_BATCH · 4 found" },
  read_file: {
    step: { round: 2, tool: "read_file", say: "src/embedder.ts:1-160", found: 160 },
    row: "Read src/embedder.ts:1-160 · 160 lines shown"
  }
}
/** The texts a step's row is made from, with a placeholder for each value. */
const STEP_TEXTS = [
  "Searched for {words} · {found} found",
  "Read around {title} · {found} shown",
  "Looked up the record of {key} · {found} shown",
  "Looked for files named {words} · {found} found",
  "Searched the code for {words} · {found} found",
  "Read {place} · {found} lines shown"
]
/** The answer's card, as the interface's code names it. */
const CARD = path.join("src", "renderer", "windows", "PanelAnswer.tsx")
/** What would take the keyboard, each with a line of code that does. */
const TAKES_FOCUS: Array<[what: string, pattern: RegExp, example: string]> = [
  ["the focus as it is drawn", /\bautoFocus\b/, "<li autoFocus>"],
  ["a place among what the Tab key goes through", /\btabIndex\b/, "tabIndex={0}"],
  ["the focus from its code", /\.focus\(/, "row.current?.focus()"]
]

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
    for (const state of ["retrieving", "generating", "following_up"] as const) {
      expect(endInWords(ended({ state, lines: [], stored: false }))).toBeNull()
    }
  })

  // An answer is partial when its headline did not pass, and when no line of it rests on a source at all.
  it("says of a partial answer what it lacks: part of the reply, or any source at all", () => {
    expect(endInWords(ended({ state: "partial" }))).toBe("Only part of the reply passed its checks.")
    expect(endInWords(ended({ state: "partial", lines: [CITING, OF_THE_SCREEN] }))).toBe("Only part of the reply passed its checks.")
    expect(endInWords(ended({ state: "partial", lines: [OF_THE_SCREEN] }))).toBe(
      "It rests on your screen alone: no source was checked against it."
    )
    expect(endInWords(ended({ state: "partial", lines: [OF_GENERAL_KNOWLEDGE] }))).toBe(
      "It comes from general knowledge, not from your sources: nothing checked it."
    )
    expect(endInWords(ended({ state: "partial", lines: [OF_THE_MEETING] }))).toBe(
      "It rests on what was said in this meeting, not on your sources."
    )
    expect(endInWords(ended({ state: "partial", lines: [OF_GENERAL_KNOWLEDGE, OF_THE_MEETING] }))).toBe(
      "It rests on none of your sources: each line says what it rests on."
    )
    expect(endInWords(ended({ state: "partial", lines: [CITING, OF_GENERAL_KNOWLEDGE] }))).toBe("Only part of the reply passed its checks.")
  })

  it("says of a line that rests on general knowledge that nothing checked it, and of one that rests on the meeting that it was heard there", () => {
    expect(generalInWords()).toBe("This line comes from the model's general knowledge, not from your sources: nothing checked it.")
    expect(heardInWords()).toBe("This line rests on what was said in this meeting, as speech recognition heard it.")
  })

  // A line that was withdrawn keeps its place and says nothing, so it is no line the answer rests on.
  it("says of a partial answer what the lines that stand rest on, whatever a withdrawn line rested on", () => {
    expect(endInWords(ended({ state: "partial", lines: [WITHDRAWN, OF_THE_SCREEN] }))).toBe(
      "It rests on your screen alone: no source was checked against it."
    )
    expect(endInWords(ended({ state: "partial", lines: [WITHDRAWN, CITING, OF_THE_SCREEN] }))).toBe(
      "Only part of the reply passed its checks."
    )
    expect(endInWords(ended({ state: "partial", lines: [WITHDRAWN] }))).toBe("Only part of the reply passed its checks.")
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

  // What only some people at a source can read may not be safe to read aloud in a meeting, so the row says so.
  it("is marked where it was said in private or in a direct message, and not where it is public or the core has not said", () => {
    expect(Object.keys(MARKS).sort()).toEqual([...VISIBILITY_SCHEMA.options].sort())
    for (const visibility of VISIBILITY_SCHEMA.options) expect(visibilityInWords(visibility)).toBe(MARKS[visibility])
    expect(visibilityInWords(null)).toBeNull()
  })
})

describe("where the check of a line stands", () => {
  const STATES_OF_A_LINE_THAT_STANDS = ["checking", "confirmed", "not_confirmed"] as const

  it("is a word or two of its own for each state the protocol has: checking, confirmed, not confirmed, withdrawn", () => {
    expect(Object.keys(CHECKS).sort()).toEqual([...ANSWER_LINE_STATES].sort())
    for (const state of ANSWER_LINE_STATES) expect(checkInWords({ state, reason: null })).toBe(CHECKS[state])
    expect(new Set(Object.values(CHECKS)).size).toBe(ANSWER_LINE_STATES.length)
  })

  // No model wrote or checked such a line, so its chip says where it came from: "Confirmed" would claim a check.
  it("is words of its own for a line Kuroko wrote from a tracker's record, and the state's word for a confirmed line of any other reason", () => {
    expect(checkInWords({ state: "confirmed", reason: "record" })).toBe(RECORD)
    for (const reason of ANSWER_LINE_REASONS.filter((other) => other !== "record")) {
      expect(checkInWords({ state: "confirmed", reason })).toBe(CHECKS.confirmed)
    }
    for (const state of ANSWER_LINE_STATES.filter((other) => other !== "confirmed")) {
      expect(checkInWords({ state, reason: "record" })).toBe(CHECKS[state])
    }
    expect(Object.values(CHECKS)).not.toContain(RECORD)
    expect(RECORD).not.toMatch(/verif/i)
  })

  it("is why, in a sentence of its own for each reason the protocol has, whatever state a line that stands is in", () => {
    expect(Object.keys(WHY).sort()).toEqual([...ANSWER_LINE_REASONS].sort())
    for (const reason of ANSWER_LINE_REASONS) {
      for (const state of STATES_OF_A_LINE_THAT_STANDS) expect(checkReasonInWords({ state, reason })).toBe(WHY[reason])
    }
    expect(new Set(Object.values(WHY)).size).toBe(ANSWER_LINE_REASONS.length)
  })

  it("is that a second model is being asked, for a line whose check is under way and has no reason yet", () => {
    expect(checkReasonInWords({ state: "checking", reason: null })).toBe(BEING_CHECKED)
    expect(Object.values(WHY)).not.toContain(BEING_CHECKED)
  })

  // A withdrawn line has no text left: the sentence stands in its place, so it speaks of the line that was there.
  it("speaks of the line that was there and says that it was taken back, for each reason a line is withdrawn for", () => {
    for (const reason of ANSWER_LINE_REASONS) {
      expect(checkReasonInWords({ state: "withdrawn", reason })).toBe(WHY_WITHDRAWN[reason] ?? WHY[reason])
    }
    for (const reason of ["contradicted", "superseded", "other_withdrawn"] as const) {
      const words = checkReasonInWords({ state: "withdrawn", reason })
      expect(words).toMatch(/the line that was here/i)
      expect(words).toMatch(/taken back/)
      expect(words).not.toMatch(/this line/)
    }
  })

  // Confirmed is a second model's opinion. No word for a line's check promises more, and no text of the interface does.
  it("never promises more than an opinion: the word that would is in no text of its own, in no text the interface lists, and nowhere in a window's code", () => {
    const promisesMore = /verif/i
    const own = [
      ...Object.values(CHECKS),
      ...Object.values(WHY),
      ...Object.values(WHY_WITHDRAWN),
      BEING_CHECKED,
      NOT_CONFIRMED,
      FOUND_AGAINST
    ]
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]

    for (const words of [...own, ...listed]) expect(words).not.toMatch(promisesMore)
    // A text written straight into a component is in no list, so the code a window runs is read as well.
    const written = interfaceSource().filter(({ text }) => promisesMore.test(text))
    expect(written.map(({ name }) => name)).toEqual([])
    expect("Verified").toMatch(promisesMore)
  })
})

describe("what is said of the lines", () => {
  const settled = (state: LineState, reason: LineReason): AnswerLine => ({ ...CITING, state, reason, confirmed: state === "confirmed" })
  const under = (state: AnswerView["state"], lines: AnswerLine[]): string | null => notConfirmedInWords({ state, lines })
  const CONFIRMED = settled("confirmed", "supported")
  const NOT_STATED = settled("not_confirmed", "not_stated")

  it("is that a line is not confirmed as long as one that cites a source is, whatever its check came to short of finding against it", () => {
    expect(under("cited", [CONFIRMED, NOT_STATED])).toBe(NOT_CONFIRMED)
    for (const reason of ["not_stated", "unordered", "bad_pointer", "pointer_mismatch", "unavailable"] as const) {
      expect(under("cited", [settled("not_confirmed", reason)])).toBe(NOT_CONFIRMED)
    }
    expect(under("cited", [CONFIRMED, WITHDRAWN])).toBeNull()
    expect(under("cited", [])).toBeNull()
  })

  it("is said once the answer has ended, however it ended, and not while it runs: what is being read then moves once", () => {
    for (const state of ["retrieving", "generating", "following_up", "checking"] as const) expect(under(state, [NOT_STATED])).toBeNull()
    for (const state of ANSWER_OUTCOMES) expect(under(state, [NOT_STATED])).toBe(NOT_CONFIRMED)
  })

  it("says the most the check found: that a source says otherwise, or that something later replaced the line, of one that still stands", () => {
    for (const reason of ["contradicted", "superseded"] as const) {
      expect(under("cited", [settled("not_confirmed", reason)])).toBe(FOUND_AGAINST)
      expect(under("cited", [NOT_STATED, settled("not_confirmed", reason), CONFIRMED, NOT_STATED])).toBe(FOUND_AGAINST)
      expect(under("checking", [settled("not_confirmed", reason)])).toBeNull()
      // A line that went for it says so in its own row: it is not said of a line beside it that was only not stated.
      expect(under("cited", [CONFIRMED, { ...WITHDRAWN, reason }, NOT_STATED])).toBe(NOT_CONFIRMED)
    }
    // Nothing is left of a line that went for it to be read with a source.
    expect(under("not_recorded", [WITHDRAWN])).toBeNull()
  })

  it("says nothing of a line that rests on the screen alone, which has no source to be read with", () => {
    expect(under("partial", [OF_THE_SCREEN])).toBeNull()
    expect(under("partial", [OF_THE_SCREEN, CONFIRMED])).toBeNull()
    expect(under("partial", [OF_THE_SCREEN, NOT_STATED])).toBe(NOT_CONFIRMED)
  })

  it("is of a line that rests on the screen alone that nothing was checked against it", () => {
    expect(screenOnlyInWords()).toBe("This line rests on your screen alone: no source was checked against it.")
  })
})

describe("a step of an answer's deeper search", () => {
  it("is a row of its own for each tool the protocol has: the words searched for, the item read around or the key looked up, and how many excerpts that showed", () => {
    expect(Object.keys(STEPS).sort()).toEqual([...TRAIL_TOOLS].sort())
    for (const { step, row } of Object.values(STEPS)) expect(trailStepInWords(step)).toBe(row)
  })

  it("is a look-up in an item's record by the key the call gave, with none shown where its record said nothing of what was asked", () => {
    expect(trailStepInWords({ round: 3, tool: "timeline", say: "ENG-142", found: 0 })).toBe("Looked up the record of ENG-142 · 0 shown")
  })

  // The words are a model's, and a title a source's: the card draws the row as text, which tests/plain-text.test.ts holds.
  it("holds the words as they were written, a link, markup and a placeholder among them, and fills in nothing of theirs", () => {
    const say = '<a href="https://example.test">budget</a> [budget](https://example.test) {found}'

    expect(trailStepInWords({ round: 1, tool: "search", say, found: 0 })).toBe(`Searched for ${say} · 0 found`)
    expect(trailStepInWords({ round: 3, tool: "read", say, found: 1 })).toBe(`Read around ${say} · 1 shown`)
    expect(trailStepInWords({ round: 2, tool: "timeline", say, found: 0 })).toBe(`Looked up the record of ${say} · 0 shown`)
  })
})

// The card is drawn while the user types in another app: none of it may take the keyboard, at any point of an answer.
describe("an answer's card", () => {
  const card = interfaceSource().filter(({ name }) => name === CARD)

  it.each(TAKES_FOCUS)("never takes %s", (_what, pattern) => {
    expect(card.map(({ name }) => name)).toEqual([CARD])
    expect(card.filter(({ text }) => pattern.test(text)).map(({ name }) => name)).toEqual([])
  })

  it.each(TAKES_FOCUS)("would be found if it took %s", (_what, pattern, example) => {
    expect(pattern.test(example)).toBe(true)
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
      ...Object.values(MARKS).filter((words) => words !== null),
      endInWords(ended({ state: "conflicting" })),
      endInWords(ended({ state: "partial" })),
      endInWords(ended({ state: "partial", lines: [OF_THE_SCREEN] })),
      endInWords(ended({ state: "partial", lines: [OF_GENERAL_KNOWLEDGE] })),
      endInWords(ended({ state: "partial", lines: [OF_THE_MEETING] })),
      endInWords(ended({ state: "partial", lines: [OF_GENERAL_KNOWLEDGE, OF_THE_MEETING] })),
      generalInWords(),
      heardInWords(),
      "General knowledge",
      "This meeting",
      endInWords(ended({ state: "cited", lines: [] })),
      screenOnlyInWords(),
      ...Object.values(CHECKS),
      RECORD,
      ...Object.values(WHY),
      ...Object.values(WHY_WITHDRAWN),
      BEING_CHECKED,
      NOT_CONFIRMED,
      FOUND_AGAINST,
      askerInWords({ heard: false }),
      askerInWords({ heard: true }),
      ...STEP_TEXTS,
      screenQuestion()
    ]
    for (const text of told) expect(listed).toContain(text)
  })
})

describe("the short name a line of a longer answer opens with", () => {
  it.each([
    ["Timing: It waits 5 seconds.", "Timing", "It waits 5 seconds."],
    ["Slack's history check: It compares both.", "Slack's history check", "It compares both."],
    ["Read and timeline: Note: both count.", "Read and timeline", "Note: both count."]
  ])("is told apart from the rest of %s", (text, label, rest) => {
    expect(labelledLine(text)).toEqual({ label, rest })
  })

  it.each([
    ["no colon", "It waits 5 seconds."],
    ["a colon inside a time", "At 10:30 it starts."],
    ["a sentence before its colon", "It waits. Then it does this: it stops."],
    ["more than a name before its colon", "The app keeps the last five seconds of each channel: no more is sent."],
    ["nothing behind its colon", "Timing:"]
  ])("is none in a line with %s", (_label, text) => {
    expect(labelledLine(text)).toEqual({ label: null, rest: text })
  })
})

describe("the place in the code a source's title names", () => {
  it.each([
    ["src/answer/engine.ts:12-40", "engine.ts:12-40", "src/answer"],
    ["tallybrook/ledger-service/README.md:3", "README.md:3", "tallybrook/ledger-service"],
    ["Makefile:1-9", "Makefile:1-9", ""]
  ])("is told as its file with its lines, and the folder that holds it: %s", (title, file, folder) => {
    expect(codePlace(title)).toEqual({ file, folder })
  })

  it.each([
    "ENG-101 Move billing to the new ledger",
    "#billing, 2026-10-15 15:30",
    "Billing design › Dual-write",
    "src/answer/engine.ts",
    "slack"
  ])("is none in %s", (title) => {
    expect(codePlace(title)).toBeNull()
  })
})
