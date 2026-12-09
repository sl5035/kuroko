import { describe, expect, test } from "vitest"
import { factLine } from "../../src/answer/factLine"
import { lineOf } from "../../src/answer/parse"
import type { DatedFact } from "../../src/store/facts"

/** A whole believed row, by default Theo Brandt's ownership of ENG-101 from a change its tracker recorded on 2026-10-10. */
function stretch(change: Partial<DatedFact> = {}): DatedFact {
  return {
    subjectId: "entity-eng-101",
    predicate: "owner",
    episodeId: "owner-theo",
    valueKind: "identity",
    valueKey: "identity-theo",
    valueText: "Theo Brandt",
    valueCategory: null,
    validFrom: "2026-10-10T09:30:00.000Z",
    validTo: null,
    closedBy: null,
    status: "asserted",
    tier: 1,
    single: true,
    recordedAt: "2026-12-06T09:00:00.000Z",
    retractedAt: null,
    retractReason: null,
    basis: "recorded",
    ...change
  }
}

/** The stretch `now` took the place of, as the fold leaves it: ended as `now` began, and naming it as what ended it. */
function replacedBy(now: DatedFact, value: Partial<DatedFact>): DatedFact {
  return {
    ...now,
    episodeId: `${now.episodeId}-before`,
    validFrom: "2026-09-01T08:00:00.000Z",
    validTo: now.validFrom,
    closedBy: now.episodeId,
    basis: "created",
    ...value
  }
}

function state(change: Partial<DatedFact> = {}): DatedFact {
  return stretch({
    predicate: "status",
    episodeId: "status-review",
    valueKind: "category",
    valueKey: "s-review",
    valueText: "In Review",
    valueCategory: "started",
    validFrom: "2026-11-03T16:20:00.000Z",
    ...change
  })
}

function dueDate(change: Partial<DatedFact> = {}): DatedFact {
  return stretch({
    predicate: "due_date",
    episodeId: "due-21",
    valueKind: "date",
    valueKey: "2026-11-21",
    valueText: "2026-11-21",
    validFrom: "2026-11-05T11:00:00.000Z",
    ...change
  })
}

const NONE: Partial<DatedFact> = { valueKind: "none", valueKey: "", valueText: "", valueCategory: null }
const MAYA_OKAFOR: Partial<DatedFact> = { valueKind: "identity", valueKey: "identity-maya", valueText: "Maya Okafor" }
const IN_PROGRESS: Partial<DatedFact> = { valueKind: "category", valueKey: "s-doing", valueText: "In Progress", valueCategory: "started" }
const NOVEMBER_14: Partial<DatedFact> = { valueKind: "date", valueKey: "2026-11-14", valueText: "2026-11-14" }
const THEO = stretch()
const MAYA = replacedBy(THEO, MAYA_OKAFOR)
const OWNED_LINE = "Theo Brandt owns ENG-101 (since 2026-10-10; was Maya Okafor)"

describe("factLine", () => {
  test.each([
    ["who owns it", "owner", [THEO, MAYA], OWNED_LINE, ["Theo Brandt", "Maya Okafor"]],
    [
      "what state it is in",
      "status",
      [state(), replacedBy(state(), IN_PROGRESS)],
      "ENG-101 is In Review (since 2026-11-03; was In Progress)",
      ["In Review", "In Progress"]
    ],
    [
      "when it is due",
      "due_date",
      [dueDate(), replacedBy(dueDate(), NOVEMBER_14)],
      "ENG-101 is due 2026-11-21 (since 2026-11-05; was 2026-11-14)",
      ["2026-11-21", "2026-11-14"]
    ]
  ] as const)(
    "says %s, with the day a recorded change began the value and the value it replaced",
    (_asked, predicate, facts, text, values) => {
      expect(factLine("ENG-101", predicate, facts)).toEqual({ text, values })
    }
  )

  test("takes the day from the moment the value began, in UTC: its last millisecond is that day, and the next is the day after", () => {
    const since = (validFrom: string): string | undefined => {
      const now = stretch({ validFrom })
      return factLine("ENG-101", "owner", [now, replacedBy(now, MAYA_OKAFOR)])?.text
    }

    expect(since("2026-10-10T23:59:59.999Z")).toBe(OWNED_LINE)
    expect(since("2026-10-11T00:00:00.000Z")).toBe("Theo Brandt owns ENG-101 (since 2026-10-11; was Maya Okafor)")
  })

  test.each(["created", "observed"] as const)(
    "says a value known as %s alone, with no day and nothing of what stood before it",
    (basis) => {
      const sam = stretch({ episodeId: "owner-sam", valueKey: "identity-sam", valueText: "Sam Whitlock", basis })
      const said = { text: "Sam Whitlock owns ENG-102", values: ["Sam Whitlock"] }

      expect(factLine("ENG-102", "owner", [sam])).toEqual(said)
      expect(factLine("ENG-102", "owner", [sam, replacedBy(sam, MAYA_OKAFOR)])).toEqual(said)
    }
  )

  test.each(["stated", "said"] as const)(
    "says nothing where the value now, or the value a recorded change replaced, is known as %s",
    (basis) => {
      expect(factLine("ENG-101", "owner", [{ ...THEO, basis }, MAYA])).toBeUndefined()
      expect(factLine("ENG-101", "owner", [THEO, { ...MAYA, basis }])).toBeUndefined()
    }
  )

  test("says nobody and no due date as values: after a recorded change with what it replaced, and since the item was made alone", () => {
    const nobody = stretch({ ...NONE, episodeId: "owner-nobody" })
    const undated = dueDate({ ...NONE, episodeId: "due-none" })

    expect(factLine("ENG-101", "owner", [nobody, replacedBy(nobody, MAYA_OKAFOR)])).toEqual({
      text: "ENG-101 is unassigned (since 2026-10-10; was Maya Okafor)",
      values: ["Maya Okafor"]
    })
    expect(factLine("ENG-101", "due_date", [undated, replacedBy(undated, NOVEMBER_14)])).toEqual({
      text: "ENG-101 has no due date (since 2026-11-05; was 2026-11-14)",
      values: ["2026-11-14"]
    })
    expect(factLine("ENG-143", "owner", [{ ...nobody, basis: "created" }])).toEqual({ text: "ENG-143 is unassigned", values: [] })
    expect(factLine("ENG-143", "due_date", [{ ...undated, basis: "created" }])).toEqual({ text: "ENG-143 has no due date", values: [] })
  })

  test("says what a recorded change replaced as nobody, or as not set, where it was no value", () => {
    const due = dueDate({ validFrom: "2026-10-10T09:30:00.000Z" })
    const open = state({ episodeId: "status-open", valueKey: "s-open", valueText: "open", validFrom: "2026-10-10T09:30:00.000Z" })

    expect(factLine("ENG-101", "owner", [THEO, replacedBy(THEO, NONE)])).toEqual({
      text: "Theo Brandt owns ENG-101 (since 2026-10-10; was unassigned)",
      values: ["Theo Brandt"]
    })
    expect(factLine("ENG-101", "due_date", [due, replacedBy(due, NONE)])).toEqual({
      text: "ENG-101 is due 2026-11-21 (since 2026-10-10; was not set)",
      values: ["2026-11-21"]
    })
    expect(factLine("#214", "status", [open, replacedBy(open, NONE)])).toEqual({
      text: "#214 is open (since 2026-10-10; was not set)",
      values: ["open"]
    })
  })

  test("says one owner of several with the day alone: where several hold at once, none takes the place of another", () => {
    const tbrandt = stretch({
      episodeId: "owner-tbrandt",
      valueKey: "identity-tbrandt",
      valueText: "tbrandt",
      validFrom: "2026-11-02T08:00:00.000Z",
      single: false
    })
    // Another owner left as this one came: the fold ends such a stretch without naming what followed it.
    const left = {
      ...tbrandt,
      episodeId: "owner-maya",
      valueKey: "identity-maya",
      valueText: "maya",
      validFrom: "2026-10-20T08:00:00.000Z",
      validTo: tbrandt.validFrom
    }

    expect(factLine("#12", "owner", [tbrandt, left])).toEqual({ text: "tbrandt owns #12 (since 2026-11-02)", values: ["tbrandt"] })
  })

  test("has no words for a thing with no state", () => {
    const stateless = state({ ...NONE, episodeId: "status-none" })

    expect(factLine("ENG-143", "status", [{ ...stateless, basis: "created" }])).toBeUndefined()
    expect(factLine("ENG-143", "status", [stateless, replacedBy(stateless, IN_PROGRESS)])).toBeUndefined()
  })

  test("says nothing where nothing holds now, and nothing where several values hold at once", () => {
    const tbrandt = stretch({ episodeId: "owner-tbrandt", valueKey: "identity-tbrandt", valueText: "tbrandt", single: false })
    const maya = { ...tbrandt, episodeId: "owner-maya", valueKey: "identity-maya", valueText: "maya" }

    expect(factLine("#12", "owner", [])).toBeUndefined()
    expect(factLine("#12", "owner", [{ ...tbrandt, validTo: "2026-11-20T08:00:00.000Z" }])).toBeUndefined()
    expect(factLine("#12", "owner", [tbrandt])?.text).toBe("tbrandt owns #12 (since 2026-10-10)")
    expect(factLine("#12", "owner", [tbrandt, maya])).toBeUndefined()
  })

  test("says nothing of a person nobody has named, now or before, nor of one named only in what cannot be seen", () => {
    expect(factLine("ENG-101", "owner", [{ ...THEO, valueText: "" }, MAYA])).toBeUndefined()
    expect(factLine("ENG-101", "owner", [THEO, { ...MAYA, valueText: "" }])).toBeUndefined()
    expect(factLine("ENG-101", "owner", [{ ...THEO, valueText: " ​\n\t" }, MAYA])).toBeUndefined()
  })

  test("says nothing while a weaker source proposes a newer value", () => {
    const proposal = stretch({
      episodeId: "owner-jonas",
      valueKey: "identity-jonas",
      valueText: "Jonas Reiter",
      validFrom: "2026-11-01T10:00:00.000Z",
      status: "proposed",
      tier: 2,
      basis: "stated"
    })

    expect(factLine("ENG-101", "owner", [proposal, THEO, MAYA])).toBeUndefined()
  })

  test("names what the value now replaced, never a disputed stretch that ended between the two", () => {
    const disputed = stretch({
      episodeId: "owner-jonas",
      valueKey: "identity-jonas",
      valueText: "Jonas Reiter",
      validFrom: "2026-09-15T10:00:00.000Z",
      validTo: THEO.validFrom,
      status: "disputed",
      tier: 2,
      basis: "stated"
    })

    expect(factLine("ENG-101", "owner", [THEO, disputed, MAYA])).toEqual({ text: OWNED_LINE, values: ["Theo Brandt", "Maya Okafor"] })
  })

  test("tells no change between two values written alike, as two teams' states of one name are", () => {
    const doing = state({ valueKey: "s-ops-doing", valueText: "In Progress" })

    expect(factLine("OPS-7", "status", [doing, replacedBy(doing, { valueKey: "s-eng-doing", valueText: "in progress" })])).toEqual({
      text: "OPS-7 is In Progress (since 2026-11-03)",
      values: ["In Progress"]
    })
  })

  test("writes a source's words on one line, with nothing that cannot be seen and no citation mark", () => {
    const review = state({ valueText: "In\n Review​ [E7][S]", validFrom: "2026-10-10T09:30:00.000Z" })

    expect(factLine("ENG-101", "status", [review, replacedBy(review, { valueKey: "s-blocked", valueText: "- Blocked\t[E2]" })])?.text).toBe(
      "ENG-101 is In Review (since 2026-10-10; was - Blocked)"
    )
  })

  test.each([
    ["words a source wrote plainly", "ENG-101", "owner", [THEO, MAYA], OWNED_LINE],
    [
      "a key and a state written with citation marks, the key after a dash",
      "- ENG-9 [E3]",
      "status",
      [state({ valueText: "[S] To do", basis: "created" })],
      "ENG-9 is To do"
    ]
  ] as const)(
    "composes a line that reads back as itself from the text an answer is stored as: %s",
    (_written, label, predicate, facts, text) => {
      expect(factLine(label, predicate, facts)?.text).toBe(text)
      expect(lineOf(`${text} [E1]`, "headline")).toEqual({ kind: "headline", text, excerpts: [1], screen: false })
    }
  )
})
