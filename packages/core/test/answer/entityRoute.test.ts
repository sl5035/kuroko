import { describe, expect, test } from "vitest"
import { itemRecord, recordedLine, type BringUpToDate, type RecordSeams } from "../../src/answer/entityRoute"
import type { FactQuestion } from "../../src/answer/factQuestion"
import { personRef, type SourceEvent } from "../../src/connectors/contract"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { replaceObjectClaims } from "../../src/ledger/facts"
import { entityIdOf, identityIdOf } from "../../src/ledger/ids"
import { TIERS } from "../../src/ledger/predicates"
import { subjectTimeline } from "../../src/ledger/timeline"
import { KurokoError } from "../../src/platform/errors"
import { resolveName, subjectFacts, type Db, type ObjectRef } from "../../src/store/index"
import { FakeClock } from "../../src/testing/index"
import {
  ACCOUNT,
  append,
  document,
  issue,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  person,
  removal,
  type Bench
} from "../ingest/support"
import { said } from "../ledger/support"
import { KICKOFF_MESSAGE, NOW, TRACKED_LINE, trackedBench, trackedTicket, upToDateOn } from "./support"

const TICKET: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-142" }
const SUBJECT = entityIdOf(TICKET)
const OWNER: FactQuestion = { key: "ENG-142", predicate: "owner" }
const STATE: FactQuestion = { key: "ENG-142", predicate: "status" }
const DUE_DATE: FactQuestion = { key: "ENG-142", predicate: "due_date" }
/** What the record says of who owns the ticket once Maya Okafor has handed it to Theo Brandt. */
const OWNED = { object: TICKET, text: TRACKED_LINE, values: ["Theo Brandt", "Maya Okafor"] }
const HANDED_OVER = "2026-12-01T10:05:00.000Z"

/** A bench at the moment the questions are asked, holding these events and nothing read from them yet. */
function benchOf(events: SourceEvent[]): Bench {
  const bench = openBench(new FakeClock(NOW))
  append(bench, events)
  return bench
}

/** The seams a core hands the route, over the bench's own log, and the subjects it was asked to bring up to date, in order. */
function reading(bench: Bench): { seams: RecordSeams; broughtUpToDate: string[] } {
  const broughtUpToDate: string[] = []
  const upToDate = upToDateOn(bench)
  const bringUpToDate: BringUpToDate = (subjectId) => {
    broughtUpToDate.push(subjectId)
    upToDate(subjectId)
  }
  return { seams: { db: bench.db, bringUpToDate }, broughtUpToDate }
}

/** The believed stretches of the ticket's owner, newest first: the status, the value and the end of each. */
function ownerHistory(db: Db): [string, string, string | null][] {
  return subjectFacts(db, SUBJECT)
    .filter(({ predicate }) => predicate === "owner")
    .map(({ status, valueText, validTo }) => [status, valueText, validTo])
}

describe("itemRecord", () => {
  test("gives the item a key names, the key it is named by now, and its believed stretches by predicate and within one newest first", () => {
    const bench = benchOf([trackedTicket(0, { key: "OPS-7" }), trackedTicket(1), trackedTicket(3)])
    const { seams, broughtUpToDate } = reading(bench)
    const made = "2026-11-20T09:00:00.000Z"

    const record = itemRecord(seams, "OPS-7")

    expect(record?.object).toEqual(TICKET)
    expect(record?.label).toBe("ENG-142")
    expect(record?.facts.map(({ predicate, valueText, validFrom }) => [predicate, valueText, validFrom])).toEqual([
      ["due_date", "2026-12-18", made],
      ["owner", "Theo Brandt", HANDED_OVER],
      ["owner", "Maya Okafor", made],
      ["status", "In Review", "2026-12-03T09:00:00.000Z"],
      ["status", "In Progress", made]
    ])
    expect(broughtUpToDate).toEqual([SUBJECT])
  })
})

describe("recordedLine", () => {
  test("says what the record holds of the issue a key names, read from versions no job has read yet", () => {
    const bench = benchOf([trackedTicket(0), trackedTicket(1)])
    const { seams, broughtUpToDate } = reading(bench)
    const unread = subjectTimeline(bench.db, SUBJECT)?.keys

    expect(recordedLine(seams, OWNER)).toEqual(OWNED)
    expect(recordedLine(seams, STATE)).toEqual({ object: TICKET, text: "ENG-142 is In Progress", values: ["In Progress"] })
    expect(recordedLine(seams, DUE_DATE)).toEqual({ object: TICKET, text: "ENG-142 is due 2026-12-18", values: ["2026-12-18"] })
    expect(unread).toEqual([])
    expect(broughtUpToDate).toEqual([SUBJECT, SUBJECT, SUBJECT])
  })

  test("finds the issue by its key in small letters, and by a key it had before", () => {
    const bench = benchOf([trackedTicket(0, { key: "OPS-7" }), trackedTicket(1)])
    const { seams, broughtUpToDate } = reading(bench)

    expect(recordedLine(seams, { key: "eng-142", predicate: "owner" })).toEqual(OWNED)
    expect(recordedLine(seams, { key: "OPS-7", predicate: "owner" })).toEqual(OWNED)
    expect(broughtUpToDate).toEqual([SUBJECT, SUBJECT])
  })

  test("reads the record of a pull request its key names as it reads an issue's", () => {
    const object: ObjectRef = { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN }
    const bench = benchOf([numberFourteen("pull_request", 0)])
    const { seams, broughtUpToDate } = reading(bench)

    expect(recordedLine(seams, { key: "#14", predicate: "status" })).toEqual({ object, text: "#14 is open", values: ["open"] })
    expect(broughtUpToDate).toEqual([entityIdOf(object)])
  })

  test("says a person in the item's own words, whatever the accounts in use call them", () => {
    const bench = benchOf([trackedTicket(0), trackedTicket(1)])
    const { seams } = reading(bench)
    const before = recordedLine(seams, OWNER)

    append(bench, [person("u-theo", { displayName: "theodor brandt", handle: "theo", email: "theo@example.test" })])
    const owner = subjectTimeline(bench.db, SUBJECT)?.keys.find(({ predicate }) => predicate === "owner")

    expect(before).toEqual(OWNED)
    expect(owner?.current.map(({ text }) => text)).toEqual(["theodor brandt"])
    expect(recordedLine(seams, OWNER)).toEqual(OWNED)
  })

  test("says the record's owner while a weaker source proposes a newer one, and names what was replaced past a disputed stretch that ended", async () => {
    const bench = await trackedBench()
    const { seams } = reading(bench)
    const message: ObjectRef = { accountId: ACCOUNT, source: KICKOFF_MESSAGE.source, objectId: KICKOFF_MESSAGE.objectId }
    const jonas = identityIdOf(ACCOUNT, message.source, personRef(message.source, "u-jonas"))
    const key = { subjectId: SUBJECT, predicate: "owner" }
    // Read from the message: Jonas Keller owns the ticket from a moment on, in written words, which are weaker than the tracker's.
    const claimFrom = (at: string) => said({ key, object: message, value: jonas, text: "Jonas Keller", at, tier: TIERS.written })
    const now = new Date(NOW).toISOString()
    const before = recordedLine(seams, OWNER)

    replaceObjectClaims(bench.db, message, [claimFrom("2026-12-02T09:00:00.000Z")], now)
    const proposed = { history: ownerHistory(bench.db), line: recordedLine(seams, OWNER) }
    replaceObjectClaims(bench.db, message, [claimFrom("2026-11-25T09:00:00.000Z")], now)

    expect(before).toEqual(OWNED)
    expect(proposed).toEqual({
      history: [
        ["proposed", "Jonas Keller", null],
        ["asserted", "Theo Brandt", null],
        ["asserted", "Maya Okafor", HANDED_OVER]
      ],
      line: OWNED
    })
    expect(ownerHistory(bench.db)).toEqual([
      ["asserted", "Theo Brandt", null],
      ["disputed", "Jonas Keller", HANDED_OVER],
      ["asserted", "Maya Okafor", HANDED_OVER]
    ])
    expect(recordedLine(seams, OWNER)).toEqual(OWNED)
  })

  test.each([
    ["a key no stored issue has", "ENG-999", []],
    ["a person's name", "Maya Okafor", ["person"]],
    ["a sign alone, which names nothing", "#", []],
    ["a project's title that is written like a key", "Q4-2026", ["project"]]
  ] as const)("says nothing for %s, and brings nothing up to date", (_what, key, named) => {
    const project = document("project:q4", { title: "Q4-2026" }, { source: "linear" })
    const bench = benchOf([trackedTicket(0), trackedTicket(1), person("u-maya"), project])
    const { seams, broughtUpToDate } = reading(bench)

    expect(resolveName(bench.db, key).map((match) => (match.kind === "entity" ? match.type : match.kind))).toEqual(named)
    expect(recordedLine(seams, { key, predicate: "owner" })).toBeUndefined()
    expect(broughtUpToDate).toEqual([])
  })

  test("says nothing for a key that two issues have, each in a source of its own, and brings neither up to date", () => {
    const bench = benchOf([trackedTicket(0), trackedTicket(1), issue("7001#142", {}, { source: "github" })])
    const { seams, broughtUpToDate } = reading(bench)

    expect(resolveName(bench.db, "ENG-142")).toHaveLength(2)
    expect(recordedLine(seams, STATE)).toBeUndefined()
    expect(broughtUpToDate).toEqual([])
  })

  test("says nothing of a property the record holds no fact of: an owner with a name and no id, and a due date it never names", () => {
    const bench = benchOf([issue(TICKET.objectId, { fields: { status: "In Progress", assignee: "Bob" } })])
    const { seams, broughtUpToDate } = reading(bench)

    expect(recordedLine(seams, OWNER)).toBeUndefined()
    expect(recordedLine(seams, DUE_DATE)).toBeUndefined()
    expect(recordedLine(seams, STATE)).toEqual({ object: TICKET, text: "ENG-142 is In Progress", values: ["In Progress"] })
    expect(broughtUpToDate).toEqual([SUBJECT, SUBJECT, SUBJECT])
  })

  test("says that nobody owns it and that it has no due date where its record says so", () => {
    const object: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-143" }
    const fields = { status: "In Progress", assignee: null, dueDate: null }
    const bench = benchOf([issue(object.objectId, { key: "ENG-143", fields, refs: { assignee: [] } })])
    const { seams } = reading(bench)

    expect(recordedLine(seams, { key: "ENG-143", predicate: "owner" })).toEqual({ object, text: "ENG-143 is unassigned", values: [] })
    expect(recordedLine(seams, { key: "ENG-143", predicate: "due_date" })).toEqual({ object, text: "ENG-143 has no due date", values: [] })
  })

  test("says nothing of an issue whose account is on its way out, and brings nothing of it up to date", () => {
    const bench = benchOf([trackedTicket(0), trackedTicket(1)])
    const { seams, broughtUpToDate } = reading(bench)
    const before = recordedLine(seams, OWNER)

    disconnectAccount(bench, ACCOUNT)

    expect(before).toEqual(OWNED)
    expect(recordedLine(seams, OWNER)).toBeUndefined()
    expect(broughtUpToDate).toEqual([SUBJECT])
  })

  test("tells nothing as current of an item that went out of sight a moment ago, its reading not yet run", async () => {
    const bench = await trackedBench()
    const { seams, broughtUpToDate } = reading(bench)
    const before = recordedLine(seams, OWNER)

    append(bench, [removal("absent", trackedTicket(3), "2026-12-04T13:00:00.000Z")])
    const unread = recordedLine({ db: bench.db, bringUpToDate: () => {} }, OWNER)
    const read = recordedLine(seams, OWNER)
    const timeline = subjectTimeline(bench.db, SUBJECT)

    expect(before).toEqual(OWNED)
    // Until the absence is read the timeline holds what it held: what hides the item is that it is brought up to date.
    expect(unread).toEqual(OWNED)
    expect(read).toBeUndefined()
    expect(broughtUpToDate).toEqual([SUBJECT, SUBJECT])
    expect(timeline?.keys).toEqual([])
    expect(timeline?.subject.label).toBe("ENG-142")
  })

  test("lets what bringing up to date throws through", () => {
    const bench = benchOf([trackedTicket(0), trackedTicket(1)])
    const failure = new KurokoError("the record could not be read")
    const bringUpToDate: BringUpToDate = () => {
      throw failure
    }

    expect(() => recordedLine({ db: bench.db, bringUpToDate }, OWNER)).toThrow(failure)
  })
})
