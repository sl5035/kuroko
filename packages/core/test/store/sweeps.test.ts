import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import {
  beginComparing,
  beginListing,
  beginSweep,
  clearSweepItems,
  compareStep,
  confirmSweep,
  endSweep,
  endSweepReading,
  forgetSweepItems,
  giveUpSweep,
  hasSweepItemsToRead,
  planSweep,
  putOffSweep,
  readSweep,
  saveFailure,
  setSweepDue,
  storeListedPage,
  streamsToReread,
  sweepItemsToRead,
  sweepsShown,
  type Db,
  type StreamRef,
  type Sweep,
  type SweepPhase
} from "../../src/store/index"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  issue,
  openBench,
  OTHER_ACCOUNT,
  removal,
  rows,
  storedEvents,
  type Bench
} from "../ingest/support"
import { planOf } from "./support"

const ISSUES: StreamRef = { accountId: ACCOUNT, stream: "issues" }
// The same stream of the other account, and another stream of the same account.
const BESIDE: StreamRef[] = [
  { accountId: OTHER_ACCOUNT, stream: "issues" },
  { accountId: ACCOUNT, stream: "docs" }
]
// Two streams of one account, as two teams of a tracker: an object read in one may be listed by the other.
const TEAM_A: StreamRef = { accountId: ACCOUNT, stream: "issues:A" }
const TEAM_B: StreamRef = { accountId: ACCOUNT, stream: "issues:B" }
// The source of the helpers' issues and comments, which a listing names and a comparison judges.
const SOURCE = "linear"
const DAY = 24 * 60
// A sweep a test stages is planned at minute 0 for minute 1, begins then, lists from minute 2, compares from minute 3, and is
// held or handed on at minute 4, next due a day later.
const FIRST_DUE = at(1)
const ENDED_AT = at(4)
const NEXT_DUE = at(4 + DAY)
// What a listing and a comparison leave on a sweep's row as they go.
const GATHERED = { cursor: { page: 3 }, position: "issue-7", judged: 30, missing: 4 }
const PLANNED: Sweep = {
  phase: "idle",
  dueAt: FIRST_DUE,
  startedSeq: null,
  cursor: null,
  position: null,
  judged: 0,
  missing: 0,
  heldAt: null,
  failed: null
}

// Each function that changes a sweep that is there, with what it is handed beside the stream and a phase in which it acts.
const WRITERS: [name: string, phase: SweepPhase, write: (db: Db, ref: StreamRef) => unknown][] = [
  ["setSweepDue", "idle", (db, ref) => setSweepDue(db, ref, { dueAt: at(9 + DAY), at: at(9) })],
  ["beginSweep", "held", (db, ref) => beginSweep(db, ref, at(9))],
  ["beginListing", "clearing", (db, ref) => beginListing(db, ref, at(9))],
  [
    "storeListedPage",
    "listing",
    (db, ref) => storeListedPage(db, ref, { source: SOURCE, objectIds: ["a"], cursor: { page: 2 }, at: at(9) })
  ],
  ["beginComparing", "listing", (db, ref) => beginComparing(db, ref, at(9))],
  ["compareStep", "comparing", (db, ref) => compareStep(db, ref, { source: SOURCE, kinds: ["issue"], limit: 2, at: at(9) })],
  ["endSweep", "comparing", (db, ref) => endSweep(db, ref, { phase: "held", dueAt: at(9 + DAY), at: at(9) })],
  ["giveUpSweep", "comparing", (db, ref) => giveUpSweep(db, ref, { error: "schema_drift", dueAt: at(9 + DAY), at: at(9) })],
  ["putOffSweep", "held", (db, ref) => putOffSweep(db, ref, { dueAt: at(9 + DAY), at: at(9) })],
  ["confirmSweep", "held", (db, ref) => confirmSweep(db, ref, { heldAt: ENDED_AT, dueAt: at(9 + DAY), at: at(9) })],
  ["endSweepReading", "reading", (db, ref) => endSweepReading(db, ref, at(9))]
]

// What a comparison of the source's issues in TEAM_A passes over, each stored beside an issue of the stream it judges.
const NOT_JUDGED: [what: string, store: (bench: Bench) => void][] = [
  ["an object of a kind that was not asked for", (bench) => readIn(bench, TEAM_A, [comment("comment-2", { parentId: "issue-1" })])],
  ["one of another source", (bench) => readIn(bench, TEAM_A, [issue("issue-2", {}, { source: "github" })])],
  ["one whose head names another stream", (bench) => readIn(bench, TEAM_B, [issue("issue-2")])],
  ["one that is out of sight", (bench) => removedIn(bench, TEAM_A, "absent", [issue("issue-2")])],
  ["a deleted one", (bench) => removedIn(bench, TEAM_A, "tombstone", [issue("issue-2")])]
]

// The two functions that write ids beside a change of the sweep's row, each with the phase it is called in.
const WRITTEN_WITH_THE_ROW: [name: string, phase: SweepPhase, write: (db: Db) => unknown][] = [
  ["storeListedPage", "listing", (db) => listPage(db, TEAM_A, ["issue-1", "issue-2"])],
  ["compareStep", "comparing", (db) => compareIssues(db, TEAM_A, 1_000)]
]

/** A bench with a second account beside the first. */
function openTwoAccounts(): Bench {
  const bench = openBench()
  connect(bench.db, OTHER_ACCOUNT)
  return bench
}

/** Plans the stream's sweep and takes it to `phase` through the store's own steps, one a minute from minute 0. */
function stage(db: Db, ref: StreamRef, phase: SweepPhase): void {
  planSweep(db, ref, { dueAt: FIRST_DUE, at: at(0) })
  if (phase === "idle") return
  beginSweep(db, ref, at(1))
  if (phase === "clearing") return
  beginListing(db, ref, at(2))
  if (phase === "listing") return
  beginComparing(db, ref, at(3))
  if (phase === "comparing") return
  endSweep(db, ref, { phase, dueAt: NEXT_DUE, at: ENDED_AT })
}

/** A store with two accounts, in which the sweep of ISSUES stands in `phase`. */
function sweepIn(phase: SweepPhase): Db {
  const { db } = openTwoAccounts()
  stage(db, ISSUES, phase)
  return db
}

/** Writes on a sweep's row by hand what its listing and comparison write as they go: a cursor, the last object looked at, the counts. */
function gathered(db: Db, { accountId, stream }: StreamRef): void {
  db.run(
    "UPDATE sweep SET cursor_json = ?, position = ?, judged = ?, missing = ? WHERE account_id = ? AND stream = ?",
    JSON.stringify(GATHERED.cursor),
    GATHERED.position,
    GATHERED.judged,
    GATHERED.missing,
    accountId,
    stream
  )
}

/** A sweep's row as the store holds it, with when it was last written. */
function rowOf(db: Db, { accountId, stream }: StreamRef): unknown {
  return db.get("SELECT * FROM sweep WHERE account_id = ? AND stream = ?", accountId, stream)
}

/** Stores events as one batch of the stream's read. */
function readIn(bench: Bench, { accountId, stream }: StreamRef, events: SourceEvent[]): void {
  append(bench, events, { accountId, stream })
}

/** Stores each event in the stream, then its removal at minute 5: the object's head names the stream and is out of sight or deleted. */
function removedIn(bench: Bench, ref: StreamRef, op: "absent" | "tombstone", events: SourceEvent[]): void {
  const removals = events.map((event) => removal(op, event, at(5)))
  readIn(bench, ref, events)
  readIn(bench, ref, removals)
}

/** The helpers' issue of each id. */
function issuesOf(...objectIds: string[]): SourceEvent[] {
  return objectIds.map((objectId) => issue(objectId))
}

/** Stores one page of the stream's listing, which names `objectIds` and is followed by `{ page }`. */
function listPage(db: Db, ref: StreamRef, objectIds: readonly string[], page = 2): number {
  return storeListedPage(db, ref, { source: SOURCE, objectIds, cursor: { page }, at: at(2) })
}

/** Takes the stream's sweep through a listing of one page that named `objectIds`, to the start of its comparison. */
function compareAfterListing(db: Db, ref: StreamRef, objectIds: readonly string[]): void {
  stage(db, ref, "listing")
  listPage(db, ref, objectIds)
  beginComparing(db, ref, at(3))
}

/** One step of the stream's comparison, over the source's objects of `kinds`: its issues unless told. */
function compareIssues(db: Db, ref: StreamRef, limit: number, kinds: readonly string[] = ["issue"]): boolean {
  return compareStep(db, ref, { source: SOURCE, kinds, limit, at: at(5) })
}

/** What the stream's sweep gathered: each id with what was found of it, in the order of the ids. */
function foundIn(db: Db, { accountId, stream }: StreamRef): [objectId: string, found: string][] {
  return db
    .all<{ objectId: string; found: string }>(
      "SELECT object_id AS objectId, found FROM sweep_item WHERE account_id = ? AND stream = ? ORDER BY object_id",
      accountId,
      stream
    )
    .map(({ objectId, found }) => [objectId, found])
}

describe("how a stream's sweep stands", () => {
  test("a stream nobody planned a sweep for has none", () => {
    const { db } = openTwoAccounts()
    for (const ref of BESIDE) planSweep(db, ref, { dueAt: FIRST_DUE, at: at(0) })

    expect(readSweep(db, ISSUES)).toBeUndefined()
    expect(BESIDE.map((ref) => readSweep(db, ref))).toEqual([PLANNED, PLANNED])
  })

  test("a first sweep is planned once: a second plan changes nothing", () => {
    const { db } = openTwoAccounts()
    planSweep(db, ISSUES, { dueAt: FIRST_DUE, at: at(0) })
    const before = rows(db, "sweep")

    planSweep(db, ISSUES, { dueAt: at(30), at: at(9) })

    expect(readSweep(db, ISSUES)).toEqual(PLANNED)
    expect(rows(db, "sweep")).toEqual(before)
  })

  test("the due time of a stream no sweep was planned for plans one, idle until then", () => {
    const { db } = openTwoAccounts()

    const set = setSweepDue(db, ISSUES, { dueAt: at(9 + DAY), at: at(9) })

    expect(set).toBe(true)
    expect(readSweep(db, ISSUES)).toEqual({ ...PLANNED, dueAt: at(9 + DAY) })
  })

  test.each(["idle", "held", "reading"] as const)("the due time of a sweep that is %s is set, and nothing else of it changes", (phase) => {
    const db = sweepIn(phase)
    gathered(db, ISSUES)
    const before = readSweep(db, ISSUES)

    const set = setSweepDue(db, ISSUES, { dueAt: at(9 + DAY), at: at(9) })

    expect(set).toBe(true)
    expect(readSweep(db, ISSUES)).toEqual({ ...before, dueAt: at(9 + DAY) })
  })

  test.each(["clearing", "listing", "comparing"] as const)("the due time of a sweep that is %s is left as it is: it goes on", (phase) => {
    const db = sweepIn(phase)
    const before = rows(db, "sweep")

    const set = setSweepDue(db, ISSUES, { dueAt: at(9 + DAY), at: at(9) })

    expect(set).toBe(false)
    expect(rows(db, "sweep")).toEqual(before)
  })

  test("a new sweep gives up what the last one found", () => {
    const db = sweepIn("held")
    gathered(db, ISSUES)
    const before = readSweep(db, ISSUES)

    beginSweep(db, ISSUES, at(9))

    expect(before).toEqual({ ...PLANNED, ...GATHERED, phase: "held", dueAt: NEXT_DUE, startedSeq: 0, heldAt: ENDED_AT })
    expect(readSweep(db, ISSUES)).toEqual({ ...PLANNED, phase: "clearing", dueAt: NEXT_DUE })
  })

  test("a listing begins at the log's last place", () => {
    const bench = openTwoAccounts()
    stage(bench.db, ISSUES, "listing")
    const onAnEmptyLog = readSweep(bench.db, ISSUES)?.startedSeq
    append(bench, [issue("issue-1"), issue("issue-2"), issue("issue-3")])
    const stored = storedEvents(bench.db).map((event) => event.seq)
    beginSweep(bench.db, ISSUES, at(9))

    beginListing(bench.db, ISSUES, at(10))

    expect(onAnEmptyLog).toBe(0)
    expect(stored).toHaveLength(3)
    expect(readSweep(bench.db, ISSUES)).toEqual({ ...PLANNED, phase: "listing", startedSeq: Math.max(...stored) })
  })

  test("a comparison begins with nothing judged", () => {
    const db = sweepIn("listing")
    gathered(db, ISSUES)

    beginComparing(db, ISSUES, at(9))

    expect(readSweep(db, ISSUES)).toEqual({ ...PLANNED, phase: "comparing", startedSeq: 0, cursor: GATHERED.cursor })
  })

  test("a sweep that ends held says since when, and any other does not", () => {
    const ended = (["held", "reading", "idle"] as const).map((phase) => {
      const db = sweepIn("comparing")
      gathered(db, ISSUES)
      endSweep(db, ISSUES, { phase, dueAt: at(9 + DAY), at: at(9) })
      return readSweep(db, ISSUES)
    })

    const compared = { ...PLANNED, ...GATHERED, dueAt: at(9 + DAY), startedSeq: 0 }
    expect(ended).toEqual([
      { ...compared, phase: "held", heldAt: at(9) },
      { ...compared, phase: "reading" },
      { ...compared, phase: "idle" }
    ])
  })

  test("a held sweep is confirmed by the time it was held at, once", () => {
    const db = sweepIn("held")
    gathered(db, ISSUES)
    const held = readSweep(db, ISSUES)
    const confirm = (heldAt: string): boolean => confirmSweep(db, ISSUES, { heldAt, dueAt: at(9 + DAY), at: at(9) })
    const before = rows(db, "sweep")

    const answers = [confirm(at(3))]
    const afterAnotherTime = rows(db, "sweep")
    answers.push(confirm(ENDED_AT))
    const confirmed = { sweep: readSweep(db, ISSUES), rows: rows(db, "sweep") }
    answers.push(confirm(ENDED_AT))

    expect(answers).toEqual([false, true, false])
    expect(afterAnotherTime).toEqual(before)
    expect(confirmed.sweep).toEqual({ ...held, phase: "reading", dueAt: at(9 + DAY), heldAt: null })
    expect(rows(db, "sweep")).toEqual(confirmed.rows)
  })

  test("the re-read's last word ends a sweep that is being read, and no other", () => {
    const reading = sweepIn("reading")
    const before = readSweep(reading, ISSUES)
    const others = (["held", "listing"] as const).map((phase) => sweepIn(phase))
    const othersBefore = others.map((db) => rows(db, "sweep"))

    for (const db of [reading, ...others]) endSweepReading(db, ISSUES, at(9))

    expect(readSweep(reading, ISSUES)).toEqual({ ...before, phase: "idle" })
    expect(others.map((db) => rows(db, "sweep"))).toEqual(othersBefore)
  })

  test.each<[phase: SweepPhase, after: SweepPhase, heldAt: string | null]>([
    ["clearing", "idle", null],
    ["listing", "idle", null],
    ["comparing", "idle", null],
    ["idle", "idle", null],
    ["held", "held", ENDED_AT],
    ["reading", "reading", null]
  ])("a sweep given up while it is %s is %s, shows its failure, and is next due when it was told", (phase, after, heldAt) => {
    const db = sweepIn(phase)
    gathered(db, ISSUES)
    const before = readSweep(db, ISSUES)

    giveUpSweep(db, ISSUES, { error: "schema_drift", dueAt: at(9 + DAY), at: at(9) })

    expect(before).toMatchObject(GATHERED)
    expect(readSweep(db, ISSUES)).toEqual({
      ...before,
      phase: after,
      dueAt: at(9 + DAY),
      heldAt,
      failed: { at: at(9), error: "schema_drift" }
    })
  })

  test("a failure stays shown until a sweep ends compared or held", () => {
    const db = sweepIn("held")
    const shown = (): unknown[] => [readSweep(db, ISSUES)?.phase, readSweep(db, ISSUES)?.failed]
    giveUpSweep(db, ISSUES, { error: "stream_gone", dueAt: at(10 + DAY), at: at(10) })

    const kept = [
      () => confirmSweep(db, ISSUES, { heldAt: ENDED_AT, dueAt: at(11 + DAY), at: at(11) }),
      () => endSweepReading(db, ISSUES, at(12)),
      () => putOffSweep(db, ISSUES, { dueAt: at(13 + DAY), at: at(13) }),
      () => planSweep(db, ISSUES, { dueAt: at(14), at: at(14) }),
      () => setSweepDue(db, ISSUES, { dueAt: at(15), at: at(14) }),
      () => beginSweep(db, ISSUES, at(15)),
      () => beginListing(db, ISSUES, at(16)),
      () => beginComparing(db, ISSUES, at(17))
    ].map((step) => {
      step()
      return shown()
    })
    giveUpSweep(db, ISSUES, { error: "schema_drift", dueAt: at(18 + DAY), at: at(18) })
    const second = shown()
    const cleared = (["idle", "reading", "held"] as const).map((phase, n) => {
      giveUpSweep(db, ISSUES, { error: "cursor_expired", dueAt: at(20 + DAY), at: at(20 + n) })
      endSweep(db, ISSUES, { phase, dueAt: at(30 + DAY), at: at(30 + n) })
      return shown()
    })

    const first = { at: at(10), error: "stream_gone" }
    expect(kept).toEqual([
      ["reading", first],
      ["idle", first],
      ["idle", first],
      ["idle", first],
      ["idle", first],
      ["clearing", first],
      ["listing", first],
      ["comparing", first]
    ])
    expect(second).toEqual(["idle", { at: at(18), error: "schema_drift" }])
    expect(cleared).toEqual([
      ["idle", null],
      ["reading", null],
      ["held", null]
    ])
  })

  test("a sweep with nothing to compare is put off, idle and without its hold", () => {
    const db = sweepIn("held")
    gathered(db, ISSUES)
    const before = readSweep(db, ISSUES)

    putOffSweep(db, ISSUES, { dueAt: at(9 + DAY), at: at(9) })

    expect(before).toMatchObject({ phase: "held", heldAt: ENDED_AT })
    expect(readSweep(db, ISSUES)).toEqual({ ...before, phase: "idle", dueAt: at(9 + DAY), heldAt: null })
  })

  test.each(WRITERS)(
    "%s changes the sweep of the stream it is given, of the account it is given and of no other",
    (_name, phase, write) => {
      const { db } = openTwoAccounts()
      // The same sweep in three places, so that a statement that missed either name would change one beside it too.
      for (const ref of [ISSUES, ...BESIDE]) stage(db, ref, phase)
      const before = [ISSUES, ...BESIDE].map((ref) => rowOf(db, ref))

      write(db, ISSUES)

      const [written, ...beside] = [ISSUES, ...BESIDE].map((ref) => rowOf(db, ref))
      expect(written).not.toEqual(before[0])
      expect(written).toMatchObject({ updated_at: at(9) })
      expect(beside).toEqual(before.slice(1))
    }
  )
})

describe("the ids a sweep gathers", () => {
  test("a page is stored with its cursor, each id once, and says how many of its ids were new", () => {
    const { db } = openTwoAccounts()
    stage(db, TEAM_A, "listing")

    const first = listPage(db, TEAM_A, ["a", "b", "a"], 2)
    const stored = { found: foundIn(db, TEAM_A), cursor: readSweep(db, TEAM_A)?.cursor }
    const again = listPage(db, TEAM_A, ["a", "b", "a"], 2)
    const next = listPage(db, TEAM_A, ["b", "c"], 3)

    expect([first, again, next]).toEqual([2, 0, 1])
    expect(stored).toEqual({
      found: [
        ["a", "listed"],
        ["b", "listed"]
      ],
      cursor: { page: 2 }
    })
    expect(foundIn(db, TEAM_A)).toEqual([
      ["a", "listed"],
      ["b", "listed"],
      ["c", "listed"]
    ])
    expect(readSweep(db, TEAM_A)?.cursor).toEqual({ page: 3 })
  })

  test("an id whose object is out of sight is noted as hidden, whatever stream its head names", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, [issue("issue-1")])
    removedIn(bench, TEAM_A, "tombstone", [issue("issue-2")])
    removedIn(bench, TEAM_B, "absent", [issue("issue-3")])
    // Out of sight only as another source's object, and in the other account: neither is the object this listing names.
    removedIn(bench, TEAM_A, "absent", [issue("issue-5", {}, { source: "github" })])
    removedIn(bench, { ...TEAM_A, accountId: OTHER_ACCOUNT }, "absent", [issue("issue-5")])
    stage(bench.db, TEAM_A, "listing")

    listPage(bench.db, TEAM_A, ["issue-1", "issue-2", "issue-3", "issue-4", "issue-5"])

    expect(foundIn(bench.db, TEAM_A)).toEqual([
      ["issue-1", "listed"],
      ["issue-2", "listed"],
      ["issue-3", "hidden"],
      ["issue-4", "listed"],
      ["issue-5", "listed"]
    ])
    // An id the store never held, issue-4, is read by nothing.
    expect(sweepItemsToRead(bench.db, TEAM_A, { source: SOURCE, limit: 50 })).toEqual([
      { objectId: "issue-3", kind: "issue", found: "hidden" }
    ])
  })

  test("emptying takes so many rows of the stream and no other", () => {
    const { db } = openTwoAccounts()
    for (const ref of [ISSUES, ...BESIDE]) stage(db, ref, "listing")
    listPage(db, ISSUES, ["a", "b", "c", "d", "e"])
    for (const ref of BESIDE) listPage(db, ref, ["a", "b"])

    const taken = [clearSweepItems(db, ISSUES, 3), clearSweepItems(db, ISSUES, 3), clearSweepItems(db, ISSUES, 3)]

    expect(taken).toEqual([3, 2, 0])
    expect([ISSUES, ...BESIDE].map((ref) => foundIn(db, ref).length)).toEqual([0, 2, 2])
  })

  test("a comparison notes each live object the listing did not name, a step at a time", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, issuesOf("issue-1", "issue-2", "issue-3", "issue-4", "issue-5"))
    compareAfterListing(bench.db, TEAM_A, ["issue-1", "issue-3", "issue-5"])
    // What the sweeps of another stream, and of the same stream of the other account, gathered is no listing of this one.
    for (const ref of [TEAM_B, { ...TEAM_A, accountId: OTHER_ACCOUNT }]) listPage(bench.db, ref, ["issue-2", "issue-4"])

    const steps = [1, 2, 3].map(() => [compareIssues(bench.db, TEAM_A, 2), readSweep(bench.db, TEAM_A)?.judged])

    expect(steps).toEqual([
      [false, 2],
      [false, 4],
      [true, 5]
    ])
    expect(readSweep(bench.db, TEAM_A)).toMatchObject({ phase: "comparing", position: "issue-5", judged: 5, missing: 2 })
    expect(foundIn(bench.db, TEAM_A)).toEqual([
      ["issue-1", "listed"],
      ["issue-2", "missing"],
      ["issue-3", "listed"],
      ["issue-4", "missing"],
      ["issue-5", "listed"]
    ])
  })

  test("a stream of exactly a step's objects takes one step more, which finds none", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, issuesOf("issue-1", "issue-2", "issue-3", "issue-4"))
    compareAfterListing(bench.db, TEAM_A, ["issue-1", "issue-3"])

    const steps = [1, 2].map(() => [compareIssues(bench.db, TEAM_A, 4), readSweep(bench.db, TEAM_A)?.judged])

    expect(steps).toEqual([
      [false, 4],
      [true, 4]
    ])
    expect(readSweep(bench.db, TEAM_A)).toMatchObject({ position: "issue-4", judged: 4, missing: 2 })
  })

  test("judges nothing that was stored after the listing began", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, [issue("issue-1"), issue("issue-2")])
    stage(bench.db, TEAM_A, "listing")
    // A new issue, and a newer version of one stored before: the listing may have gone past where either would be named.
    readIn(bench, TEAM_A, [issue("issue-3"), issue("issue-2", {}, { occurredAt: at(9) })])
    beginComparing(bench.db, TEAM_A, at(10))

    const last = compareIssues(bench.db, TEAM_A, 1_000)

    expect(last).toBe(true)
    expect(readSweep(bench.db, TEAM_A)).toMatchObject({ judged: 1, missing: 1 })
    expect(foundIn(bench.db, TEAM_A)).toEqual([["issue-1", "missing"]])
  })

  test.each(NOT_JUDGED)("does not judge %s", (_what, store) => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, [issue("issue-1")])
    store(bench)
    compareAfterListing(bench.db, TEAM_A, [])

    const last = compareIssues(bench.db, TEAM_A, 1_000)

    expect(last).toBe(true)
    expect(readSweep(bench.db, TEAM_A)).toMatchObject({ judged: 1, missing: 1 })
    expect(foundIn(bench.db, TEAM_A)).toEqual([["issue-1", "missing"]])
  })

  test("compares nothing for no kinds, nor in a stream no sweep was planned for", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, [issue("issue-1")])
    readIn(bench, TEAM_B, [issue("issue-2")])
    compareAfterListing(bench.db, TEAM_A, [])
    const before = rows(bench.db, "sweep")

    const answers = [compareIssues(bench.db, TEAM_A, 1_000, []), compareIssues(bench.db, TEAM_B, 1_000)]

    expect(answers).toEqual([true, true])
    expect(readSweep(bench.db, TEAM_A)).toMatchObject({ position: null, judged: 0, missing: 0 })
    expect(rows(bench.db, "sweep")).toEqual(before)
    expect(rows(bench.db, "sweep_item")).toEqual([])
  })

  test.each(WRITTEN_WITH_THE_ROW)(
    "%s writes no id where the sweep's row cannot be written: the two are one transaction",
    (_name, phase, write) => {
      const bench = openTwoAccounts()
      readIn(bench, TEAM_A, [issue("issue-1"), issue("issue-2")])
      stage(bench.db, TEAM_A, phase)
      const before = rows(bench.db, "sweep")
      bench.db.exec("CREATE TRIGGER refuse_sweep BEFORE UPDATE ON sweep BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

      expect(() => write(bench.db)).toThrow("refused by the test")

      expect(rows(bench.db, "sweep")).toEqual(before)
      expect(rows(bench.db, "sweep_item")).toEqual([])
    }
  )

  test("hands on what is missing and what is hidden, in the order of the ids, each with the kind of its head", () => {
    const bench = openTwoAccounts()
    const { db } = bench
    readIn(bench, TEAM_A, [comment("comment-1", { parentId: "issue-1" }), ...issuesOf("issue-1", "issue-4", "issue-5", "issue-6")])
    removedIn(bench, TEAM_B, "absent", [issue("issue-3")])
    stage(db, TEAM_A, "listing")
    // The listing names issue-3, which TEAM_B holds out of sight, and two issues the store never held.
    listPage(db, TEAM_A, ["issue-1", "issue-3", "issue-5", "issue-6", "issue-8", "issue-9"])
    beginComparing(db, TEAM_A, at(3))
    compareIssues(db, TEAM_A, 1_000, ["comment", "issue"])

    const firstTwo = sweepItemsToRead(db, TEAM_A, { source: SOURCE, limit: 2 })
    const handedOn = sweepItemsToRead(db, TEAM_A, { source: SOURCE, limit: 5 })
    const told = hasSweepItemsToRead(db, TEAM_A)
    const asked = handedOn.map((item) => item.objectId)
    forgetSweepItems(db, TEAM_A, asked)
    const toldOnceForgotten = hasSweepItemsToRead(db, TEAM_A)
    // Written by hand: no listing notes as hidden an id the store holds out of sight under another source alone.
    removedIn(bench, TEAM_A, "absent", [issue("issue-2", {}, { source: "github" })])
    db.run("INSERT INTO sweep_item (account_id, stream, object_id, found) VALUES (?, ?, 'issue-2', 'hidden')", ACCOUNT, TEAM_A.stream)

    expect(handedOn).toEqual([
      { objectId: "comment-1", kind: "comment", found: "missing" },
      { objectId: "issue-3", kind: "issue", found: "hidden" },
      { objectId: "issue-4", kind: "issue", found: "missing" }
    ])
    expect(firstTwo).toEqual(handedOn.slice(0, 2))
    expect([told, toldOnceForgotten]).toEqual([true, false])
    expect(sweepItemsToRead(db, TEAM_A, { source: SOURCE, limit: 5 })).toEqual([])
  })

  test("hands on no missing object that another read has moved since, and no hidden one that is hidden no more", () => {
    const bench = openTwoAccounts()
    const { db } = bench
    readIn(bench, TEAM_A, issuesOf("issue-1", "issue-2", "issue-3"))
    removedIn(bench, TEAM_A, "absent", [issue("issue-4")])
    compareAfterListing(db, TEAM_A, ["issue-4"])
    compareIssues(db, TEAM_A, 1_000)
    const gathered = foundIn(db, TEAM_A)
    const before = sweepItemsToRead(db, TEAM_A, { source: SOURCE, limit: 50 })

    readIn(bench, TEAM_B, [issue("issue-1", {}, { occurredAt: at(9) })])
    readIn(bench, TEAM_A, [
      issue("issue-2", {}, { occurredAt: at(9) }),
      removal("absent", issue("issue-3"), at(9)),
      issue("issue-4", {}, { occurredAt: at(9) })
    ])

    expect(gathered).toEqual([
      ["issue-1", "missing"],
      ["issue-2", "missing"],
      ["issue-3", "missing"],
      ["issue-4", "hidden"]
    ])
    expect(before.map((item) => item.objectId)).toEqual(["issue-1", "issue-2", "issue-3", "issue-4"])
    expect(sweepItemsToRead(db, TEAM_A, { source: SOURCE, limit: 50 })).toEqual([])
    expect(foundIn(db, TEAM_A)).toEqual(gathered)
  })

  test("tells and forgets what was gathered of the stream it is given alone", () => {
    const bench = openTwoAccounts()
    // Out of sight in both accounts, so that a listing of any of the three streams notes it as hidden.
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) removedIn(bench, { accountId, stream: "issues:C" }, "absent", [issue("issue-9")])
    for (const ref of [ISSUES, ...BESIDE]) stage(bench.db, ref, "listing")
    listPage(bench.db, ISSUES, ["issue-1", "issue-2"])
    for (const ref of BESIDE) listPage(bench.db, ref, ["issue-1", "issue-9"])
    const told = [ISSUES, ...BESIDE].map((ref) => hasSweepItemsToRead(bench.db, ref))

    forgetSweepItems(bench.db, ISSUES, ["issue-1", "issue-9"])

    expect(told).toEqual([false, true, true])
    expect([ISSUES, ...BESIDE].map((ref) => foundIn(bench.db, ref))).toEqual([
      [["issue-2", "listed"]],
      [
        ["issue-1", "listed"],
        ["issue-9", "hidden"]
      ],
      [
        ["issue-1", "listed"],
        ["issue-9", "hidden"]
      ]
    ])
  })

  test("each of the two readers uses its index", () => {
    const bench = openTwoAccounts()
    readIn(bench, TEAM_A, [issue("issue-1")])
    compareAfterListing(bench.db, TEAM_A, [])

    const comparison = planOf(bench.db, (noting) => compareIssues(noting, TEAM_A, 1_000))
    const handOver = planOf(bench.db, (noting) => sweepItemsToRead(noting, TEAM_A, { source: SOURCE, limit: 50 }))

    expect(comparison).toMatch(/SEARCH h USING INDEX object_head_stream \(account_id=\? AND stream=\? AND source=\? AND object_id>\?\)/)
    expect(handOver).toMatch(/SEARCH s USING INDEX sweep_item_to_read \(account_id=\? AND stream=\?\)/)
    // Each takes the ids in the order its index holds them: neither sorts what it found.
    expect(`${comparison} || ${handOver}`).not.toMatch(/TEMP B-TREE/)
  })
})

describe("what is to be read again by id", () => {
  test("the streams with something to read again are those with an item set aside for a time and those whose sweep handed items on", () => {
    const { db } = openTwoAccounts()
    const of = (stream: string, accountId = ACCOUNT): StreamRef => ({ accountId, stream })
    const setAside = (ref: StreamRef, nextAt: string | null): void =>
      saveFailure(
        db,
        { ...ref, source: SOURCE, kind: "issue", objectId: "issue-1" },
        { reason: "unreadable_item", attempts: 2, at: at(0), nextAt }
      )
    setAside(of("set-aside"), at(30))
    setAside(of("given-up"), null)
    stage(db, of("reading"), "reading")
    stage(db, of("held"), "held")
    stage(db, of("idle"), "idle")
    setAside(of("both"), at(30))
    stage(db, of("both"), "reading")
    // The other account's, under names that ACCOUNT's answer does not hold.
    setAside(of("elsewhere-set-aside", OTHER_ACCOUNT), at(30))
    stage(db, of("elsewhere-reading", OTHER_ACCOUNT), "reading")

    expect(streamsToReread(db, ACCOUNT)).toEqual(["both", "reading", "set-aside"])
    expect(streamsToReread(db, "acct-unknown")).toEqual([])
  })
})

describe("what the list of sources shows of the sweeps", () => {
  test("shows the held and the given-up sweeps of one account by their stream", () => {
    const { db } = openTwoAccounts()
    const of = (stream: string, accountId = ACCOUNT): StreamRef => ({ accountId, stream })
    stage(db, of("held"), "held")
    gathered(db, of("held"))
    stage(db, of("given-up"), "listing")
    giveUpSweep(db, of("given-up"), { error: "schema_drift", dueAt: at(9 + DAY), at: at(9) })
    // As a stream whose own read was refused leaves its held sweep: it stands, and the day's sweep is given up beside it.
    stage(db, of("blocked"), "held")
    gathered(db, of("blocked"))
    giveUpSweep(db, of("blocked"), { error: "forbidden", dueAt: at(10 + DAY), at: at(10) })
    stage(db, of("idle"), "idle")
    stage(db, of("confirmed"), "held")
    confirmSweep(db, of("confirmed"), { heldAt: ENDED_AT, dueAt: at(9 + DAY), at: at(9) })
    stage(db, of("held", OTHER_ACCOUNT), "held")

    const held = { at: ENDED_AT, missing: GATHERED.missing, of: GATHERED.judged }
    expect(sweepsShown(db, ACCOUNT)).toEqual(
      new Map([
        ["held", { held, failed: null }],
        ["given-up", { held: null, failed: { at: at(9), error: "schema_drift" } }],
        ["blocked", { held, failed: { at: at(10), error: "forbidden" } }]
      ])
    )
    expect(sweepsShown(db, "acct-unknown")).toEqual(new Map())
  })
})
