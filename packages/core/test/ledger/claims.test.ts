import { describe, expect, test } from "vitest"
import {
  CLAIMS_VERSION,
  claimsOfItem,
  ITEM_FIELDS,
  recordOf,
  type ItemRecord,
  type ItemVersion,
  type RecordedChange
} from "../../src/ledger/claims"
import type { ObjectClaim } from "../../src/ledger/facts"
import { claimIdOf, entityIdOf, identityIdOf } from "../../src/ledger/ids"

/** An issue of a tracker that gives an item one owner, and a pull request of a code host that lets it have several. */
const ISSUE = { accountId: "acct-work", source: "linear", objectId: "issue:ENG-101" }
const PULL = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }
const MAYA = "linear:user:u-maya"
const THEO = "linear:user:u-theo"
const SAM = "linear:user:u-sam"
const NAMES: Readonly<Record<string, string>> = { [MAYA]: "Maya Okafor", [THEO]: "Theo Brandt", [SAM]: "Sam Whitlock" }
const TODO = "state-todo"
const DOING = "state-doing"
const REVIEW = "state-review"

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

/** A change of the day an item is due; null is no day. Neither side of it has an id. */
function due(from: string | null, to: string | null, at: string): RecordedChange {
  return { field: "dueDate", from, to, at, actorRef: null }
}

/** A version that says nothing of any property unless the test has it say so; it is the log's `seq`th event. */
function version(seq: number, at: string, rest: Partial<ItemVersion> = {}): ItemVersion {
  return { eventSeq: seq, occurredAt: at, createdAt: day(0), fields: {}, changes: [], ...rest }
}

/** An item as the log holds it, with these versions: the issue, unless another is named. */
function record(versions: ItemVersion[], item = ISSUE): ItemRecord {
  return { ...item, subjectId: entityIdOf(item), derivationId: "derivation-1", versions }
}

/** Each claim on a line: its property, what it does, the value with its category, since when and how that is known, its number. */
function told(claims: ObjectClaim[]): string[] {
  return claims.map(({ predicate, op, valueKind, valueText, valueCategory, effectiveFrom, effectiveBasis, ordinal }) => {
    const value = valueKind === "none" ? "nothing" : `${valueText}${valueCategory === null ? "" : ` (${valueCategory})`}`
    return `${predicate} ${op} ${value} ${effectiveFrom.slice(5, 19)} ${effectiveBasis} #${ordinal}`
  })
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
  const moved = due("2026-11-14", "2026-11-21", day(9, 10))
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

describe("the claims of an item that holds one owner", () => {
  test("begin, when the item was made, with the earlier side of its first change, and go on with each change at its own time", () => {
    const subjectId = entityIdOf(ISSUE)
    const maya = identityIdOf("acct-work", "linear", MAYA)
    const theo = identityIdOf("acct-work", "linear", THEO)
    const name = { ...ISSUE, subjectId, predicate: "owner", op: "set" } as const
    // What the two claims share: the tracker's own word on the owner, read by code from the one version.
    const owned = { subjectId, predicate: "owner", op: "set", eventSeq: 7, valueKind: "identity", valueCategory: null }
    const byCode = { tier: 1, method: "code", quote: null, derivationId: "derivation-1" }

    const { claims, disagreements } = claimsOfItem(record([version(7, day(9, 10), { changes: [owner(MAYA, THEO, day(9, 10), MAYA)] })]))

    expect(told(claims)).toEqual(["owner set Maya Okafor 10-01T09:00:00 created #0", "owner set Theo Brandt 10-10T10:00:00 recorded #1"])
    expect(disagreements).toBe(0)
    expect(claims).toEqual([
      {
        ...owned,
        ...byCode,
        id: claimIdOf({ ...name, valueKey: maya, effectiveFrom: day(0), ordinal: 0 }),
        ordinal: 0,
        valueKey: maya,
        valueText: "Maya Okafor",
        effectiveFrom: day(0),
        effectiveBasis: "created",
        assertedAt: day(0),
        actorIdentityId: null
      },
      {
        ...owned,
        ...byCode,
        id: claimIdOf({ ...name, valueKey: theo, effectiveFrom: day(9, 10), ordinal: 1 }),
        ordinal: 1,
        valueKey: theo,
        valueText: "Theo Brandt",
        effectiveFrom: day(9, 10),
        effectiveBasis: "recorded",
        assertedAt: day(9, 10),
        actorIdentityId: maya
      }
    ])
  })

  test("say that nobody owns it as a stretch of its own: before a first owner, and after the last", () => {
    const changes = [owner(null, THEO, day(2)), owner(THEO, null, day(13))]

    const { claims } = claimsOfItem(record([version(1, day(13), { fields: { assignee: null }, refs: { assignee: [] }, changes })]))

    expect(told(claims)).toEqual([
      "owner set nothing 10-01T09:00:00 created #0",
      "owner set Theo Brandt 10-03T09:00:00 recorded #1",
      "owner set nothing 10-14T09:00:00 recorded #2"
    ])
    expect(claims[2]).toMatchObject({ valueKind: "none", valueKey: "", valueText: "", valueCategory: null })
  })

  test("take a side that gives a person's id and no name for that person, and leave the text empty", () => {
    const unnamed: RecordedChange = { ...owner(MAYA, THEO, day(2)), to: null }

    const { claims } = claimsOfItem(record([version(1, day(2), { changes: [unnamed] })]))

    expect(claims.map((claim) => [claim.valueKind, claim.valueKey, claim.valueText])).toEqual([
      ["identity", identityIdOf("acct-work", "linear", MAYA), "Maya Okafor"],
      ["identity", identityIdOf("acct-work", "linear", THEO), ""]
    ])
  })

  test("say nothing of the owners of an item whose source lets it have several at once", () => {
    const { claims } = claimsOfItem(record([version(1, day(1), { changes: [owner(MAYA, THEO, day(1))] })], PULL))

    expect(claims).toEqual([])
  })
})

describe("the claims of an item about its state", () => {
  test("key a state by its id and carry its name and its category: two states of one category are two values", () => {
    const changes = [
      state(["Todo", TODO, "todo"], ["In Progress", DOING, "started"], day(11)),
      state(["In Progress", DOING, "started"], ["In Review", REVIEW, "started"], day(33))
    ]
    const newest = version(5, day(33), { fields: { status: "In Review" }, refs: { status: REVIEW }, statusCategory: "started", changes })

    const { claims } = claimsOfItem(record([newest]))

    expect(told(claims)).toEqual([
      "status set Todo (todo) 10-01T09:00:00 created #0",
      "status set In Progress (started) 10-12T09:00:00 recorded #1",
      "status set In Review (started) 11-03T09:00:00 recorded #2"
    ])
    expect(claims.map((claim) => [claim.valueKind, claim.valueKey])).toEqual([
      ["category", TODO],
      ["category", DOING],
      ["category", REVIEW]
    ])
  })

  test("key a state that has no id by its name in lower case, and leave its category empty where the source gives none", () => {
    const change: RecordedChange = { field: "status", from: "open", to: "Closed", at: day(4), actorRef: null, fromCategory: "todo" }
    const newest = version(2, day(4), { fields: { status: "Closed" }, changes: [change] })

    const { claims } = claimsOfItem(record([newest], PULL))

    expect(told(claims)).toEqual(["status set open (todo) 10-01T09:00:00 created #0", "status set Closed 10-05T09:00:00 recorded #1"])
    expect(claims.map((claim) => [claim.valueKey, claim.valueCategory])).toEqual([
      ["open", "todo"],
      ["closed", null]
    ])
  })

  test("take a side that gives a state's id and no name for that state, and leave the text empty", () => {
    const unnamed: RecordedChange = { ...state(["Todo", TODO, "todo"], ["In Progress", DOING, "started"], day(2)), to: null }

    const { claims } = claimsOfItem(record([version(1, day(2), { changes: [unnamed] })]))

    expect(claims.map((claim) => [claim.valueKind, claim.valueKey, claim.valueText, claim.valueCategory])).toEqual([
      ["category", TODO, "Todo", "todo"],
      ["category", DOING, "", "started"]
    ])
  })

  test("say that no state is set as a stretch of its own", () => {
    const cleared: RecordedChange = { field: "status", from: "Todo", to: null, at: day(6), actorRef: null, fromRef: TODO }

    const { claims } = claimsOfItem(record([version(1, day(6), { fields: { status: null }, changes: [cleared] })]))

    expect(told(claims)).toEqual(["status set Todo 10-01T09:00:00 created #0", "status set nothing 10-07T09:00:00 recorded #1"])
    expect(claims[1]).toMatchObject({ valueKind: "none", valueKey: "", valueText: "", valueCategory: null })
  })
})

describe("the claims of an item about a state its source has no id for", () => {
  const moved = (from: string, to: string, at: string, rest: Partial<RecordedChange> = {}): RecordedChange => {
    return { field: "status", from, to, at, actorRef: null, ...rest }
  }

  test("take a change as the newest version that has it writes it: a close an older version placed and the newest does not is in no category", () => {
    const close = moved("open", "closed", day(6), { fromCategory: "todo" })
    const versions = [
      version(1, day(6), {
        fields: { status: "closed" },
        statusCategory: "done",
        changes: [{ ...close, toCategory: "done", actorRef: MAYA }]
      }),
      version(2, day(8), {
        fields: { status: "closed" },
        statusCategory: "canceled",
        changes: [
          { ...close, actorRef: THEO },
          moved("closed", "open", day(7), { toCategory: "todo" }),
          moved("open", "closed", day(8), { fromCategory: "todo", toCategory: "canceled" })
        ]
      })
    ]

    const { claims, disagreements } = claimsOfItem(record(versions, PULL))

    expect(told(claims)).toEqual([
      "status set open (todo) 10-01T09:00:00 created #0",
      "status set closed 10-07T09:00:00 recorded #1",
      "status set open (todo) 10-08T09:00:00 recorded #3",
      "status set closed (canceled) 10-09T09:00:00 recorded #4"
    ])
    expect(claims[1]?.actorIdentityId).toBe(identityIdOf(PULL.accountId, PULL.source, THEO))
    expect(disagreements).toBe(0)
  })

  test("keep the first close's category when an item is closed again under another reason with no reopening between", () => {
    const changes = [
      moved("open", "closed", day(6), { fromCategory: "todo", toCategory: "done" }),
      moved("closed", "closed", day(8), { fromCategory: "done", toCategory: "canceled" })
    ]
    const newest = version(1, day(8), { fields: { status: "closed" }, statusCategory: "canceled", changes })

    expect(told(claimsOfItem(record([newest], PULL)).claims)).toEqual([
      "status set open (todo) 10-01T09:00:00 created #0",
      "status set closed (done) 10-07T09:00:00 recorded #1"
    ])
  })
})

describe("the claims of an item about the day it is due", () => {
  test("hold the day as it is written, and the day it moved", () => {
    const newest = version(4, day(35), { fields: { dueDate: "2026-11-21" }, changes: [due("2026-11-14", "2026-11-21", day(35))] })

    const { claims } = claimsOfItem(record([newest]))

    expect(told(claims)).toEqual([
      "due_date set 2026-11-14 10-01T09:00:00 created #0",
      "due_date set 2026-11-21 11-05T09:00:00 recorded #1"
    ])
    expect(claims[1]).toMatchObject({ valueKind: "date", valueKey: "2026-11-21", valueText: "2026-11-21", valueCategory: null })
  })

  test("say that no day is set as a stretch of its own", () => {
    const newest = version(4, day(6), { fields: { dueDate: null }, changes: [due("2026-10-30", null, day(6))] })

    const { claims } = claimsOfItem(record([newest]))

    expect(told(claims)).toEqual(["due_date set 2026-10-30 10-01T09:00:00 created #0", "due_date set nothing 10-07T09:00:00 recorded #1"])
    expect(claims[1]).toMatchObject({ valueKind: "none", valueKey: "", valueText: "", valueCategory: null })
  })
})

describe("an item's whole record", () => {
  const handOver = owner(MAYA, THEO, day(9, 10))
  const started = state(["Todo", TODO, "todo"], ["In Progress", DOING, "started"], day(11))
  const inReview = state(["In Progress", DOING, "started"], ["In Review", REVIEW, "started"], day(33))
  const moved = due("2026-11-14", "2026-11-21", day(35))
  const fields = { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-21" }
  // Five versions that each repeat the whole history so far, as the sample workspace's first issue has them.
  const repeating = [
    version(1, day(0), {
      fields: { status: "Todo", assignee: "Maya Okafor", dueDate: "2026-11-14" },
      refs: { assignee: [MAYA], status: TODO }
    }),
    version(2, day(9, 10), {
      fields: { ...fields, status: "Todo", dueDate: "2026-11-14" },
      refs: { assignee: [THEO], status: TODO },
      changes: [handOver]
    }),
    version(3, day(11), {
      fields: { ...fields, status: "In Progress", dueDate: "2026-11-14" },
      refs: { assignee: [THEO], status: DOING },
      changes: [handOver, started]
    }),
    version(4, day(33), {
      fields: { ...fields, dueDate: "2026-11-14" },
      refs: { assignee: [THEO], status: REVIEW },
      changes: [handOver, started, inReview]
    }),
    version(5, day(35), { fields, refs: { assignee: [THEO], status: REVIEW }, changes: [handOver, started, inReview, moved] })
  ]
  const WHOLE = [
    "owner set Maya Okafor 10-01T09:00:00 created #0",
    "owner set Theo Brandt 10-10T10:00:00 recorded #2",
    "status set Todo (todo) 10-01T09:00:00 created #0",
    "status set In Progress (started) 10-12T09:00:00 recorded #4",
    "status set In Review (started) 11-03T09:00:00 recorded #6",
    "due_date set 2026-11-14 10-01T09:00:00 created #0",
    "due_date set 2026-11-21 11-05T09:00:00 recorded #8"
  ]

  test("holds a change once however many versions repeat it: ten changes in five versions are four", () => {
    const { claims, disagreements } = claimsOfItem(record(repeating))

    expect(told(claims)).toEqual(WHOLE)
    expect(disagreements).toBe(0)
    // A change is read from the newest version that carries it, and what held when the item was made from its first change's.
    expect(claims.map((claim) => claim.eventSeq)).toEqual([5, 5, 5, 5, 5, 5, 5])
  })

  test("is the same when each version brings only what is new", () => {
    const onlyNew = repeating.map((each) => ({ ...each, changes: each.changes.slice(-1) }))

    const { claims } = claimsOfItem(record(onlyNew))

    expect(told(claims)).toEqual(WHOLE)
    expect(claims.map((claim) => claim.eventSeq)).toEqual([2, 2, 3, 3, 4, 5, 5])
    expect(claims.map((claim) => claim.id)).toEqual(claimsOfItem(record(repeating)).claims.map((claim) => claim.id))
  })

  test("gives the same claims under the same ids whatever place in the log each version has", () => {
    const arrivedLate = repeating.map((each, index) => ({ ...each, eventSeq: 40 - index }))

    const { claims } = claimsOfItem(record(arrivedLate))

    expect(told(claims)).toEqual(WHOLE)
    expect(claims.map((claim) => claim.id)).toEqual(claimsOfItem(record(repeating)).claims.map((claim) => claim.id))
  })

  test("numbers every change, also one of a field it does not read", () => {
    const label: RecordedChange = { field: "label", from: null, to: "bug", at: day(1), actorRef: null }
    const priority: RecordedChange = { field: "priority", from: "Low", to: "High", at: day(2), actorRef: null }

    const { claims } = claimsOfItem(record([version(1, day(9, 10), { changes: [label, priority, handOver] })]))

    expect(told(claims)).toEqual(["owner set Maya Okafor 10-01T09:00:00 created #0", "owner set Theo Brandt 10-10T10:00:00 recorded #3"])
  })

  test("orders two changes of one instant by the version that first carried them, and then by their place in it", () => {
    const at = day(3)
    const first = version(1, at, { changes: [owner(MAYA, THEO, at)] })
    const second = version(2, day(4), { changes: [owner(SAM, MAYA, at), owner(THEO, SAM, at)] })

    const { claims } = claimsOfItem(record([first, second]))

    expect(told(claims)).toEqual([
      "owner set Maya Okafor 10-01T09:00:00 created #0",
      "owner set Theo Brandt 10-04T09:00:00 recorded #1",
      "owner set Maya Okafor 10-04T09:00:00 recorded #3",
      "owner set Sam Whitlock 10-04T09:00:00 recorded #4"
    ])
  })

  test("dates the item's making by what its newest version says of it", () => {
    const versions = [
      version(1, day(9, 10), { createdAt: day(2), changes: [handOver] }),
      version(2, day(11), { createdAt: day(1), changes: [handOver] })
    ]

    expect(told(claimsOfItem(record(versions)).claims)[0]).toBe("owner set Maya Okafor 10-02T09:00:00 created #0")
  })

  test("of no version makes no claim", () => {
    expect(claimsOfItem(record([]))).toEqual({ claims: [], disagreements: 0 })
  })

  test("begins a line no later than the first thing it tells: a change dated before the item was made is still its first", () => {
    const early = version(1, day(2), { createdAt: day(1), changes: [owner(MAYA, THEO, day(0, 8))] })

    expect(told(claimsOfItem(record([early])).claims)).toEqual([
      "owner set Maya Okafor 10-01T08:00:00 created #0",
      "owner set Theo Brandt 10-01T08:00:00 recorded #1"
    ])
  })
})

describe("a change", () => {
  test("whose two sides are one value is passed over", () => {
    const { claims, disagreements } = claimsOfItem(
      record([version(1, day(5), { changes: [owner(MAYA, MAYA, day(2)), owner(MAYA, THEO, day(5))] })])
    )

    expect(told(claims)).toEqual(["owner set Maya Okafor 10-01T09:00:00 created #0", "owner set Theo Brandt 10-06T09:00:00 recorded #2"])
    expect(disagreements).toBe(0)
  })

  test("whose earlier side is not what the record gave until then is counted, and taken at its later side", () => {
    const { claims, disagreements } = claimsOfItem(
      record([version(1, day(5), { changes: [owner(MAYA, THEO, day(2)), owner(SAM, MAYA, day(5))] })])
    )

    expect(told(claims)).toEqual([
      "owner set Maya Okafor 10-01T09:00:00 created #0",
      "owner set Theo Brandt 10-03T09:00:00 recorded #1",
      "owner set Maya Okafor 10-06T09:00:00 recorded #2"
    ])
    expect(disagreements).toBe(1)
  })

  test("whose earlier side names the value the record gave until then by another word agrees with it", () => {
    const renamed: RecordedChange = { ...owner(MAYA, THEO, day(5)), from: "Maya Okafor-Reyes" }
    const versions = [version(1, day(2), { changes: [owner(null, MAYA, day(2))] }), version(2, day(5), { changes: [renamed] })]

    const { claims, disagreements } = claimsOfItem(record(versions))

    expect(told(claims)).toEqual([
      "owner set nothing 10-01T09:00:00 created #0",
      "owner set Maya Okafor 10-03T09:00:00 recorded #1",
      "owner set Theo Brandt 10-06T09:00:00 recorded #3"
    ])
    expect(disagreements).toBe(0)
  })

  test("between two people who go by one name is taken: its two sides are told apart by their ids", () => {
    const namesake: RecordedChange = { ...owner(SAM, "linear:user:u-sam-2", day(2)), to: "Sam Whitlock" }

    const { claims } = claimsOfItem(record([version(1, day(2), { changes: [namesake] })]))

    expect(told(claims)).toEqual(["owner set Sam Whitlock 10-01T09:00:00 created #0", "owner set Sam Whitlock 10-03T09:00:00 recorded #1"])
    expect(claims.map((claim) => claim.valueKey)).toEqual([
      identityIdOf("acct-work", "linear", SAM),
      identityIdOf("acct-work", "linear", "linear:user:u-sam-2")
    ])
  })
})

describe("a value code cannot compare, in a change", () => {
  const begun = state(["Todo", TODO, "todo"], ["In Progress", DOING, "started"], day(1))
  const moved = due("2026-11-14", "2026-11-21", day(1))

  test.each([
    ["an owner with a name and no id, on the later side", { ...owner(MAYA, THEO, day(2)), toRef: null }, "owner"],
    ["an owner with a name and no id, on the earlier side", { ...owner(MAYA, THEO, day(2)), fromRef: null }, "owner"],
    ["a day that is not written as a day", due("2026-11-21", "Nov 28", day(2)), "due_date"],
    ["a day with a time of day behind it", due("2026-11-21", "2026-11-28T00:00:00.000Z", day(2)), "due_date"],
    ["a day with words before it", due("2026-11-21", "by 2026-11-28", day(2)), "due_date"],
    ["a state with neither id nor name", { field: "status", from: "In Progress", to: "", at: day(2), actorRef: null }, "status"]
  ] satisfies [string, RecordedChange, string][])(
    "leaves the property out of the item's claims, and no other: %s",
    (_what, change, left) => {
      const { claims } = claimsOfItem(record([version(1, day(3), { changes: [owner(null, MAYA, day(1)), begun, moved, change] })]))

      expect([...new Set(claims.map((claim) => claim.predicate))]).toEqual(["owner", "status", "due_date"].filter((each) => each !== left))
    }
  )
})

describe("the rules an item is read under", () => {
  test("have a name, and read the three fields by the names every source writes them under", () => {
    expect(CLAIMS_VERSION).toBe("item-claims-1")
    expect(ITEM_FIELDS).toEqual({ owner: "assignee", status: "status", dueDate: "dueDate" })
  })
})
