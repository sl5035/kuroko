import { describe, expect, test } from "vitest"
import type { GoneItem, ItemFailure, Reading, SourceEvent } from "../../src/connectors/contract"
import { AccountBeingRemovedError, appendBatch, appendReading, eventIdOf, type AppendResult } from "../../src/ingest/append"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { drain } from "../../src/ingest/jobs"
import { entityIdOf } from "../../src/ledger/ids"
import { KurokoError } from "../../src/platform/errors"
import {
  finishAnswer,
  insertAnswer,
  markStreamOk,
  newestVersion,
  readAnswer,
  readHead,
  readPlacement,
  type NewestVersion
} from "../../src/store"
import {
  ACCOUNT,
  afterMs,
  append,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  HOUR,
  issue,
  line,
  message,
  MINUTE,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  OTHER_ACCOUNT,
  person,
  queuedUnits,
  refuseObject,
  removal,
  rows,
  SECOND,
  storedChunks,
  storedEvents,
  STREAM,
  type Bench
} from "./support"

/** The source of the made-up tracker, whose issues the readings here are of. */
const TRACKER = "linear"
const WRITTEN_TABLES = ["source_event", "object_head", "job", "sync_stream", "sync_failure"] as const
const STORED_NOTHING: AppendResult = { inserted: 0, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] }

/** The id under which the timeline holds one of the tracker's issues: a deletion that erases the issue names it as changed. */
function thing(objectId = "issue-1"): string {
  return entityIdOf({ accountId: ACCOUNT, source: TRACKER, objectId })
}

/** Appends a reading to the bench's account. What `part` leaves out is empty, and the reading is timed at the start. */
function read(
  bench: Bench,
  part: Partial<Reading>,
  rest: { stream?: string; source?: string; holdAtFirstFailure?: boolean } = {}
): AppendResult {
  const { stream = STREAM, source = TRACKER, holdAtFirstFailure } = rest
  const reading: Reading = { events: [], gone: [], failures: [], at: at(0), ...part }
  return appendReading(bench, { accountId: ACCOUNT, stream, source, reading, holdAtFirstFailure })
}

/** What a read by id says of an issue the tracker no longer shows. */
function gone(how: GoneItem["how"], objectId = "issue-1"): GoneItem {
  return { objectId, kind: "issue", how }
}

function unreadable(objectId: string): ItemFailure {
  return { source: TRACKER, kind: "issue", objectId, reason: "unreadable_item" }
}

function head(bench: Bench, objectId: string) {
  return readHead(bench.db, { accountId: ACCOUNT, source: TRACKER, objectId })
}

/** What a caller reads after an append to learn whether an object is gone: the count of what was inserted does not say. */
function newest(bench: Bench, objectId: string): NewestVersion | undefined {
  return newestVersion(bench.db, { accountId: ACCOUNT, source: TRACKER, objectId })
}

function isLive(bench: Bench, objectId: string): boolean {
  return readPlacement(bench.db, { accountId: ACCOUNT, source: TRACKER, objectId }) !== undefined
}

/** The log, oldest first: what each event did, what its version is called, and whether it still holds content. */
function log(bench: Bench): [op: string, sourceVersion: string, content: boolean][] {
  return storedEvents(bench.db).map((event) => [event.op, event.sourceVersion, event.payload !== null])
}

function failures(bench: Bench) {
  return bench.db.all<{ objectId: string }>(
    "SELECT object_id AS objectId, attempts, last_at AS lastAt, next_at AS nextAt FROM sync_failure ORDER BY object_id"
  )
}

function jobs(bench: Bench) {
  return bench.db.all("SELECT kind, run_at AS runAt FROM job ORDER BY kind")
}

function written(bench: Bench) {
  return WRITTEN_TABLES.map((table) => rows(bench.db, table))
}

/** A bench in which the tracker's `issue-1`, stored as it was at the start, went out of sight at `since`. */
function outOfSightSince(since: string): Bench {
  const bench = openBench()
  append(bench, [issue("issue-1")])
  read(bench, { gone: [gone("hidden")], at: since })
  return bench
}

/** A bench in which `issue-1` went out of sight at minute 3, and a reading timed at minute 2 then said it was deleted. */
function deletedBehindItsAbsence(): Bench {
  const bench = outOfSightSince(at(3))
  // The reading's time is earlier than the absence, so the tombstone is stored behind it and the head stays the absence.
  read(bench, { gone: [gone("deleted")], at: at(2) })
  return bench
}

describe("appendReading", () => {
  test("leaves the stream's row as it was, and makes none for a stream that has no row", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")], { cursor: { page: 3 } })
    bench.clock.advance(MINUTE)
    markStreamOk(bench.db, { accountId: ACCOUNT, stream: STREAM }, { windowEnd: at(0), at: at(1) })
    bench.clock.advance(5 * MINUTE)
    const before = rows(bench.db, "sync_stream")

    const stored = read(bench, { events: [issue("issue-2")], gone: [gone("hidden")], failures: [unreadable("issue-9")], at: at(4) })
    const elsewhere = read(bench, { events: [issue("issue-3")], at: at(4) }, { stream: "team:another" })

    expect(stored).toEqual({ inserted: 2, duplicates: 0, failures: 1, erasedAnswers: [], changedSubjects: [] })
    expect(elsewhere).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(before).toEqual([
      {
        account_id: ACCOUNT,
        stream: STREAM,
        cursor_json: '{"page":3}',
        window_end: at(0),
        last_ok_at: at(1),
        last_error: null,
        updated_at: at(1),
        reconcile: 0,
        unavailable_runs: 0,
        blocked_by: null
      }
    ])
    expect(rows(bench.db, "sync_stream")).toEqual(before)
  })

  test("stores its events as a batch stores them: the same events under the same ids, the same heads, jobs, failures and counts", () => {
    const wrong = { ...message("m2"), visibility: "everyone" } as unknown as SourceEvent
    const events = [message("m1"), issue("issue-1"), comment("c1"), document("doc-1"), person("u-maya"), line(3), wrong]
    const asBatch = openBench()
    const asReading = openBench()

    const counts = [append(asBatch, [...events, removal("tombstone", message("m1"), at(2))])]
    counts.push(read(asReading, { events: [...events, removal("tombstone", message("m1"), at(2))], at: at(2) }))

    expect(counts[0]).toEqual({ inserted: 7, duplicates: 0, failures: 1, erasedAnswers: [], changedSubjects: [] })
    expect(counts[1]).toEqual(counts[0])
    for (const table of ["source_event", "object_head", "job", "sync_failure"] as const) {
      expect(rows(asReading.db, table)).toEqual(rows(asBatch.db, table))
    }
    expect(queuedUnits(asReading.db).map((job) => job.unitKey)).toEqual([
      "doc:doc-1",
      "meeting:meeting-1:0",
      "object:c1",
      "object:issue-1",
      `window:C-launch:${at(0)}`
    ])
  })

  test("refuses content of another kind under a known id as a batch does: one failure of that item, and the object stays what it was", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    const before = [rows(bench.db, "source_event"), rows(bench.db, "object_head"), rows(bench.db, "job")]

    const stored = read(bench, { events: [document("issue-1", {}, { source: TRACKER, occurredAt: at(4) })], at: at(4) })

    expect(stored).toEqual({ ...STORED_NOTHING, failures: 1 })
    expect(bench.db.all("SELECT source, kind, object_id AS objectId, reason, attempts FROM sync_failure")).toEqual([
      { source: TRACKER, kind: "document", objectId: "issue-1", reason: "kind_changed", attempts: 1 }
    ])
    expect([rows(bench.db, "source_event"), rows(bench.db, "object_head"), rows(bench.db, "job")]).toEqual(before)
  })

  test("follows an issue that its source made a pull request, as a batch does: the pull request a reading shows under the issue's id is stored, and the head, the unit and the reading of facts asked for are its own", async () => {
    const bench = openBench()
    const item = { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN }
    append(bench, [numberFourteen("issue", 1)])
    await deriveQueued(bench)
    await drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })

    const stored = read(bench, { events: [numberFourteen("pull_request", 5)], at: at(5) }, { source: "github" })

    expect(stored).toEqual({ ...STORED_NOTHING, inserted: 1 })
    expect(rows(bench.db, "sync_failure")).toEqual([])
    expect(bench.db.all("SELECT kind FROM source_event ORDER BY seq")).toEqual([{ kind: "issue" }, { kind: "pull_request" }])
    expect(readHead(bench.db, item)).toMatchObject({ kind: "pull_request", op: "upsert", latestSeq: 2, occurredAt: at(5) })
    expect(bench.db.all("SELECT kind FROM job ORDER BY kind")).toEqual([{ kind: "derive" }, { kind: "facts" }])
    await deriveQueued(bench)
    const chunks = storedChunks(bench.db).map(({ unitKey, text }) => [
      unitKey,
      text.includes("ready for review"),
      text.includes("stays readable")
    ])
    expect(chunks).toEqual([[`object:${NUMBER_FOURTEEN}`, true, false]])
  })

  test("records on the head the stream of the request", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])

    read(bench, { events: [issue("issue-1", {}, { occurredAt: at(2) }), issue("issue-2")], at: at(2) }, { stream: "team:another" })

    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, stream: "team:another" })
    expect(head(bench, "issue-2")).toMatchObject({ latestSeq: 3, stream: "team:another" })
  })

  test("counts a duplicate, clears the failure of an item it read, and records a failure it brings", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    append(bench, [], { failures: [unreadable("issue-1"), unreadable("issue-2")] })
    bench.clock.advance(MINUTE)

    expect(read(bench, { events: [issue("issue-1")], failures: [unreadable("issue-9")] })).toEqual({
      inserted: 0,
      duplicates: 1,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(failures(bench)).toEqual([
      { objectId: "issue-2", attempts: 1, lastAt: at(0), nextAt: null },
      { objectId: "issue-9", attempts: 1, lastAt: at(1), nextAt: null }
    ])
  })

  test("with the hold, a failure it brings is set aside for 600,000 ms, and no report before that time counts", () => {
    const bench = openBench()
    const held = { holdAtFirstFailure: true }

    read(bench, { failures: [unreadable("issue-9")] }, held)
    const first = failures(bench)
    bench.clock.advance(599_999)
    read(bench, { failures: [unreadable("issue-9")] }, held)
    const early = failures(bench)
    bench.clock.advance(1)
    read(bench, { failures: [unreadable("issue-9")] }, held)

    expect(first).toEqual([{ objectId: "issue-9", attempts: 1, lastAt: afterMs(0), nextAt: afterMs(600_000) }])
    expect(early).toEqual(first)
    expect(failures(bench)).toEqual([{ objectId: "issue-9", attempts: 2, lastAt: afterMs(600_000), nextAt: afterMs(600_000 + 3_600_000) }])
  })

  test("refuses a reading for an account that is being removed, whatever it brings, and stores nothing of it", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")], { cursor: "page-1" })
    disconnectAccount(bench, ACCOUNT)
    const before = written(bench)

    expect(() =>
      read(bench, { events: [issue("issue-2")], gone: [gone("deleted")], failures: [unreadable("issue-9")], at: at(7) })
    ).toThrow(new AccountBeingRemovedError(`account ${ACCOUNT} is being removed: nothing more is stored for it`))
    expect(() => read(bench, {})).toThrow(AccountBeingRemovedError)

    expect(written(bench)).toEqual(before)
  })

  test.each(["2026-10-10 09:00", "2026-10-10T09:07:00Z", ""])("refuses a reading whose time is %j, and stores nothing of it", (time) => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    const before = written(bench)
    const part = { events: [issue("issue-2")], gone: [gone("deleted")], failures: [unreadable("issue-9")], at: time }

    expect(() => read(bench, part)).toThrow(new KurokoError("a reading's time is not of the form YYYY-MM-DDTHH:MM:SS.sssZ"))
    expect(() => read(bench, { at: time })).toThrow(KurokoError)

    expect(written(bench)).toEqual(before)
  })

  test.each([
    ["the last of its events", "issue-4"],
    ["the last of its removals", "issue-2"]
  ])("stores nothing at all when %s makes the append throw: no event, no removal and no failure", (_what, refused) => {
    const bench = openBench()
    append(bench, [issue("issue-1"), issue("issue-2")])
    const before = written(bench)
    refuseObject(bench.db, refused)
    const part = {
      events: [issue("issue-3"), issue("issue-4")],
      gone: [gone("deleted", "issue-1"), gone("deleted", "issue-2")],
      failures: [unreadable("issue-9")],
      at: at(7)
    }

    expect(() => read(bench, part)).toThrow("refused by the test")

    expect(written(bench)).toEqual(before)
    bench.db.exec("DROP TRIGGER refuse_object")
    expect(read(bench, part)).toEqual({
      inserted: 4,
      duplicates: 0,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: [thing("issue-1"), thing("issue-2")].sort()
    })
  })
})

describe("appendReading and the objects a reading says are gone", () => {
  test("a deleted object gets a tombstone that is its newest version, and the content of the versions before it is erased", () => {
    const bench = openBench()
    const edited = issue(
      "issue-1",
      { title: "Rotate every signing key" },
      { occurredAt: at(2), actorRef: "linear:user:u-theo", via: "push" }
    )
    append(bench, [issue("issue-1"), edited])
    bench.db.exec("DELETE FROM job")
    bench.clock.advance(30 * SECOND)

    expect(read(bench, { gone: [gone("deleted")], at: at(7) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: [thing()]
    })

    const name = `${at(2)}+deleted@${at(7)}`
    expect(rows(bench.db, "source_event")[2]).toEqual({
      seq: 3,
      event_id: eventIdOf(ACCOUNT, { source: TRACKER, kind: "issue", objectId: "issue-1", sourceVersion: name }),
      account_id: ACCOUNT,
      source: TRACKER,
      kind: "issue",
      object_id: "issue-1",
      source_version: name,
      op: "tombstone",
      via: "reconcile",
      occurred_at: at(7),
      received_at: at(0, 30),
      actor_ref: null,
      content_hash: "",
      visibility: "public",
      payload_json: null
    })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op: "tombstone", occurredAt: at(7), sourceVersion: name, stream: STREAM })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["upsert", at(2), false],
      ["tombstone", name, false]
    ])
    // The unit the issue was in is cut again and its facts are read again, and the log file that still holds what was erased
    // is emptied two seconds on.
    expect(jobs(bench)).toEqual([
      { kind: "derive", runAt: at(0, 30) },
      { kind: "facts", runAt: at(0, 30) },
      { kind: "truncate-log", runAt: at(0, 32) }
    ])
  })

  test("a hidden object gets an absence that is its newest version: its content stays, and it is no longer live", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    bench.db.exec("DELETE FROM job")

    expect(read(bench, { gone: [gone("hidden")], at: at(7) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    const name = `${at(0)}+gone@${at(7)}`
    expect(rows(bench.db, "source_event")[1]).toMatchObject({
      seq: 2,
      kind: "issue",
      source_version: name,
      op: "absent",
      via: "reconcile",
      occurred_at: at(7),
      actor_ref: null,
      content_hash: "",
      visibility: "public",
      payload_json: null
    })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(7), sourceVersion: name, stream: STREAM })
    expect(log(bench)).toEqual([
      ["upsert", at(0), true],
      ["absent", name, false]
    ])
    expect(isLive(bench, "issue-1")).toBe(false)
    expect(jobs(bench)).toEqual([
      { kind: "derive", runAt: at(0) },
      { kind: "facts", runAt: at(0) }
    ])
  })

  test.each(["deleted", "hidden"] as const)(
    "a message that is %s makes its unit due at once, though the unit was waiting for quiet",
    (how) => {
      const bench = openBench()
      append(bench, [message("m1"), message("m2", { createdAt: at(1) })])
      const waiting = queuedUnits(bench.db)
      bench.clock.advance(4 * SECOND)

      read(bench, { gone: [{ objectId: "m2", kind: "message", how }], at: at(3) }, { source: "slack" })

      expect(waiting).toEqual([{ kind: "derive", unitKey: `window:C-launch:${at(0)}`, status: "pending", runAt: at(0, 10) }])
      expect(queuedUnits(bench.db)).toEqual([{ kind: "derive", unitKey: `window:C-launch:${at(0)}`, status: "pending", runAt: at(0, 4) }])
    }
  )

  test("the removal carries the kind the store holds, whatever kind the entry names, and the visibility of the newest version", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), issue("issue-1", {}, { occurredAt: at(2), visibility: "private" })])

    read(bench, { gone: [{ objectId: "issue-1", kind: "document", how: "hidden" }], at: at(7) })

    expect(rows(bench.db, "source_event")[2]).toMatchObject({ kind: "issue", op: "absent", visibility: "private" })
    expect(head(bench, "issue-1")).toMatchObject({ kind: "issue", latestSeq: 3, op: "absent" })
  })

  test("a person that is gone is removed as any object is, and no unit is queued for it", () => {
    const bench = openBench()
    append(bench, [person("u-maya")])

    const stored = read(bench, { gone: [{ objectId: "linear:user:u-maya", kind: "person", how: "deleted" }], at: at(7) })

    expect(stored).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(head(bench, "linear:user:u-maya")).toMatchObject({ kind: "person", op: "tombstone", occurredAt: at(7) })
    expect(log(bench).map(([, , content]) => content)).toEqual([false, false])
    expect(queuedUnits(bench.db)).toEqual([])
  })

  test.each([
    ["deleted", "tombstone", "deleted"],
    ["hidden", "absent", "gone"]
  ] as const)(
    "an object %s by a reading timed at the very moment of its newest version is removed; timed 1 ms earlier, it stays live",
    (how, op, word) => {
      const bench = openBench()
      append(bench, [issue("issue-1", {}, { occurredAt: at(5) }), issue("issue-2", {}, { occurredAt: at(5) })])
      const earlier = afterMs(5 * MINUTE - 1)

      const atTheMoment = read(bench, { gone: [gone(how, "issue-1")], at: at(5) })
      const before = read(bench, { gone: [gone(how, "issue-2")], at: earlier })

      expect(atTheMoment).toEqual({
        inserted: 1,
        duplicates: 0,
        failures: 0,
        erasedAnswers: [],
        changedSubjects: how === "deleted" ? [thing()] : []
      })
      // The deletion that came too early erased what the timeline held of its issue too, which is then named again.
      expect(before).toEqual({
        inserted: 1,
        duplicates: 0,
        failures: 0,
        erasedAnswers: [],
        changedSubjects: how === "deleted" ? [thing("issue-2")] : []
      })
      expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op, occurredAt: at(5), sourceVersion: `${at(5)}+${word}@${at(5)}` })
      expect(head(bench, "issue-2")).toMatchObject({ latestSeq: 2, op: "upsert", occurredAt: at(5), sourceVersion: at(5) })
      expect([isLive(bench, "issue-1"), isLive(bench, "issue-2")]).toEqual([false, true])
      // The removal that came too early is in the log all the same, behind the version it could not follow.
      expect(storedEvents(bench.db)[3]).toMatchObject({ seq: 4, objectId: "issue-2", op, sourceVersion: `${at(5)}+${word}@${earlier}` })
      expect(storedEvents(bench.db)[1]).toMatchObject({ objectId: "issue-2", payload: { key: "ENG-142" } })
    }
  )

  // A removal counts as inserted whether or not it became the newest version, so the counts of the two readings are alike.
  test("an object's newest version, and not what a reading counted, tells a caller whether the object is gone", () => {
    const bench = openBench()
    append(bench, [issue("issue-1", {}, { occurredAt: at(5) }), issue("issue-2", {}, { occurredAt: at(5) })])

    const atTheMoment = read(bench, { gone: [gone("deleted", "issue-1")], at: at(5) })
    const before = read(bench, { gone: [gone("deleted", "issue-2")], at: afterMs(5 * MINUTE - 1) })

    expect([atTheMoment.inserted, before.inserted]).toEqual([1, 1])
    expect(newest(bench, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(5) })
    expect(newest(bench, "issue-2")).toMatchObject({ op: "upsert", occurredAt: at(5) })
  })

  test("an object out of sight that the source says is deleted loses its content", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    read(bench, { gone: [gone("hidden")], at: at(3) })
    const outOfSight = log(bench)

    expect(read(bench, { gone: [gone("deleted")], at: at(9) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: [thing()]
    })

    const absence = `${at(0)}+gone@${at(3)}`
    expect(outOfSight).toEqual([
      ["upsert", at(0), true],
      ["absent", absence, false]
    ])
    expect(head(bench, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(9), sourceVersion: `${absence}+deleted@${at(9)}` })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["absent", absence, false],
      ["tombstone", `${absence}+deleted@${at(9)}`, false]
    ])
    expect(read(bench, { gone: [gone("hidden")], at: at(10) })).toEqual(STORED_NOTHING)
    expect(read(bench, { gone: [gone("deleted")], at: at(11) })).toEqual(STORED_NOTHING)
  })

  test("a deletion timed at the very moment of an absence becomes the newest; 1 ms before it, it erases from behind the absence", () => {
    const outOfSight = (): Bench => {
      const bench = openBench()
      append(bench, [issue("issue-1")])
      read(bench, { gone: [gone("hidden")], at: at(3) })
      return bench
    }
    const [atTheMoment, before] = [outOfSight(), outOfSight()]
    const earlier = afterMs(3 * MINUTE - 1)
    const absence = `${at(0)}+gone@${at(3)}`

    expect(read(atTheMoment, { gone: [gone("deleted")], at: at(3) })).toMatchObject({ inserted: 1, duplicates: 0 })
    expect(read(before, { gone: [gone("deleted")], at: earlier })).toMatchObject({ inserted: 1, duplicates: 0 })

    expect(head(atTheMoment, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(3), sourceVersion: `${absence}+deleted@${at(3)}` })
    expect(head(before, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(3), sourceVersion: absence })
    expect(log(before)).toEqual([
      ["upsert", at(0), false],
      ["absent", absence, false],
      ["tombstone", `${absence}+deleted@${earlier}`, false]
    ])
  })

  test.each<[string, SourceEvent[], GoneItem["how"]]>([
    ["an object never seen that is said to be deleted", [], "deleted"],
    ["an object never seen that is said to be hidden", [], "hidden"],
    ["an object already deleted that is said to be deleted", [issue("issue-1"), removal("tombstone", issue("issue-1"), at(3))], "deleted"],
    ["an object already deleted that is said to be hidden", [issue("issue-1"), removal("tombstone", issue("issue-1"), at(3))], "hidden"],
    ["an object out of sight that is said to be hidden", [issue("issue-1"), removal("absent", issue("issue-1"), at(3))], "hidden"]
  ])("writes nothing for %s", (_what, stored, how) => {
    const bench = openBench()
    append(bench, stored)
    const before = written(bench)

    expect(read(bench, { gone: [gone(how)], at: at(9) })).toEqual(STORED_NOTHING)

    expect(written(bench)).toEqual(before)
  })

  test("an item that is gone is failing no longer, whether or not the store held it, under the kind its entry names", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    append(bench, [], { failures: ["issue-1", "issue-2", "issue-3", "issue-4"].map(unreadable) })

    read(bench, {
      gone: [gone("hidden", "issue-1"), gone("deleted", "issue-2"), { objectId: "issue-3", kind: "document", how: "deleted" }]
    })

    expect(failures(bench).map((failure) => failure.objectId)).toEqual(["issue-3", "issue-4"])
  })

  test("an item that a reading names as gone and as failed stays failing, and its removal is written all the same", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    append(bench, [], { failures: [unreadable("issue-1")] })
    bench.clock.advance(MINUTE)

    expect(read(bench, { gone: [gone("hidden")], failures: [unreadable("issue-1")], at: at(7) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(failures(bench)).toEqual([{ objectId: "issue-1", attempts: 2, lastAt: at(1), nextAt: null }])
    expect(head(bench, "issue-1")).toMatchObject({ op: "absent" })
  })

  test("an object the store never held, among the events and among the gone as deleted, ends deleted", () => {
    const bench = openBench()

    expect(read(bench, { events: [issue("issue-1")], gone: [gone("deleted")], at: at(7) })).toEqual({
      inserted: 2,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: [thing()]
    })

    const name = `${at(0)}+deleted@${at(7)}`
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "tombstone", occurredAt: at(7), sourceVersion: name })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["tombstone", name, false]
    ])
  })

  test("a newer version at the reading's very time, with its object among the gone, is what the removal is named after", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    const newer = issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(7) })

    expect(read(bench, { events: [newer], gone: [gone("deleted")], at: at(7) })).toMatchObject({ inserted: 2, duplicates: 0 })

    const name = `${at(7)}+deleted@${at(7)}`
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op: "tombstone", occurredAt: at(7), sourceVersion: name })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["upsert", at(7), false],
      ["tombstone", name, false]
    ])
  })

  test("an event of the reading 1 ms later than the reading's time stays the newest, though its object is among the gone", () => {
    const bench = openBench()
    const later = afterMs(7 * MINUTE + 1)

    expect(read(bench, { events: [issue("issue-1", {}, { occurredAt: later })], gone: [gone("hidden")], at: at(7) })).toMatchObject({
      inserted: 2,
      duplicates: 0
    })

    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 1, op: "upsert", occurredAt: later, sourceVersion: later })
    expect(log(bench)).toEqual([
      ["upsert", later, true],
      ["absent", `${later}+gone@${at(7)}`, false]
    ])
  })

  test.each<[string, GoneItem["how"][], number]>([
    ["as hidden and then as deleted", ["hidden", "deleted"], 2],
    ["as deleted and then as hidden", ["deleted", "hidden"], 1],
    ["as deleted twice", ["deleted", "deleted"], 1]
  ])(
    "an object named twice by a reading later than its newest version, %s, ends deleted: each entry meets what the one before it left",
    (_what, hows, inserted) => {
      const bench = openBench()
      append(bench, [issue("issue-1")])

      expect(read(bench, { gone: hows.map((how) => gone(how)), at: at(7) })).toMatchObject({ inserted, duplicates: 0 })

      expect(head(bench, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(7) })
      expect(log(bench).map(([, , content]) => content)).not.toContain(true)
    }
  )

  // Each list is one reading's `gone`, with the removals each reading writes: a hiding that follows the deletion meets a deleted object.
  test.each<[string, GoneItem["how"][][], number[]]>([
    ["as hidden and then as deleted by one reading", [["hidden", "deleted"]], [2]],
    ["as deleted and then as hidden by one reading", [["deleted", "hidden"]], [1]],
    ["as hidden by one reading and as deleted by the next of the same time", [["hidden"], ["deleted"]], [1, 1]],
    ["as deleted by one reading and as hidden by the next of the same time", [["deleted"], ["hidden"]], [1, 0]]
  ])(
    "an object named %s, at the very moment of its newest version, ends deleted: no version of it keeps content",
    (_what, readings, written) => {
      const bench = openBench()
      append(bench, [issue("issue-1"), issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(5) })])

      const stored = readings.map((hows) => read(bench, { gone: hows.map((how) => gone(how)), at: at(5) }))

      expect(stored.map(({ inserted, duplicates }) => [inserted, duplicates])).toEqual(written.map((removals) => [removals, 0]))
      expect(newest(bench, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(5) })
      expect(log(bench).map(([, , content]) => content)).not.toContain(true)
    }
  )

  // Each list is one reading's `gone`. Behind a newer version both removals are named after that version, at one time.
  test.each<[string, GoneItem["how"][][]]>([
    ["as hidden and then as deleted by one reading", [["hidden", "deleted"]]],
    ["as deleted and then as hidden by one reading", [["deleted", "hidden"]]],
    ["as hidden by one reading and as deleted by the next of the same time", [["hidden"], ["deleted"]]],
    ["as deleted by one reading and as hidden by the next of the same time", [["deleted"], ["hidden"]]]
  ])("an object named %s, 1 ms before its newest version, gets both removals: neither passes for the other", (_what, readings) => {
    const bench = openBench()
    append(bench, [issue("issue-1"), issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(5) })])
    const earlier = afterMs(5 * MINUTE - 1)

    const stored = readings.map((hows) => read(bench, { gone: hows.map((how) => gone(how)), at: earlier }))

    // The deletion is in the log whichever came first, and what is older than it has lost its content.
    expect(log(bench)).toContainEqual(["tombstone", `${at(5)}+deleted@${earlier}`, false])
    expect(log(bench)).toContainEqual(["absent", `${at(5)}+gone@${earlier}`, false])
    expect(log(bench).slice(0, 2)).toEqual([
      ["upsert", at(0), false],
      ["upsert", at(5), true]
    ])
    expect(log(bench)).toHaveLength(4)
    expect(stored.map(({ inserted, duplicates }) => [inserted, duplicates])).toEqual(readings.map((hows) => [hows.length, 0]))
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "upsert", occurredAt: at(5), sourceVersion: at(5) })
  })

  test("the same reading appended twice inserts nothing the second time", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), issue("issue-2")])
    const part = { gone: [gone("deleted", "issue-1"), gone("hidden", "issue-2")], at: at(7) }

    const first = read(bench, part)
    const second = read(bench, part)

    expect(first).toEqual({ inserted: 2, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [thing()] })
    expect(second).toEqual(STORED_NOTHING)
    expect(storedEvents(bench.db)).toHaveLength(4)
  })

  test("a removal that was stored behind a newer version has the same name the second time, and counts as one duplicate", () => {
    const bench = openBench()
    append(bench, [issue("issue-1", {}, { occurredAt: at(5) })])
    const part = { gone: [gone("deleted")], at: at(4) }

    const first = read(bench, part)
    const second = read(bench, part)

    expect(first).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [thing()] })
    expect(second).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(log(bench)).toEqual([
      ["upsert", at(5), true],
      ["tombstone", `${at(5)}+deleted@${at(4)}`, false]
    ])
  })

  test("touches no object of the same id under another source or in another account, and removes nothing when told another source", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [issue("issue-1"), issue("issue-1", {}, { source: "github" })])
    append(bench, [issue("issue-1")], { accountId: OTHER_ACCOUNT })

    const ofTheAccountsOwnSource = read(bench, { gone: [gone("deleted")], at: at(7) }, { source: "fixture" })
    const ofTheTracker = read(bench, { gone: [gone("deleted")], at: at(7) })

    expect(ofTheAccountsOwnSource).toEqual(STORED_NOTHING)
    expect(ofTheTracker).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [thing()] })
    expect(
      bench.db.all("SELECT account_id AS accountId, source, op, payload_json IS NULL AS erased FROM source_event ORDER BY seq")
    ).toEqual([
      { accountId: ACCOUNT, source: TRACKER, op: "upsert", erased: 1 },
      { accountId: ACCOUNT, source: "github", op: "upsert", erased: 0 },
      { accountId: OTHER_ACCOUNT, source: TRACKER, op: "upsert", erased: 0 },
      { accountId: ACCOUNT, source: TRACKER, op: "tombstone", erased: 1 }
    ])
  })

  test("names the answers that lost what they said to a deletion it wrote, and none for an object that only went out of sight", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), issue("issue-2")])
    for (const [id, objectId] of [
      ["answer-1", "issue-1"],
      ["answer-2", "issue-2"]
    ] as const) {
      insertAnswer(bench.db, {
        id,
        meetingId: null,
        askedAt: at(1),
        trigger: "typed",
        question: "Who rotates the keys?",
        promptVersion: "made-up"
      })
      finishAnswer(bench.db, id, {
        state: "cited",
        reason: null,
        text: "Theo Brandt rotates the keys [E1]",
        lines: null,
        checkVersion: null,
        timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
        citations: [],
        objects: [{ accountId: ACCOUNT, source: TRACKER, objectId }]
      })
    }

    const stored = read(bench, { gone: [gone("deleted", "issue-1"), gone("hidden", "issue-2")], at: at(7) })

    expect(stored).toEqual({ inserted: 2, duplicates: 0, failures: 0, erasedAnswers: ["answer-1"], changedSubjects: [thing()] })
    expect(["answer-1", "answer-2"].map((id) => readAnswer(bench.db, id)?.text)).toEqual([null, "Theo Brandt rotates the keys [E1]"])
  })
})

describe("appendReading and an object that went out of sight", () => {
  test("an upsert in a reading after an absence becomes the newest again: stored anew, timed at the reading and named after it", () => {
    const bench = openBench()
    // A version with a name of its own, as a source's revisions have: it comes back under that name, not under its time.
    const unchanged = issue("issue-1", {}, { sourceVersion: "rev-7", actorRef: "linear:user:u-theo", via: "push", visibility: "private" })
    append(bench, [unchanged])
    read(bench, { gone: [gone("hidden")], at: at(3) })
    bench.db.exec("DELETE FROM job")
    bench.clock.advance(30 * SECOND)

    expect(read(bench, { events: [unchanged], at: at(9) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    const name = `rev-7+back@${at(9)}`
    const [first, , back] = rows(bench.db, "source_event")
    expect(first).toMatchObject({
      source_version: "rev-7",
      via: "push",
      occurred_at: at(0),
      actor_ref: "linear:user:u-theo",
      visibility: "private"
    })
    // But for its time and its name, it is the version the log held: its content, who made it and how it was come by.
    expect(back).toEqual({
      ...first,
      seq: 3,
      event_id: eventIdOf(ACCOUNT, { source: TRACKER, kind: "issue", objectId: "issue-1", sourceVersion: name }),
      source_version: name,
      occurred_at: at(9),
      received_at: at(0, 30)
    })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op: "upsert", occurredAt: at(9), sourceVersion: name, stream: STREAM })
    expect(log(bench)).toEqual([
      ["upsert", "rev-7", true],
      ["absent", `rev-7+gone@${at(3)}`, false],
      ["upsert", name, true]
    ])
    expect(isLive(bench, "issue-1")).toBe(true)
    expect(queuedUnits(bench.db)).toEqual([{ kind: "derive", unitKey: "object:issue-1", status: "pending", runAt: at(0, 30) }])
  })

  test("a reading brings nothing back as another kind: a document shown under the id of an issue out of sight is refused, and the issue stays out of sight", () => {
    const bench = outOfSightSince(at(3))
    const before = log(bench)

    const stored = read(bench, { events: [document("issue-1", {}, { source: TRACKER })], at: at(9) })

    expect(stored).toEqual({ ...STORED_NOTHING, failures: 1 })
    expect(log(bench)).toEqual(before)
    expect(head(bench, "issue-1")).toMatchObject({ kind: "issue", op: "absent", occurredAt: at(3) })
    expect(isLive(bench, "issue-1")).toBe(false)
  })

  test("the same upsert in a batch does not, whenever the batch arrives and wherever its window ends: the head stays the absence", () => {
    const bench = outOfSightSince(at(3))
    bench.clock.advance(9 * MINUTE)
    const batch = { events: [issue("issue-1")], cursor: null, failures: [] }

    const stored = appendBatch(bench, { accountId: ACCOUNT, stream: STREAM, batch, windowEnd: at(9) })

    expect(stored).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(3), sourceVersion: `${at(0)}+gone@${at(3)}` })
    expect(isLive(bench, "issue-1")).toBe(false)
    expect(storedEvents(bench.db)).toHaveLength(2)
  })

  test("an object out of sight since 1 ms before the reading's time comes back; out of sight since that very time, it does not", () => {
    const [justBefore, atTheMoment] = [outOfSightSince(afterMs(9 * MINUTE - 1)), outOfSightSince(at(9))]
    const part = { events: [issue("issue-1")], at: at(9) }

    expect(read(justBefore, part)).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(read(atTheMoment, part)).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })

    const back = `${at(0)}+back@${at(9)}`
    expect(head(justBefore, "issue-1")).toMatchObject({ latestSeq: 3, op: "upsert", occurredAt: at(9), sourceVersion: back })
    expect(head(atTheMoment, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(9) })
  })

  test("a version 1 ms newer than the absence comes back under its own time and name, so its copy in a later batch is a duplicate", () => {
    const bench = outOfSightSince(at(3))
    const later = afterMs(3 * MINUTE + 1)
    const newer = issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: later })

    expect(read(bench, { events: [newer], at: at(9) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })
    expect(append(bench, [newer])).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })

    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op: "upsert", occurredAt: later, sourceVersion: later })
    expect(log(bench)).toEqual([
      ["upsert", at(0), true],
      ["absent", `${at(0)}+gone@${at(3)}`, false],
      ["upsert", later, true]
    ])
  })

  test("a version 1 ms older than the absence is stored anew, and the same reading once more adds it under its own name, behind", () => {
    const bench = outOfSightSince(at(3))
    const earlier = afterMs(3 * MINUTE - 1)
    const part = { events: [issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: earlier })], at: at(9) }

    const counts = [read(bench, part), read(bench, part), read(bench, part)]

    // The log did not hold the version: with the object back, the reading's copy of it is an older version like any other.
    expect(counts.map(({ inserted, duplicates }) => [inserted, duplicates])).toEqual([
      [1, 0],
      [1, 0],
      [0, 1]
    ])
    const back = `${earlier}+back@${at(9)}`
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 3, op: "upsert", occurredAt: at(9), sourceVersion: back })
    expect(log(bench)).toEqual([
      ["upsert", at(0), true],
      ["absent", `${at(0)}+gone@${at(3)}`, false],
      ["upsert", back, true],
      ["upsert", earlier, true]
    ])
  })

  test("of the versions of the absence's very time, one whose name sorts after the absence's is newer, as the log orders them", () => {
    const bench = openBench()
    append(bench, [issue("issue-1", {}, { occurredAt: at(5) }), issue("issue-2", {}, { occurredAt: at(5) })])
    read(bench, { gone: [gone("hidden", "issue-1"), gone("hidden", "issue-2")], at: at(5) })
    // A second version of the same moment: "-" sorts after the "+" that an absence's name goes on with.
    const second = issue("issue-2", { title: "Rotate every signing key" }, { occurredAt: at(5), sourceVersion: `${at(5)}-2` })

    const stored = read(bench, { events: [issue("issue-1", {}, { occurredAt: at(5) }), second], at: at(9) })

    expect(stored).toEqual({ inserted: 2, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 5, op: "upsert", occurredAt: at(9), sourceVersion: `${at(5)}+back@${at(9)}` })
    expect(head(bench, "issue-2")).toMatchObject({ latestSeq: 6, op: "upsert", occurredAt: at(5), sourceVersion: `${at(5)}-2` })
  })

  test("the reading that brought an object back inserts nothing when it is appended again: the object has come back", () => {
    const bench = outOfSightSince(at(3))
    const part = { events: [issue("issue-1")], at: at(9) }

    const first = read(bench, part)
    const second = read(bench, part)

    expect(first).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(second).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(storedEvents(bench.db)).toHaveLength(3)
  })

  test("an object that is live is not stored anew: a later reading that shows it unchanged is a duplicate", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])

    expect(read(bench, { events: [issue("issue-1")], at: at(9) })).toEqual({
      inserted: 0,
      duplicates: 1,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 1, op: "upsert", occurredAt: at(0), sourceVersion: at(0) })
  })

  test("a deleted object is not brought back: its tombstone stays the newest, and a version a reading shows keeps no content", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    read(bench, { gone: [gone("deleted")], at: at(3) })
    const edited = issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(2) })

    expect(read(bench, { events: [issue("issue-1")], at: at(9) })).toEqual({
      inserted: 0,
      duplicates: 1,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })
    expect(read(bench, { events: [edited], at: at(9) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    const tombstone = `${at(0)}+deleted@${at(3)}`
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "tombstone", occurredAt: at(3), sourceVersion: tombstone })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["tombstone", tombstone, false],
      ["upsert", at(2), false]
    ])
  })

  test("a version that bears the very time and name of its object's tombstone brings nothing back: the log holds that event", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), removal("tombstone", issue("issue-1"), at(3))])

    const stored = read(bench, { events: [issue("issue-1", {}, { occurredAt: at(3) })], at: at(9) })

    expect(stored).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "tombstone", occurredAt: at(3), sourceVersion: at(3) })
  })

  test("a version from before a deletion is not brought back where an absence followed the deletion either: the deletion stands", () => {
    const bench = deletedBehindItsAbsence()

    expect(read(bench, { events: [issue("issue-1")], at: at(9) })).toEqual({
      inserted: 0,
      duplicates: 1,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(3) })
    expect(isLive(bench, "issue-1")).toBe(false)
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["absent", `${at(0)}+gone@${at(3)}`, false],
      ["tombstone", `${at(0)}+gone@${at(3)}+deleted@${at(2)}`, false]
    ])
  })

  test("behind an absence, a version 1 ms older than a deletion stays there without content, and one 1 ms newer comes back", () => {
    const [older, newer] = [deletedBehindItsAbsence(), deletedBehindItsAbsence()]
    const [justBefore, justAfter] = [afterMs(2 * MINUTE - 1), afterMs(2 * MINUTE + 1)]
    const edited = (time: string): SourceEvent => issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: time })

    read(older, { events: [edited(justBefore)], at: at(9) })
    read(newer, { events: [edited(justAfter)], at: at(9) })

    expect(head(older, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(3) })
    expect(log(older).at(-1)).toEqual(["upsert", justBefore, false])
    expect(head(newer, "issue-1")).toMatchObject({ latestSeq: 4, op: "upsert", occurredAt: at(9) })
    expect(log(newer).at(-1)).toEqual(["upsert", `${justAfter}+back@${at(9)}`, true])
  })

  test("a deletion dated 1 ms before the reading that shows its object again as it was keeps it deleted only if it arrived first", () => {
    const [deletedFirst, shownFirst] = [outOfSightSince(at(3)), outOfSightSince(at(3))]
    const justBefore = afterMs(9 * MINUTE - 1)
    const deletion = removal("tombstone", issue("issue-1"), justBefore)
    const shown = { events: [issue("issue-1")], at: at(9) }

    append(deletedFirst, [deletion])
    expect(read(deletedFirst, shown)).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    read(shownFirst, shown)
    expect(append(shownFirst, [deletion])).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: [thing()]
    })

    const absence = `${at(0)}+gone@${at(3)}`
    expect(head(deletedFirst, "issue-1")).toMatchObject({ latestSeq: 3, op: "tombstone", occurredAt: justBefore })
    expect(log(deletedFirst)).toEqual([
      ["upsert", at(0), false],
      ["absent", absence, false],
      ["tombstone", justBefore, false]
    ])
    // What came back is a version of the reading's time: the deletion is stored behind it, and erases what is older than itself.
    const back = `${at(0)}+back@${at(9)}`
    expect(head(shownFirst, "issue-1")).toMatchObject({ latestSeq: 3, op: "upsert", occurredAt: at(9), sourceVersion: back })
    expect(isLive(shownFirst, "issue-1")).toBe(true)
    expect(log(shownFirst)).toEqual([
      ["upsert", at(0), false],
      ["absent", absence, false],
      ["upsert", back, true],
      ["tombstone", justBefore, false]
    ])
  })

  test("the excerpt of an object that came back as it was is dated the day it came back", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    await deriveQueued(bench)
    const before = bench.db.all("SELECT ts FROM chunk")
    read(bench, { gone: [gone("hidden")], at: at(3) })
    await deriveQueued(bench)
    const outOfSight = bench.db.all("SELECT ts FROM chunk")
    const twoDaysOn = afterMs(48 * HOUR)

    read(bench, { events: [issue("issue-1")], at: twoDaysOn })
    await deriveQueued(bench)

    expect(before).toEqual([{ ts: at(0) }])
    expect(outOfSight).toEqual([])
    expect(bench.db.all("SELECT ts FROM chunk")).toEqual([{ ts: twoDaysOn }])
  })

  test.each(["tombstone", "absent"] as const)("a removal among a reading's events is stored as it is: %s", (op) => {
    const bench = outOfSightSince(at(3))

    expect(read(bench, { events: [removal(op, issue("issue-1"), at(2))], at: at(9) })).toMatchObject({ inserted: 1, duplicates: 0 })

    expect(rows(bench.db, "source_event")[2]).toMatchObject({ seq: 3, source_version: at(2), op, via: "poll", occurred_at: at(2) })
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 2, op: "absent", occurredAt: at(3), sourceVersion: `${at(0)}+gone@${at(3)}` })
  })

  test.each([
    ["hidden", "out of sight", "absent", "gone", true],
    ["deleted", "deleted", "tombstone", "deleted", false]
  ] as const)("an object out of sight that one reading shows again and names as %s ends %s", (how, _ending, op, word, content) => {
    const bench = outOfSightSince(at(3))

    expect(read(bench, { events: [issue("issue-1")], gone: [gone(how)], at: at(9) })).toEqual({
      inserted: 2,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: how === "deleted" ? [thing()] : []
    })

    const back = `${at(0)}+back@${at(9)}`
    expect(head(bench, "issue-1")).toMatchObject({ latestSeq: 4, op, occurredAt: at(9), sourceVersion: `${back}+${word}@${at(9)}` })
    expect(log(bench)).toEqual([
      ["upsert", at(0), content],
      ["absent", `${at(0)}+gone@${at(3)}`, false],
      ["upsert", back, content],
      [op, `${back}+${word}@${at(9)}`, false]
    ])
  })
})

describe("the comments of a deleted object", () => {
  const NOTE = comment("c1", { createdAt: at(1) })

  test("a deletion a reading reports does the same, and the comment's text stays on disk", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), NOTE])

    const subject = entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "issue-1" })
    expect(read(bench, { gone: [gone("deleted")], at: at(7) })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: [subject]
    })

    const name = `${at(0)}+deleted@${at(7)}`
    expect(head(bench, "issue-1")).toMatchObject({ op: "tombstone", occurredAt: at(7), sourceVersion: name })
    expect(log(bench)).toEqual([
      ["upsert", at(0), false],
      ["upsert", at(1), true],
      ["tombstone", name, false],
      ["absent", `${at(1)}+gone@${at(7)}`, false]
    ])
    expect(storedEvents(bench.db)[1]).toMatchObject({ objectId: "c1", payload: NOTE.payload })
    expect(isLive(bench, "c1")).toBe(false)
  })

  test("an object a reading says is hidden keeps its comments", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), NOTE])

    read(bench, { gone: [gone("hidden")], at: at(7) })

    expect(head(bench, "issue-1")).toMatchObject({ op: "absent" })
    expect(isLive(bench, "c1")).toBe(true)
  })

  test("a reading that says an object the store never held is deleted writes nothing, and the comments held of it stay", () => {
    const bench = openBench()
    append(bench, [NOTE])

    expect(read(bench, { gone: [gone("deleted")], at: at(7) })).toEqual(STORED_NOTHING)

    expect(storedEvents(bench.db)).toHaveLength(1)
    expect(isLive(bench, "c1")).toBe(true)
  })

  test("a comment hidden with its object comes back through a reading once the object is back", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), NOTE])
    read(bench, { gone: [gone("deleted")], at: at(5) })
    append(bench, [issue("issue-1", { title: "Rotate the signing keys again" }, { occurredAt: at(6) })])
    const fromABatch = append(bench, [NOTE])
    const behindItsAbsence = isLive(bench, "c1")

    expect(read(bench, { events: [NOTE], at: at(9) })).toMatchObject({ inserted: 1, duplicates: 0 })

    expect(fromABatch).toMatchObject({ inserted: 0, duplicates: 1 })
    expect(behindItsAbsence).toBe(false)
    expect(head(bench, "c1")).toMatchObject({ op: "upsert", occurredAt: at(9), sourceVersion: `${at(1)}+back@${at(9)}` })
    expect(isLive(bench, "c1")).toBe(true)
  })
})
