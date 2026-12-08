import { describe, expect, test } from "vitest"
import {
  beginComparing,
  beginListing,
  beginSweep,
  confirmSweep,
  endSweep,
  endSweepReading,
  giveUpSweep,
  planSweep,
  putOffSweep,
  readSweep,
  setSweepDue,
  type Db,
  type StreamRef,
  type Sweep,
  type SweepPhase
} from "../../src/store/index"
import { ACCOUNT, append, at, connect, issue, openBench, OTHER_ACCOUNT, rows, storedEvents, type Bench } from "../ingest/support"

const ISSUES: StreamRef = { accountId: ACCOUNT, stream: "issues" }
// The same stream of the other account, and another stream of the same account.
const BESIDE: StreamRef[] = [
  { accountId: OTHER_ACCOUNT, stream: "issues" },
  { accountId: ACCOUNT, stream: "docs" }
]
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
  ["beginComparing", "listing", (db, ref) => beginComparing(db, ref, at(9))],
  ["endSweep", "comparing", (db, ref) => endSweep(db, ref, { phase: "held", dueAt: at(9 + DAY), at: at(9) })],
  ["giveUpSweep", "comparing", (db, ref) => giveUpSweep(db, ref, { error: "schema_drift", dueAt: at(9 + DAY), at: at(9) })],
  ["putOffSweep", "held", (db, ref) => putOffSweep(db, ref, { dueAt: at(9 + DAY), at: at(9) })],
  ["confirmSweep", "held", (db, ref) => confirmSweep(db, ref, { heldAt: ENDED_AT, dueAt: at(9 + DAY), at: at(9) })],
  ["endSweepReading", "reading", (db, ref) => endSweepReading(db, ref, at(9))]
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
