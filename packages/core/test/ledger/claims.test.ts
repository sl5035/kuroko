import { describe, expect, test } from "vitest"
import { recordOf, type ItemVersion, type RecordedChange } from "../../src/ledger/claims"

const MAYA = "linear:user:u-maya"
const THEO = "linear:user:u-theo"
const SAM = "linear:user:u-sam"
const NAMES: Readonly<Record<string, string>> = { [MAYA]: "Maya Okafor", [THEO]: "Theo Brandt", [SAM]: "Sam Whitlock" }
const TODO = "state-todo"
const DOING = "state-doing"

/** The moment so many days, hours and seconds after the first of October 2026. */
function day(days: number, hours = 9, seconds = 0): string {
  return new Date(Date.UTC(2026, 9, 1 + days, hours, 0, seconds)).toISOString()
}

/** A change of owner from one person of the tracker to another; null is nobody. */
function owner(from: string | null, to: string | null, at: string, actorRef: string | null = null): RecordedChange {
  const name = (ref: string | null): string | null => (ref === null ? null : (NAMES[ref] ?? ref))
  return { field: "assignee", from: name(from), to: name(to), at, actorRef, fromRef: from, toRef: to }
}

/** A change of state; each side is the state's name, its id and its category. */
function state(from: [string, string, string | null], to: [string, string, string | null], at: string): RecordedChange {
  return {
    field: "status",
    from: from[0],
    to: to[0],
    at,
    actorRef: null,
    fromRef: from[1],
    toRef: to[1],
    fromCategory: from[2],
    toCategory: to[2]
  }
}

/** A version that says nothing of any property unless the test has it say so; it is the log's `seq`th event. */
function version(seq: number, at: string, rest: Partial<ItemVersion> = {}): ItemVersion {
  return { eventSeq: seq, occurredAt: at, createdAt: day(0), fields: {}, changes: [], ...rest }
}

/** Each entry on a line: its number, what it is, when, and the newest version that holds it. */
function entries(versions: ItemVersion[]): string[] {
  return recordOf(versions).map((entry) => {
    const what =
      "change" in entry ? `${entry.change.field} ${entry.change.from ?? "nothing"} to ${entry.change.to ?? "nothing"}` : "version"
    return `#${entry.ordinal} ${what} ${entry.at.slice(5, 19)} in ${entry.eventSeq}`
  })
}

describe("the record of an item", () => {
  const handOver = owner(MAYA, THEO, day(9, 10))
  const started = state(["Todo", TODO, "todo"], ["In Progress", DOING, "started"], day(11))
  // A change of the day the item is due: neither side of it has an id.
  const moved: RecordedChange = { field: "dueDate", from: "2026-11-14", to: "2026-11-21", at: day(9, 10), actorRef: null }
  const WHOLE = [
    "#1 version 10-01T09:00:00 in 1",
    "#2 assignee Maya Okafor to Theo Brandt 10-10T10:00:00 in 3",
    "#3 version 10-10T10:00:00 in 2",
    "#4 status Todo to In Progress 10-12T09:00:00 in 3",
    "#5 version 10-12T09:00:00 in 3"
  ]

  test("holds a change once however many versions repeat it, numbers every entry from 1 in the order of time, and reads a change from the newest version that has it", () => {
    const versions = [
      version(1, day(0)),
      version(2, day(9, 10), { changes: [handOver] }),
      version(3, day(11), { changes: [handOver, started] })
    ]

    expect(entries(versions)).toEqual(WHOLE)
  })

  test("has the same entries under the same numbers when each version brings only what is new", () => {
    const versions = [version(1, day(0)), version(2, day(9, 10), { changes: [handOver] }), version(3, day(11), { changes: [started] })]

    expect(entries(versions)).toEqual(WHOLE.with(1, "#2 assignee Maya Okafor to Theo Brandt 10-10T10:00:00 in 2"))
  })

  test("puts what a version itself says after every change of its own instant, and before a later one", () => {
    const at = day(9, 10)
    const begun = { ...started, at }
    const versions = [version(1, at, { changes: [handOver, begun] }), version(2, at, { changes: [handOver, begun, owner(THEO, SAM, at)] })]

    expect(entries(versions)).toEqual([
      "#1 assignee Maya Okafor to Theo Brandt 10-10T10:00:00 in 2",
      "#2 status Todo to In Progress 10-10T10:00:00 in 2",
      "#3 version 10-10T10:00:00 in 1",
      "#4 assignee Theo Brandt to Sam Whitlock 10-10T10:00:00 in 2",
      "#5 version 10-10T10:00:00 in 2"
    ])
  })

  test("puts a change before what a version says of a later moment, also where only a newer version has the change", () => {
    const versions = [version(1, day(10)), version(2, day(11), { changes: [handOver, started] })]

    expect(entries(versions)).toEqual([
      "#1 assignee Maya Okafor to Theo Brandt 10-10T10:00:00 in 2",
      "#2 version 10-11T09:00:00 in 1",
      "#3 status Todo to In Progress 10-12T09:00:00 in 2",
      "#4 version 10-12T09:00:00 in 2"
    ])
  })

  test("takes the same words twice in one version as two changes, and the same words in a later version as the same changes", () => {
    const joins = owner(null, MAYA, day(1))
    const twice = [version(1, day(1), { changes: [joins, joins] }), version(2, day(2), { changes: [joins, joins, handOver] })]

    expect(entries(twice)).toEqual([
      "#1 assignee nothing to Maya Okafor 10-02T09:00:00 in 2",
      "#2 assignee nothing to Maya Okafor 10-02T09:00:00 in 2",
      "#3 version 10-02T09:00:00 in 1",
      "#4 version 10-03T09:00:00 in 2",
      "#5 assignee Maya Okafor to Theo Brandt 10-10T10:00:00 in 2"
    ])
  })

  test("takes for one change what two versions name by other words where both give the same ids, and reads it as the newer has it", () => {
    const renamed: RecordedChange = { ...handOver, from: "Maya Okafor-Reyes", actorRef: THEO }
    const versions = [version(1, day(9, 10), { changes: [{ ...handOver, actorRef: MAYA }] }), version(2, day(11), { changes: [renamed] })]

    expect(entries(versions)).toEqual([
      "#1 assignee Maya Okafor-Reyes to Theo Brandt 10-10T10:00:00 in 2",
      "#2 version 10-10T10:00:00 in 1",
      "#3 version 10-12T09:00:00 in 2"
    ])
    expect(recordOf(versions).flatMap((entry) => ("change" in entry ? [entry.change.actorRef] : []))).toEqual([THEO])
  })

  test("takes two changes of one instant for two where only an id tells them apart, each in a version that brings only what is new", () => {
    const joins: RecordedChange = { ...owner(null, SAM, day(1)), to: "Sam" }
    const versions = [
      version(1, day(1), { changes: [joins] }),
      version(2, day(2), { changes: [{ ...joins, toRef: "linear:user:u-sam-2" }] })
    ]

    expect(entries(versions)).toEqual([
      "#1 assignee nothing to Sam 10-02T09:00:00 in 1",
      "#2 version 10-02T09:00:00 in 1",
      "#3 assignee nothing to Sam 10-02T09:00:00 in 2",
      "#4 version 10-03T09:00:00 in 2"
    ])
  })

  test.each([
    ["their field", handOver, { ...handOver, field: "reviewer" }],
    ["their time", handOver, { ...handOver, at: day(9, 10, 1) }],
    ["the id of their earlier side", handOver, { ...handOver, fromRef: SAM }],
    ["the word of their earlier side, which has no id", moved, { ...moved, from: "2026-11-07" }],
    ["the word of their later side, which has no id", moved, { ...moved, to: "2026-11-28" }]
  ] satisfies [string, RecordedChange, RecordedChange][])(
    "takes two changes for two where only %s tells them apart, each in a version that brings only what is new",
    (_what, one, other) => {
      const versions = [version(1, day(10), { changes: [one] }), version(2, day(11), { changes: [other] })]

      expect(recordOf(versions).filter((entry) => "change" in entry)).toHaveLength(2)
    }
  )

  test("orders the changes of one instant by the version that first held them, and then by their place in it", () => {
    const first = owner(null, MAYA, day(1))
    const second = owner(MAYA, THEO, day(1))
    const third = owner(THEO, SAM, day(1))
    const versions = [version(1, day(1), { changes: [first, second] }), version(2, day(2), { changes: [third, second, first] })]

    expect(entries(versions)).toEqual([
      "#1 assignee nothing to Maya Okafor 10-02T09:00:00 in 2",
      "#2 assignee Maya Okafor to Theo Brandt 10-02T09:00:00 in 2",
      "#3 version 10-02T09:00:00 in 1",
      "#4 assignee Theo Brandt to Sam Whitlock 10-02T09:00:00 in 2",
      "#5 version 10-03T09:00:00 in 2"
    ])
  })

  test("of no version is empty", () => {
    expect(recordOf([])).toEqual([])
  })
})
