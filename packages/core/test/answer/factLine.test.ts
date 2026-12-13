import { describe, expect, test } from "vitest"
import { itemRecord } from "../../src/answer/entityRoute"
import {
  changedDuring,
  factLine,
  linesDuring,
  RECORD_FIELDS,
  recordLines,
  recordStretches,
  type RecordLine,
  type StretchLine
} from "../../src/answer/factLine"
import type { AskedPredicate } from "../../src/answer/factQuestion"
import { lineOf } from "../../src/answer/parse"
import { entityIdOf } from "../../src/ledger/ids"
import { dayBounds } from "../../src/platform/clock"
import { factsAsOf, type DatedFact } from "../../src/store/facts"
import { ACCOUNT } from "../ingest/support"
import { stretch, trackedBench, upToDateOn } from "./support"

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

  test("says what the tracker's record holds while a weaker source proposes a newer value: the text that proposes it is weighed as an excerpt", () => {
    const proposal = stretch({
      episodeId: "owner-jonas",
      valueKey: "identity-jonas",
      valueText: "Jonas Reiter",
      validFrom: "2026-11-01T10:00:00.000Z",
      status: "proposed",
      tier: 2,
      basis: "stated"
    })

    expect(factLine("ENG-101", "owner", [proposal, THEO, MAYA])).toEqual(factLine("ENG-101", "owner", [THEO, MAYA]))
    expect(factLine("ENG-101", "owner", [proposal, THEO, MAYA])?.text).toBe(OWNED_LINE)
  })

  test("says nothing while a stretch the tracker's own record gives is open and not asserted", () => {
    const unsettled = stretch({ episodeId: "owner-jonas", valueKey: "identity-jonas", valueText: "Jonas Reiter", status: "proposed" })

    expect(factLine("ENG-101", "owner", [unsettled, THEO, MAYA])).toBeUndefined()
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
      expect(lineOf(`${text} [E1]`, "headline")).toEqual({
        kind: "headline",
        text,
        excerpts: [1],
        screen: false,
        general: false,
        meeting: false
      })
    }
  )
})

// The sample workspace's ENG-101 as the fold leaves it: made on 2026-10-01 with Maya Okafor, Todo and 2026-11-14, then each change its
// tracker recorded. Each field's stretches are newest first, as the store gives them.
const MADE = "2026-10-01T09:30:00.000Z"
const HANDED_OVER = stretch({ validFrom: "2026-10-10T10:05:00.000Z" })
const MADE_WITH_MAYA = replacedBy(HANDED_OVER, { ...MAYA_OKAFOR, episodeId: "owner-maya", validFrom: MADE })
const REVIEWED = state({ validFrom: "2026-11-03T10:00:00.000Z" })
const STARTED = replacedBy(REVIEWED, {
  ...IN_PROGRESS,
  episodeId: "status-doing",
  validFrom: "2026-10-12T09:20:00.000Z",
  basis: "recorded"
})
const STATES = [REVIEWED, STARTED, replacedBy(STARTED, { valueKey: "s-todo", valueText: "Todo", valueCategory: "todo", validFrom: MADE })]
const MOVED = dueDate({ validFrom: "2026-11-05T09:10:00.000Z" })
const DUE_DATES = [MOVED, replacedBy(MOVED, { ...NOVEMBER_14, episodeId: "due-14", validFrom: MADE })]

/** The sample's ENG-101 in the order the store gives a subject's stretches, with these as its owner's. */
function withOwners(...owners: DatedFact[]): DatedFact[] {
  return [...DUE_DATES, ...owners, ...STATES]
}

/** What the sample's ENG-101 says of itself: three fields of two, three and two values, oldest first, each dated as a checker dates it. */
const HISTORY_LINES: RecordLine[] = [
  {
    text: "owner: Maya Okafor, from when it was made until 2026-10-10",
    values: ["Maya Okafor"],
    at: "2026-10-01",
    ownTime: true,
    holds: false
  },
  { text: "owner: Theo Brandt, from 2026-10-10, holds today", values: ["Theo Brandt"], at: "2026-10-10", ownTime: true, holds: true },
  { text: "status: Todo, from when it was made until 2026-10-12", values: ["Todo"], at: "2026-10-01", ownTime: true, holds: false },
  { text: "status: In Progress, from 2026-10-12 until 2026-11-03", values: ["In Progress"], at: "2026-10-12", ownTime: true, holds: false },
  { text: "status: In Review, from 2026-11-03, holds today", values: ["In Review"], at: "2026-11-03", ownTime: true, holds: true },
  {
    text: "due date: 2026-11-14, from when it was made until 2026-11-05",
    values: ["2026-11-14"],
    at: "2026-10-01",
    ownTime: true,
    holds: false
  },
  { text: "due date: 2026-11-21, from 2026-11-05, holds today", values: ["2026-11-21"], at: "2026-11-05", ownTime: true, holds: true }
]
const UNOWNED_LINES = HISTORY_LINES.filter(({ text }) => !text.startsWith("owner:"))

// A pull request's state as a version of it showed: merged, where the source recorded no change.
const MERGED = state({
  episodeId: "status-merged",
  valueKey: "merged",
  valueText: "merged",
  valueCategory: "done",
  validFrom: "2026-10-12T15:00:00.000Z",
  basis: "observed"
})

describe("recordLines", () => {
  test("says each value a field held, oldest first, with the days of the changes its source recorded", () => {
    expect(recordLines(withOwners(HANDED_OVER, MADE_WITH_MAYA))).toEqual(HISTORY_LINES)
  })

  test("puts the fields in their order, whatever order the fields' stretches come in, and says no decision", () => {
    const decision = stretch({
      predicate: "decision",
      episodeId: "decision-dual-write",
      valueKind: "text",
      valueKey: "dual-write",
      valueText: "Dual-write runs for two weeks"
    })

    expect(recordLines([...STATES, HANDED_OVER, MADE_WITH_MAYA, ...DUE_DATES])).toEqual(HISTORY_LINES)
    expect(recordLines([HANDED_OVER, ...DUE_DATES, ...STATES, MADE_WITH_MAYA])).toEqual(HISTORY_LINES)
    expect(recordLines([decision, ...withOwners(HANDED_OVER, MADE_WITH_MAYA)])).toEqual(HISTORY_LINES)
  })

  test("says nothing of a field it holds no stretch of", () => {
    expect(recordLines([])).toEqual([])
    expect(recordLines(STATES)).toEqual(HISTORY_LINES.filter(({ text }) => text.startsWith("status:")))
  })

  test("says the day of a change from its moment, in UTC: its last millisecond is that day, and the next is the day after", () => {
    const handedOverAt = (validFrom: string): RecordLine[] => {
      const theo = stretch({ validFrom })
      return recordLines([theo, replacedBy(theo, MAYA_OKAFOR)])
    }

    expect(handedOverAt("2026-10-10T23:59:59.999Z")).toEqual([
      {
        text: "owner: Maya Okafor, from when it was made until 2026-10-10",
        values: ["Maya Okafor"],
        at: "2026-09-01",
        ownTime: true,
        holds: false
      },
      { text: "owner: Theo Brandt, from 2026-10-10, holds today", values: ["Theo Brandt"], at: "2026-10-10", ownTime: true, holds: true }
    ])
    expect(handedOverAt("2026-10-11T00:00:00.000Z").map(({ text, at }) => [text, at])).toEqual([
      ["owner: Maya Okafor, from when it was made until 2026-10-11", "2026-09-01"],
      ["owner: Theo Brandt, from 2026-10-11, holds today", "2026-10-11"]
    ])
  })

  test("says no start for a value a version only showed, and dates it by that version", () => {
    const closed = state({
      episodeId: "status-closed",
      valueKey: "closed",
      valueText: "closed",
      valueCategory: "done",
      validFrom: "2026-10-12T09:20:00.000Z"
    })
    const shownOpen = replacedBy(closed, {
      episodeId: "status-open",
      valueKey: "open",
      valueText: "open",
      valueCategory: "started",
      validFrom: "2026-10-05T08:00:00.000Z",
      basis: "observed"
    })

    expect(recordLines([MERGED])).toEqual([
      { text: "status: merged, holds today", values: ["merged"], at: "2026-10-12", ownTime: false, holds: true }
    ])
    expect(recordLines([closed, shownOpen])).toEqual([
      { text: "status: open, until 2026-10-12", values: ["open"], at: "2026-10-05", ownTime: false, holds: false },
      { text: "status: closed, from 2026-10-12, holds today", values: ["closed"], at: "2026-10-12", ownTime: true, holds: true }
    ])
  })

  test("says no day for an end its source did not record", () => {
    const opened = replacedBy(MERGED, {
      episodeId: "status-open",
      valueKey: "open",
      valueText: "open",
      valueCategory: "started",
      validFrom: MADE
    })

    expect(recordLines([MERGED, opened])).toEqual([
      {
        text: "status: open, from when it was made, until a later change",
        values: ["open"],
        at: "2026-10-01",
        ownTime: true,
        holds: false
      },
      { text: "status: merged, holds today", values: ["merged"], at: "2026-10-12", ownTime: false, holds: true }
    ])
  })

  test("says none in its field's word, as a value of its own", () => {
    const nobody = stretch({ ...NONE, episodeId: "owner-nobody", validFrom: "2026-11-03T10:00:00.000Z" })
    const stateless = state({ ...NONE, episodeId: "status-none", validFrom: MADE, basis: "created" })
    const undated = dueDate({ ...NONE, episodeId: "due-none" })

    expect(recordLines([undated, nobody, stateless])).toEqual([
      { text: "owner: unassigned, from 2026-11-03, holds today", values: [], at: "2026-11-03", ownTime: true, holds: true },
      { text: "status: not set, from when it was made, holds today", values: [], at: "2026-10-01", ownTime: true, holds: true },
      { text: "due date: not set, from 2026-11-05, holds today", values: [], at: "2026-11-05", ownTime: true, holds: true }
    ])
    expect(recordLines([HANDED_OVER, { ...MADE_WITH_MAYA, ...NONE }]).map(({ text, values }) => [text, values])).toEqual([
      ["owner: unassigned, from when it was made until 2026-10-10", []],
      ["owner: Theo Brandt, from 2026-10-10, holds today", ["Theo Brandt"]]
    ])
  })

  test("says of a field of several values at once only those that hold today", () => {
    const tbrandt = stretch({
      episodeId: "owner-tbrandt",
      valueKey: "identity-tbrandt",
      valueText: "tbrandt",
      validFrom: "2026-11-02T08:00:00.000Z",
      single: false
    })
    const maya = {
      ...tbrandt,
      episodeId: "owner-maya",
      valueKey: "identity-maya",
      valueText: "maya",
      validFrom: "2026-10-20T08:00:00.000Z"
    }

    // Maya left as tbrandt came: the fold ends such a stretch without naming what followed it.
    expect(recordLines([tbrandt, { ...maya, validTo: tbrandt.validFrom }])).toEqual([
      { text: "owner: tbrandt, from 2026-11-02, holds today", values: ["tbrandt"], at: "2026-11-02", ownTime: true, holds: true }
    ])
    expect(recordLines([tbrandt, maya]).map(({ text }) => text)).toEqual([
      "owner: maya, from 2026-10-20, holds today",
      "owner: tbrandt, from 2026-11-02, holds today"
    ])
  })

  test("says a field as its record holds it while a weaker source proposes a newer value, and never a proposal or a disputed stretch", () => {
    const proposal = stretch({
      episodeId: "owner-jonas",
      valueKey: "identity-jonas",
      valueText: "Jonas Reiter",
      validFrom: "2026-11-01T10:00:00.000Z",
      status: "proposed",
      tier: 2,
      basis: "stated"
    })
    const disputed: DatedFact = { ...proposal, validFrom: "2026-09-15T10:00:00.000Z", validTo: HANDED_OVER.validFrom, status: "disputed" }

    expect(recordLines(withOwners(proposal, HANDED_OVER, MADE_WITH_MAYA))).toEqual(HISTORY_LINES)
    expect(recordLines(withOwners(HANDED_OVER, disputed, MADE_WITH_MAYA))).toEqual(HISTORY_LINES)
    expect(recordLines(withOwners({ ...proposal, basis: "recorded", tier: 1 }, HANDED_OVER, MADE_WITH_MAYA))).toEqual(UNOWNED_LINES)
  })

  test.each(["stated", "said"] as const)("says nothing of a field one of whose values rests on what another object %s", (basis) => {
    expect(recordLines(withOwners({ ...HANDED_OVER, basis }, MADE_WITH_MAYA))).toEqual(UNOWNED_LINES)
    expect(recordLines(withOwners(HANDED_OVER, { ...MADE_WITH_MAYA, basis }))).toEqual(UNOWNED_LINES)
  })

  test("says nothing of a field one of whose values has no words, now or before, nor of one named only in what cannot be seen", () => {
    expect(recordLines(withOwners({ ...HANDED_OVER, valueText: "" }, MADE_WITH_MAYA))).toEqual(UNOWNED_LINES)
    expect(recordLines(withOwners(HANDED_OVER, { ...MADE_WITH_MAYA, valueText: "" }))).toEqual(UNOWNED_LINES)
    expect(recordLines(withOwners({ ...HANDED_OVER, valueText: " \u200b\n\t" }, MADE_WITH_MAYA))).toEqual(UNOWNED_LINES)
  })

  test("writes a source's words on one line, with nothing that cannot be seen", () => {
    expect(recordLines([state({ valueText: "In\n Review\u200b" })])).toEqual([
      { text: "status: In Review, from 2026-11-03, holds today", values: ["In Review"], at: "2026-11-03", ownTime: true, holds: true }
    ])
  })
})

// Two owners of a pull request, who held it at once for a while: tbrandt since 2026-11-02, and maya until she left on 2026-11-10.
const TBRANDT = stretch({
  episodeId: "owner-tbrandt",
  valueKey: "identity-tbrandt",
  valueText: "tbrandt",
  validFrom: "2026-11-02T08:00:00.000Z",
  single: false
})
// The fold ends such a stretch without naming what followed it.
const MAYA_WHO_LEFT: DatedFact = {
  ...TBRANDT,
  episodeId: "owner-maya",
  valueKey: "identity-maya",
  valueText: "maya",
  validFrom: "2026-10-01T08:00:00.000Z",
  validTo: "2026-11-10T08:00:00.000Z"
}

describe("recordStretches", () => {
  test("gives what recordLines gives, in its order, each line with its field and the stretch whose value it says", () => {
    const oldestFirst = [MADE_WITH_MAYA, HANDED_OVER, ...STATES.toReversed(), ...DUE_DATES.toReversed()]

    expect(recordStretches(withOwners(HANDED_OVER, MADE_WITH_MAYA))).toEqual(
      oldestFirst.map((stretch, index) => ({ field: stretch.predicate, stretch, line: HISTORY_LINES[index] }))
    )
    expect(recordStretches([TBRANDT, MAYA_WHO_LEFT])).toEqual([
      {
        field: "owner",
        stretch: TBRANDT,
        line: { text: "owner: tbrandt, from 2026-11-02, holds today", values: ["tbrandt"], at: "2026-11-02", ownTime: true, holds: true }
      }
    ])
  })

  test("names the fields a record gives in its order: owner, status and due date", () => {
    expect(RECORD_FIELDS).toEqual(["owner", "status", "due_date"])
  })
})

// A made-up ticket as the fold leaves it: made with Maya Okafor, In Progress and 2026-12-18, then handed to Theo Brandt by a change
// its tracker recorded. Each field's stretches are newest first, as the store gives them.
const TICKET_MADE = "2026-11-20T09:00:00.000Z"
const TICKET_HANDED_OVER = "2026-12-01T10:05:00.000Z"
const TICKET_THEO = stretch({ validFrom: TICKET_HANDED_OVER })
const TICKET_MAYA = replacedBy(TICKET_THEO, { ...MAYA_OKAFOR, episodeId: "owner-maya", validFrom: TICKET_MADE })
const TICKET_DOING = state({ ...IN_PROGRESS, episodeId: "status-doing", validFrom: TICKET_MADE, basis: "created" })
const TICKET_DUE = dueDate({
  episodeId: "due-december-18",
  valueKey: "2026-12-18",
  valueText: "2026-12-18",
  validFrom: TICKET_MADE,
  basis: "created"
})
const TICKET = [TICKET_DUE, TICKET_THEO, TICKET_MAYA, TICKET_DOING]
// The state of a pull request as versions of it showed, where its source recorded no change: merged as of noon on 2026-12-03.
const SEEN_MERGED = { ...MERGED, validFrom: "2026-12-03T12:00:00.000Z" }

/** The span from one instant up to another, each written in ISO. */
function between(from: string, to: string): { from: number; to: number } {
  return { from: Date.parse(from), to: Date.parse(to) }
}

function utcDay(day: string): { from: number; to: number } {
  return dayBounds(day, "UTC")
}

function episodesOf(lines: readonly StretchLine[]): string[] {
  return lines.map(({ stretch }) => stretch.episodeId)
}

/** The stretches, by episode, of the lines `linesDuring` gives of these fields over a span, from every line the record says. */
function heldDuring(facts: readonly DatedFact[], fields: readonly AskedPredicate[], span: { from: number; to: number }): string[] {
  return episodesOf(linesDuring(recordStretches(facts), facts, fields, span))
}

describe("linesDuring", () => {
  test("gives the lines of the values held at some moment of a span: not one that began as it ends, nor one that ended as it begins", () => {
    const said = recordStretches(TICKET)
    const [maya, theo] = said
    const owners = (span: { from: number; to: number }): StretchLine[] => linesDuring(said, TICKET, ["owner"], span)

    expect(episodesOf(said)).toEqual(["owner-maya", "owner-theo", "status-doing", "due-december-18"])
    expect(owners(between("2026-11-20T00:00:00.000Z", "2026-11-20T09:00:00.000Z"))).toEqual([])
    expect(owners(between("2026-11-20T00:00:00.000Z", "2026-11-20T09:00:00.001Z"))).toEqual([maya])
    expect(owners(between("2026-12-01T10:05:00.000Z", "2026-12-02T00:00:00.000Z"))).toEqual([theo])
    expect(owners(between("2026-12-01T10:04:59.999Z", "2026-12-02T00:00:00.000Z"))).toEqual([maya, theo])
  })

  test.each([
    ["2026-11-19", []],
    ["2026-11-20", ["owner-maya"]],
    ["2026-11-25", ["owner-maya"]],
    ["2026-12-01", ["owner-maya", "owner-theo"]],
    ["2026-12-02", ["owner-theo"]]
  ] as const)("gives of the owner on the UTC day %s every value it had at some time of that day", (day, owners) => {
    expect(heldDuring(TICKET, ["owner"], utcDay(day))).toEqual(owners)
  })

  test("gives nothing over a span with no moment, as a day the clocks jumped over is, and over its next millisecond the value then", () => {
    expect(heldDuring(TICKET, RECORD_FIELDS, between("2026-11-25T12:00:00.000Z", "2026-11-25T12:00:00.000Z"))).toEqual([])
    expect(heldDuring(TICKET, ["owner"], between("2026-11-25T12:00:00.000Z", "2026-11-25T12:00:00.001Z"))).toEqual(["owner-maya"])
  })

  test("gives the lines of the fields asked alone, in the record's order whatever order they are asked in", () => {
    const day = utcDay("2026-11-25")

    expect(heldDuring(TICKET, ["status"], day)).toEqual(["status-doing"])
    expect(heldDuring(TICKET, ["due_date", "owner"], day)).toEqual(["owner-maya", "due-december-18"])
    expect(heldDuring(TICKET, RECORD_FIELDS, day)).toEqual(["owner-maya", "status-doing", "due-december-18"])
    expect(heldDuring(TICKET, [], day)).toEqual([])
  })

  test("gives no line of a field one of whose values ended by a change no source recorded, before the change was seen or on its day", () => {
    const openUntilSeenMerged = replacedBy(SEEN_MERGED, {
      episodeId: "status-open",
      valueKey: "open",
      valueText: "open",
      valueCategory: "started",
      validFrom: TICKET_MADE
    })
    const facts = [TICKET_THEO, TICKET_MAYA, SEEN_MERGED, openUntilSeenMerged]

    expect(heldDuring(facts, RECORD_FIELDS, utcDay("2026-11-25"))).toEqual(["owner-maya"])
    expect(heldDuring(facts, RECORD_FIELDS, utcDay("2026-12-03"))).toEqual(["owner-theo"])
    expect(heldDuring(facts, RECORD_FIELDS, utcDay("2026-12-04"))).toEqual(["owner-theo", "status-merged"])
  })

  test("gives no line of a value a version first showed within the span, which may have begun at any time before", () => {
    expect(heldDuring([SEEN_MERGED], RECORD_FIELDS, utcDay("2026-12-03"))).toEqual([])
    expect(heldDuring([SEEN_MERGED], RECORD_FIELDS, utcDay("2026-12-04"))).toEqual(["status-merged"])
    expect(heldDuring([SEEN_MERGED], RECORD_FIELDS, between("2026-12-03T12:00:00.000Z", "2026-12-04T12:00:00.000Z"))).toEqual([])
    expect(heldDuring([SEEN_MERGED], RECORD_FIELDS, between("2026-12-03T12:00:00.001Z", "2026-12-04T12:00:00.001Z"))).toEqual([
      "status-merged"
    ])
  })

  test("gives no line of a field while a value it had in the span is one the lines leave out", () => {
    const withoutMaya = recordStretches(TICKET).filter(({ stretch }) => stretch.episodeId !== "owner-maya")
    const owners = (day: string): string[] => episodesOf(linesDuring(withoutMaya, TICKET, ["owner"], utcDay(day)))

    expect(owners("2026-11-25")).toEqual([])
    expect(owners("2026-12-01")).toEqual([])
    expect(owners("2026-12-02")).toEqual(["owner-theo"])
  })

  test("gives no line of a field of several values at once while one that ended held, as the fold dates no such end", () => {
    const owners = (day: string): string[] => heldDuring([TBRANDT, MAYA_WHO_LEFT], ["owner"], utcDay(day))

    expect(owners("2026-10-15")).toEqual([])
    expect(owners("2026-11-05")).toEqual([])
    expect(owners("2026-11-10")).toEqual([])
    expect(owners("2026-11-11")).toEqual(["owner-tbrandt"])
  })

  test("gives the same lines of a field on every day while a weaker source proposes a value, and beside a dispute that ended", () => {
    const proposal = stretch({
      episodeId: "owner-jonas",
      valueKey: "identity-jonas",
      valueText: "Jonas Reiter",
      validFrom: "2026-12-02T10:00:00.000Z",
      status: "proposed",
      tier: 2,
      basis: "stated"
    })
    const disputed: DatedFact = { ...proposal, validFrom: "2026-12-01T08:00:00.000Z", validTo: TICKET_HANDED_OVER, status: "disputed" }
    const days = ["2026-11-19", "2026-11-25", "2026-12-01", "2026-12-02", "2026-12-03"].map(utcDay)

    expect(days.map((day) => heldDuring([TICKET_DUE, proposal, TICKET_THEO, TICKET_MAYA, TICKET_DOING], RECORD_FIELDS, day))).toEqual(
      days.map((day) => heldDuring(TICKET, RECORD_FIELDS, day))
    )
    expect(heldDuring([proposal, ...TICKET], ["owner"], utcDay("2026-11-25"))).not.toEqual([])
    expect(days.map((day) => heldDuring([TICKET_DUE, TICKET_THEO, disputed, TICKET_MAYA, TICKET_DOING], RECORD_FIELDS, day))).toEqual(
      days.map((day) => heldDuring(TICKET, RECORD_FIELDS, day))
    )
  })

  test("gives over a millisecond the owner the timeline's read gives as of its first instant, on a record as the store keeps it", async () => {
    const bench = await trackedBench()
    const record = itemRecord({ db: bench.db, bringUpToDate: upToDateOn(bench) }, "ENG-142")
    if (record === undefined) throw new Error("ENG-142 names no one item")
    const subjectId = entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "issue-142" })
    const said = recordStretches(record.facts)
    const moments = [
      "2026-11-20T08:59:59.999Z",
      "2026-11-20T09:00:00.000Z",
      "2026-12-01T10:04:59.999Z",
      "2026-12-01T10:05:00.000Z",
      "2026-12-04T15:00:00.000Z"
    ]

    const during = moments.map((at) =>
      linesDuring(said, record.facts, ["owner"], { from: Date.parse(at), to: Date.parse(at) + 1 }).map(({ stretch }) => stretch)
    )
    const asOf = moments.map((at) => factsAsOf(bench.db, { subjectId, predicate: "owner" }, { at }))

    expect(during.map((stretches) => stretches.map(({ episodeId }) => episodeId))).toEqual(
      asOf.map((facts) => facts.map(({ episodeId }) => episodeId))
    )
    expect(during.map((stretches) => stretches.map(({ valueText }) => valueText))).toEqual([
      [],
      ["Maya Okafor"],
      ["Maya Okafor"],
      ["Theo Brandt"],
      ["Theo Brandt"]
    ])
  })
})

describe("changedDuring", () => {
  /** The stretches, by episode, of the lines `linesDuring` gives of these fields over a span, and the fields it names changed there. */
  function changesDuring(
    facts: readonly DatedFact[],
    fields: readonly AskedPredicate[],
    span: { from: number; to: number }
  ): [string[], AskedPredicate[]] {
    const lines = linesDuring(recordStretches(facts), facts, fields, span)
    return [episodesOf(lines), changedDuring(lines, span)]
  }

  test("names a field one of whose values a recorded change began within the span, after its first instant, never the item's making", () => {
    expect(changesDuring(TICKET, ["owner"], between("2026-12-01T10:04:59.999Z", "2026-12-02T10:04:59.999Z"))).toEqual([
      ["owner-maya", "owner-theo"],
      ["owner"]
    ])
    expect(changesDuring(TICKET, ["owner"], between("2026-12-01T10:05:00.000Z", "2026-12-02T10:05:00.000Z"))).toEqual([["owner-theo"], []])
    expect(changesDuring(TICKET, RECORD_FIELDS, utcDay("2026-11-20"))).toEqual([["owner-maya", "status-doing", "due-december-18"], []])
  })

  test("names no field whose value began at the span's end or after it, whatever lines it is given", () => {
    const lines = recordStretches(TICKET)

    expect(changedDuring(lines, between("2026-11-25T00:00:00.000Z", TICKET_HANDED_OVER))).toEqual([])
    expect(changedDuring(lines, between("2026-11-25T00:00:00.000Z", "2026-12-01T10:05:00.001Z"))).toEqual(["owner"])
  })

  test("names the fields in the record's order, whatever order their lines come in", () => {
    const facts = withOwners(HANDED_OVER, MADE_WITH_MAYA)
    const span = between("2026-10-10T00:00:00.000Z", "2026-10-13T00:00:00.000Z")
    const lines = linesDuring(recordStretches(facts), facts, RECORD_FIELDS, span)

    expect(changedDuring(lines, span)).toEqual(["owner", "status"])
    expect(changedDuring(lines.toReversed(), span)).toEqual(["owner", "status"])
  })

  test("names a field of several values at once that gained one within the span, and none for values it held throughout", () => {
    const added = { validFrom: "2026-11-02T10:00:00.000Z" }
    const owners = [
      { ...MAYA_WHO_LEFT, ...added, validTo: null },
      { ...TBRANDT, ...added }
    ]
    const both = ["owner-tbrandt", "owner-maya"]

    expect(changesDuring(owners, ["owner"], utcDay("2026-11-05"))).toEqual([both, []])
    expect(changesDuring(owners, ["owner"], utcDay("2026-11-02"))).toEqual([both, ["owner"]])
    expect(changesDuring(owners, ["owner"], between("2026-11-02T10:00:00.000Z", "2026-11-03T10:00:00.000Z"))).toEqual([both, []])
  })
})
