import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import type { ItemFailure, SourceEvent } from "../../src/connectors/contract"
import {
  AccountBeingRemovedError,
  appendReading,
  eventIdOf,
  FAILURE_PAGE_SIZE,
  failureRetryDelayMs,
  forgetOtherFailures,
  itemKey,
  type AppendResult
} from "../../src/ingest/append"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { drain } from "../../src/ingest/jobs"
import { entityIdOf } from "../../src/ledger/ids"
import { type Random, seededRandom } from "../../src/platform/random"
import { readHead, readPlacement, readStream, resolveName } from "../../src/store"
import { hasContentOfAnotherKind } from "../../src/store/events"
import { planOf } from "../store/support"
import {
  ACCOUNT,
  afterMs,
  append,
  assertIndexInStep,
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
  search,
  SECOND,
  START,
  storedChunks,
  storedEvents,
  STREAM,
  TurnCountingClock,
  type Bench
} from "./support"

const WRITTEN_TABLES = ["source_event", "object_head", "job", "sync_stream", "sync_failure"] as const

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function head(bench: Bench, source: string, objectId: string) {
  return readHead(bench.db, { accountId: ACCOUNT, source, objectId })
}

/** How many rows the connection has changed so far, in any table and by any means. */
function totalChanges(bench: Bench): number {
  return bench.db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** A version of the message m1 written so many minutes after the start, and its deletion then. */
function written(minutes: number): SourceEvent {
  return message("m1", { text: `What m1 said at minute ${minutes}.` }, { occurredAt: at(minutes) })
}

function deleted(minutes: number): SourceEvent {
  return removal("tombstone", message("m1"), at(minutes))
}

function failures(bench: Bench) {
  return bench.db.all<{ objectId: string }>(
    `SELECT stream, source, kind, object_id AS objectId, reason, attempts, first_at AS firstAt, last_at AS lastAt, next_at AS nextAt
     FROM sync_failure ORDER BY object_id`
  )
}

describe("failureRetryDelayMs", () => {
  test("plans nothing before the third failure, then waits 1, 6 and 24 hours, then gives the item up", () => {
    const waits = [1, 2, 3, 4, 5, 6, 7].map((attempts) => failureRetryDelayMs(attempts))

    expect(waits).toEqual([null, null, HOUR, 6 * HOUR, 24 * HOUR, null, null])
  })

  test("with the hold, waits 600,000 ms after the first failure, then 1, 6 and 24 hours, and gives the item up at its fifth", () => {
    const waits = [1, 2, 3, 4, 5, 6].map((attempts) => failureRetryDelayMs(attempts, true))

    expect(waits).toEqual([600_000, 3_600_000, 21_600_000, 86_400_000, null, null])
  })
})

describe("eventIdOf", () => {
  test("is the hash of the account, the source, the kind, the object and the version", () => {
    const event = message("m1", {}, { sourceVersion: "v7" })

    expect(eventIdOf(ACCOUNT, event)).toBe(sha256(JSON.stringify([ACCOUNT, "slack", "message", "m1", "v7"])))
    expect(eventIdOf("another-account", event)).not.toBe(eventIdOf(ACCOUNT, event))
  })
})

describe("appendBatch", () => {
  test("stores each event with its identity, the hash of its content and the time it was received", () => {
    const bench = openBench()
    bench.clock.advance(90 * SECOND)
    const event = message("m1", { text: "The rollout starts on Monday." }, { actorRef: "U-maya", visibility: "private", via: "push" })

    expect(append(bench, [event])).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })

    const sortedByKey = {
      authorName: "Maya Okafor",
      containerId: "C-launch",
      containerName: "launch",
      createdAt: at(0),
      parentId: null,
      text: "The rollout starts on Monday.",
      url: "https://chat.example.test/launch/m1"
    }
    expect(rows(bench.db, "source_event")).toEqual([
      {
        seq: 1,
        event_id: sha256(JSON.stringify([ACCOUNT, "slack", "message", "m1", at(0)])),
        account_id: ACCOUNT,
        source: "slack",
        kind: "message",
        object_id: "m1",
        source_version: at(0),
        op: "upsert",
        via: "push",
        occurred_at: at(0),
        received_at: at(1, 30),
        actor_ref: "U-maya",
        content_hash: sha256(JSON.stringify(sortedByKey)),
        visibility: "private",
        payload_json: JSON.stringify(event.payload)
      }
    ])
  })

  test("hashes content with its keys sorted at every depth, and stores it in the order the connector gave", () => {
    const bench = openBench()
    const change = { field: "assignee", from: "Maya Okafor", to: "Theo Brandt", at: at(-60), actorRef: null }
    append(bench, [issue("issue-1", { fields: { status: "In Progress", assignee: "Theo Brandt" }, changes: [change] })])

    const sortedByKey = {
      authorName: "Theo Brandt",
      changes: [{ actorRef: null, at: at(-60), field: "assignee", from: "Maya Okafor", to: "Theo Brandt" }],
      containerId: "team-platform",
      createdAt: at(0),
      fields: { assignee: "Theo Brandt", status: "In Progress" },
      key: "ENG-142",
      text: "The keys expire at the end of the quarter.",
      title: "Rotate the signing keys",
      url: "https://tracker.example.test/issue/issue-1"
    }
    const stored = bench.db.get<{ contentHash: string; payloadJson: string }>(
      "SELECT content_hash AS contentHash, payload_json AS payloadJson FROM source_event"
    )
    expect(stored?.contentHash).toBe(sha256(JSON.stringify(sortedByKey)))
    expect(stored?.payloadJson).toContain('"fields":{"status":"In Progress","assignee":"Theo Brandt"}')
  })

  test("appending a batch a second time adds nothing and changes nothing", () => {
    const bench = openBench()
    const events = [message("m1"), message("m2", { parentId: "m1", createdAt: at(1) }), issue("issue-1")]
    const first = append(bench, events)
    const before = WRITTEN_TABLES.map((table) => rows(bench.db, table))
    const changesBefore = totalChanges(bench)

    const second = append(bench, events)

    expect(first).toEqual({ inserted: 3, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(second).toEqual({ inserted: 0, duplicates: 3, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(WRITTEN_TABLES.map((table) => rows(bench.db, table))).toEqual(before)
    // The one row written is the stream's, whose cursor is saved again.
    expect(totalChanges(bench) - changesBefore).toBe(1)
  })

  test("a duplicate uses up no place in the log: the next new event follows the last one stored", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { createdAt: at(1) })])
    append(bench, [message("m1"), message("m2", { createdAt: at(1) })])

    append(bench, [message("m3", { createdAt: at(2) })])

    expect(storedEvents(bench.db).map((event) => [event.seq, event.objectId])).toEqual([
      [1, "m1"],
      [2, "m2"],
      [3, "m3"]
    ])
  })

  test("a duplicate that arrives later does not put off the derivation already queued", () => {
    const bench = openBench()
    append(bench, [message("m1")])
    const queued = rows(bench.db, "job")
    bench.clock.advance(5 * SECOND)

    append(bench, [message("m1")])

    expect(rows(bench.db, "job")).toEqual(queued)
  })

  test("a batch whose last event makes the append throw stores nothing, the cursor included", () => {
    const bench = openBench()
    refuseObject(bench.db, "m3")
    const failed: ItemFailure = { source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }

    expect(() => append(bench, [message("m1"), issue("issue-1"), message("m3")], { cursor: "page-2", failures: [failed] })).toThrow(
      "refused by the test"
    )

    expect(WRITTEN_TABLES.map((table) => rows(bench.db, table))).toEqual([[], [], [], [], []])
    expect(append(bench, [message("m1"), issue("issue-1")], { cursor: "page-2" })).toEqual({
      inserted: 2,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })
  })

  test.each(["sync_failure", "job", "sync_stream"])(
    "a batch that fails at its write to %s, after its events are in, stores nothing either: no event and no head stay behind",
    (table) => {
      const bench = openBench()
      bench.db.exec(`CREATE TRIGGER refuse_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)
      const failed: ItemFailure = { source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }

      expect(() => append(bench, [message("m1"), issue("issue-1")], { cursor: "page-2", failures: [failed] })).toThrow(
        "refused by the test"
      )

      expect(WRITTEN_TABLES.map((written) => rows(bench.db, written))).toEqual([[], [], [], [], []])
    }
  )

  test("a batch that fails when it clears the failure of an item it read, after its events are in, stores nothing either", () => {
    const bench = openBench()
    append(bench, [], { failures: [{ source: "slack", kind: "message", objectId: "m1", reason: "unreadable_item" }] })
    const before = WRITTEN_TABLES.map((table) => rows(bench.db, table))
    bench.db.exec("CREATE TRIGGER refuse_write BEFORE DELETE ON sync_failure BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => append(bench, [message("m1"), issue("issue-1")], { cursor: "page-2" })).toThrow("refused by the test")

    expect(before[4]).toHaveLength(1)
    expect(WRITTEN_TABLES.map((table) => rows(bench.db, table))).toEqual(before)
  })

  test("refuses a batch for an account that does not exist", () => {
    const bench = openBench()

    expect(() => append(bench, [message("m1")], { accountId: "acct-nobody" })).toThrow(/FOREIGN KEY constraint failed/)

    expect(rows(bench.db, "source_event")).toEqual([])
  })

  test("refuses a batch for an account that is being removed, whatever it brings, and stores nothing of it", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [message("m1")], { cursor: "page-1" })
    disconnectAccount(bench, ACCOUNT)
    const before = WRITTEN_TABLES.map((table) => rows(bench.db, table))
    const failed: ItemFailure = { source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }

    expect(() => append(bench, [message("m2"), issue("issue-1")], { cursor: "page-2", failures: [failed] })).toThrow(
      new AccountBeingRemovedError(`account ${ACCOUNT} is being removed: nothing more is stored for it`)
    )
    expect(() => append(bench, [], { cursor: "page-2" })).toThrow(AccountBeingRemovedError)

    expect(WRITTEN_TABLES.map((table) => rows(bench.db, table))).toEqual(before)
    expect(append(bench, [message("m2")], { accountId: OTHER_ACCOUNT })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })
  })

  test("an edit becomes a second version, and the head moves to it", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Monday." })])
    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(4) })])

    expect(storedEvents(bench.db)).toMatchObject([
      { seq: 1, objectId: "m1", sourceVersion: at(0), payload: { text: "The rollout starts on Monday." } },
      { seq: 2, objectId: "m1", sourceVersion: at(4), payload: { text: "The rollout starts on Tuesday." } }
    ])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, op: "upsert", occurredAt: at(4), sourceVersion: at(4) })
  })

  test("a version that arrives late but is older than the head is stored and moves nothing", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(4) })])
    const headBefore = head(bench, "slack", "m1")
    const queued = rows(bench.db, "job")
    bench.clock.advance(MINUTE)

    expect(append(bench, [message("m1", { text: "The rollout starts on Monday." })])).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(storedEvents(bench.db)).toMatchObject([
      { seq: 1, sourceVersion: at(4), payload: { text: "The rollout starts on Tuesday." } },
      { seq: 2, sourceVersion: at(0), payload: { text: "The rollout starts on Monday." } }
    ])
    expect(head(bench, "slack", "m1")).toEqual(headBefore)
    expect(rows(bench.db, "job")).toEqual(queued)
  })

  test("among versions of the same moment, the one whose name sorts last is the head", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "second" }, { sourceVersion: "edit-0002" })])
    append(bench, [message("m1", { text: "first" }, { sourceVersion: "edit-0001" })])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, sourceVersion: "edit-0002" })

    append(bench, [message("m1", { text: "third" }, { sourceVersion: "edit-0003" })])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 3, sourceVersion: "edit-0003" })
  })

  test("names that hold a character beyond the basic plane sort as the log sorts them: the head and the erasure agree", () => {
    // Code point by code point the deletion's name is the later one; compared as UTF-16 units it would be the earlier.
    const said = message("m1", { text: "What m1 said." }, { sourceVersion: "edit-\uFF5E" })
    const gone: SourceEvent = { ...removal("tombstone", message("m1"), at(0)), sourceVersion: "edit-\u{1D49C}" }

    const outcomes = [
      [said, gone],
      [gone, said]
    ].map((arrivals) => {
      const bench = openBench()
      for (const event of arrivals) append(bench, [event])
      const versions = storedEvents(bench.db).filter((event) => event.op === "upsert")
      return { head: head(bench, "slack", "m1")?.op, content: versions.map((event) => event.payload) }
    })

    expect(outcomes).toEqual([
      { head: "tombstone", content: [null] },
      { head: "tombstone", content: [null] }
    ])
  })

  test("the head takes what places an object from its content: when it was made, its parent, its container and its key", () => {
    const bench = openBench()
    append(bench, [
      message("m2", { parentId: "m1", createdAt: at(3) }),
      issue("issue-1"),
      comment("c1", { parentId: "issue-1", createdAt: at(7) }),
      document("doc-1", { containerId: "folder-plans" }),
      line(11)
    ])

    const placed = bench.db.all(
      `SELECT object_id AS id, kind, created_at AS createdAt, parent_id AS parentId, container_id AS containerId, key
       FROM object_head ORDER BY id`
    )
    expect(placed).toEqual([
      { id: "c1", kind: "comment", createdAt: at(7), parentId: "issue-1", containerId: null, key: null },
      { id: "doc-1", kind: "document", createdAt: at(0), parentId: null, containerId: "folder-plans", key: null },
      { id: "issue-1", kind: "issue", createdAt: at(0), parentId: null, containerId: "team-platform", key: "ENG-142" },
      { id: "m2", kind: "message", createdAt: at(3), parentId: "m1", containerId: "C-launch", key: null },
      { id: "meeting-1:11", kind: "transcript_segment", createdAt: at(0, 55), parentId: null, containerId: "meeting-1", key: null }
    ])
  })

  test("a tombstone erases the content of every version of the object, and leaves the rows", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The first wording." }), message("m2", { text: "Another message." }, { occurredAt: at(1) })])
    append(bench, [message("m1", { text: "The second wording." }, { occurredAt: at(2) })])
    const before = rows(bench.db, "source_event")

    append(bench, [removal("tombstone", message("m1"), at(3))])

    expect(storedEvents(bench.db)).toEqual([
      { seq: 1, objectId: "m1", sourceVersion: at(0), op: "upsert", payload: null },
      { seq: 2, objectId: "m2", sourceVersion: at(1), op: "upsert", payload: expect.objectContaining({ text: "Another message." }) },
      { seq: 3, objectId: "m1", sourceVersion: at(2), op: "upsert", payload: null },
      { seq: 4, objectId: "m1", sourceVersion: at(3), op: "tombstone", payload: null }
    ])
    // Nothing of a row changes but what it held, and the hash of that: of an erased text no hash is kept.
    const erased = before.map((row) =>
      "object_id" in row && row.object_id === "m1" ? { ...row, payload_json: null, content_hash: "" } : row
    )
    expect(rows(bench.db, "source_event").slice(0, 3)).toEqual(erased)
  })

  test("a deleted object's head keeps what placed it and not its key, and the object is no longer live", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])

    append(bench, [removal("tombstone", issue("issue-1"), at(3))])

    expect(head(bench, "linear", "issue-1")).toEqual({
      accountId: ACCOUNT,
      source: "linear",
      objectId: "issue-1",
      kind: "issue",
      latestSeq: 2,
      op: "tombstone",
      occurredAt: at(3),
      sourceVersion: at(3),
      createdAt: at(0),
      parentId: null,
      containerId: "team-platform",
      key: null,
      stream: STREAM
    })
    expect(readPlacement(bench.db, { accountId: ACCOUNT, source: "linear", objectId: "issue-1" })).toBeUndefined()
  })

  test("an object that goes out of sight keeps its key in its head, as it keeps its content", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])

    append(bench, [removal("absent", issue("issue-1"), at(3))])

    expect(head(bench, "linear", "issue-1")).toMatchObject({ op: "absent", containerId: "team-platform", key: "ENG-142" })
  })

  test.each([
    ["a deletion", "tombstone", null],
    ["an absence", "absent", "ENG-142"]
  ] as const)(
    "a version that arrives behind %s gives the head what placed the object, and its key only behind an absence",
    (_what, op, key) => {
      const bench = openBench()
      append(bench, [removal(op, issue("issue-1"), at(3))])
      const before = head(bench, "linear", "issue-1")

      append(bench, [issue("issue-1")])

      expect(before).toMatchObject({ op, createdAt: null, containerId: null, key: null })
      expect(head(bench, "linear", "issue-1")).toMatchObject({ latestSeq: 1, op, createdAt: at(0), containerId: "team-platform", key })
    }
  )

  test.each([
    ["a deletion", "tombstone"],
    ["an absence", "absent"]
  ] as const)(
    "a removal says nothing of what its object is: after %s that names another kind, the head is of the kind the newest content gave it, in whatever order they arrive",
    (_what, op) => {
      const first = issue("issue-1")
      const second = issue("issue-1", {}, { occurredAt: at(5) })
      const gone = removal(op, document("issue-1", {}, { source: "linear" }), at(7))
      const orders = [
        [first, second, gone],
        [first, gone, second],
        [second, gone, first],
        [gone, first, second],
        [gone, second, first]
      ]

      for (const [order, arriving] of orders.entries()) {
        const bench = openBench()
        for (const event of arriving) append(bench, [event])

        expect(head(bench, "linear", "issue-1"), `order ${order}`).toMatchObject({ kind: "issue", op, occurredAt: at(7) })
        // The log keeps the removal under the kind it names, which is part of what names an event.
        expect(bench.db.all("SELECT kind FROM source_event WHERE op <> 'upsert'"), `order ${order}`).toEqual([{ kind: "document" }])
      }
    }
  )

  // Whether a deletion hides the comments on its object is asked of the object's kind as its head holds it, not of the kind
  // the removal names: a removal says nothing of what its object is.
  test.each([
    ["a pull request", { ...removal("tombstone", issue("issue-1"), at(7)), kind: "pull_request" }],
    ["a document", removal("tombstone", document("issue-1", {}, { source: "linear" }), at(7))]
  ] as const)(
    "a deletion of an issue written under %s hides both the issue's live comments, in whatever order the issue and the deletion arrive",
    (_what, gone) => {
      const first = issue("issue-1")
      const second = issue("issue-1", {}, { occurredAt: at(5) })
      const orders = [
        [first, second, gone],
        [first, gone, second],
        [second, gone, first],
        [gone, first, second],
        [gone, second, first]
      ]

      for (const [order, arriving] of orders.entries()) {
        const bench = openBench()
        append(bench, [comment("comment-1", { createdAt: at(1) }), comment("comment-2", { createdAt: at(2) })])
        for (const event of arriving) append(bench, [event])

        const comments = ["comment-1", "comment-2"].map((objectId) => head(bench, "linear", objectId))
        expect(comments, `order ${order}`).toMatchObject([{ op: "absent" }, { op: "absent" }])
      }
    }
  )

  test("a version that turns up after the deletion is stored without its content", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The first wording." })])
    append(bench, [removal("tombstone", message("m1"), at(3))])

    expect(append(bench, [message("m1", { text: "A wording nobody had seen." }, { occurredAt: at(1) })])).toMatchObject({ inserted: 1 })

    expect(storedEvents(bench.db).map((event) => [event.sourceVersion, event.payload])).toEqual([
      [at(0), null],
      [at(3), null],
      [at(1), null]
    ])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, op: "tombstone" })
  })

  test("a tombstone older than the head leaves the version written after it its content, and the head where it was", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "Written again after a deletion." }, { occurredAt: at(5) })])

    append(bench, [removal("tombstone", message("m1"), at(3))])

    expect(storedEvents(bench.db)[0]).toMatchObject({ payload: { text: "Written again after a deletion." } })
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, op: "upsert" })
  })

  test.each<[string, SourceEvent[], [string, boolean][], string]>([
    [
      "a version from before the deletion that arrives after the object went out of sight",
      [written(0), deleted(3), removal("absent", message("m1"), at(5)), written(1)],
      [
        [at(0), false],
        [at(1), false]
      ],
      "absent"
    ],
    [
      "a version from before the deletion that arrives after the object was written again",
      [written(0), deleted(3), written(6), written(1)],
      [
        [at(0), false],
        [at(1), false],
        [at(6), true]
      ],
      "upsert"
    ],
    [
      "a deletion that arrives after the object was written again",
      [written(1), written(6), deleted(3)],
      [
        [at(1), false],
        [at(6), true]
      ],
      "upsert"
    ],
    [
      "a deletion that arrives after the object went out of sight",
      [written(1), removal("absent", message("m1"), at(5)), deleted(3)],
      [[at(1), false]],
      "absent"
    ]
  ])("%s: what was written before the deletion keeps no content", (_what, arrivals, kept, headOp) => {
    const bench = openBench()

    for (const event of arrivals) append(bench, [event])

    const versions = storedEvents(bench.db).filter((event) => event.op === "upsert")
    expect(versions.map((event) => [event.sourceVersion, event.payload !== null]).sort()).toEqual(kept)
    expect(head(bench, "slack", "m1")).toMatchObject({ op: headOp })
  })

  test("a tombstone erases nothing of an object with the same id in another account or under another source", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [message("m1"), message("m1", {}, { source: "teams" })])
    append(bench, [message("m1")], { accountId: OTHER_ACCOUNT })

    append(bench, [removal("tombstone", message("m1"), at(3))])

    expect(bench.db.all("SELECT account_id AS accountId, source, payload_json IS NULL AS erased FROM source_event ORDER BY seq")).toEqual([
      { accountId: ACCOUNT, source: "slack", erased: 1 },
      { accountId: ACCOUNT, source: "teams", erased: 0 },
      { accountId: OTHER_ACCOUNT, source: "slack", erased: 0 },
      { accountId: ACCOUNT, source: "slack", erased: 1 }
    ])
  })

  test("a deletion withholds nothing from a late version of an object with the same id in another account or under another source", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const elsewhere = (minutes: number): SourceEvent => ({ ...written(minutes), source: "teams" })
    append(bench, [written(0), deleted(3), elsewhere(6)])
    append(bench, [written(6)], { accountId: OTHER_ACCOUNT })

    // Older than the deletion of the first m1, and of objects that were never deleted.
    append(bench, [elsewhere(1)])
    append(bench, [written(1)], { accountId: OTHER_ACCOUNT })

    const upserts = "SELECT account_id AS accountId, source, occurred_at AS occurredAt, payload_json IS NULL AS erased FROM source_event"
    expect(bench.db.all(`${upserts} WHERE op = 'upsert' ORDER BY seq`)).toEqual([
      { accountId: ACCOUNT, source: "slack", occurredAt: at(0), erased: 1 },
      { accountId: ACCOUNT, source: "teams", occurredAt: at(6), erased: 0 },
      { accountId: OTHER_ACCOUNT, source: "slack", occurredAt: at(6), erased: 0 },
      { accountId: ACCOUNT, source: "teams", occurredAt: at(1), erased: 0 },
      { accountId: OTHER_ACCOUNT, source: "slack", occurredAt: at(1), erased: 0 }
    ])
  })

  test("an object that is absent keeps its content but is no longer live", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Monday." })])

    append(bench, [removal("absent", message("m1"), at(3))])

    expect(storedEvents(bench.db)).toMatchObject([
      { seq: 1, op: "upsert", payload: { text: "The rollout starts on Monday." } },
      { seq: 2, op: "absent", payload: null }
    ])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, op: "absent", createdAt: at(0), containerId: "C-launch" })
    expect(readPlacement(bench.db, { accountId: ACCOUNT, source: "slack", objectId: "m1" })).toBeUndefined()
  })

  test("an older version that arrives while its object is absent keeps its content, as the versions before it do", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Monday." })])
    append(bench, [removal("absent", message("m1"), at(3))])

    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(1) })])

    expect(storedEvents(bench.db).map((event) => [event.sourceVersion, event.payload !== null])).toEqual([
      [at(0), true],
      [at(3), false],
      [at(1), true]
    ])
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, op: "absent" })
  })

  test("a removal of an object never seen is stored, and makes no unit stale", () => {
    const bench = openBench()

    expect(append(bench, [removal("tombstone", message("m1"), at(3))])).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(head(bench, "slack", "m1")).toMatchObject({ op: "tombstone", createdAt: null, parentId: null, containerId: null, key: null })
    // No unit is stale: the one job is the log's emptying, which every deletion asks for.
    expect(bench.db.all("SELECT kind FROM job")).toEqual([{ kind: "truncate-log" }])
  })

  test("a message whose time is no real instant is stored like any other, and its batch with it", () => {
    const bench = openBench()

    expect(append(bench, [message("m1"), message("m2", { createdAt: "2026-13-45T25:61:61.000Z" })])).toEqual({
      inserted: 2,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual([
      `window:C-launch:${at(0)}`,
      "window:C-launch:2026-13-45T25:60:00.000Z"
    ])
  })

  test("saves the cursor and the window's end with the events", () => {
    const bench = openBench()
    bench.clock.advance(MINUTE)

    append(bench, [message("m1")], { cursor: { page: "next-17", seen: ["m1"] } })

    expect(readStream(bench.db, { accountId: ACCOUNT, stream: STREAM })).toEqual({
      cursor: { page: "next-17", seen: ["m1"] },
      windowEnd: at(0),
      lastOkAt: null,
      lastError: null,
      updatedAt: at(1)
    })
    expect(readStream(bench.db, { accountId: ACCOUNT, stream: "channel:another" })).toBeUndefined()
  })

  test("a later batch replaces the cursor, and each stream has its own", () => {
    const bench = openBench()
    append(bench, [message("m1")], { cursor: 1 })
    append(bench, [message("m2")], { cursor: 2 })
    append(bench, [issue("issue-1")], { cursor: "other", stream: "team:platform" })

    expect(readStream(bench.db, { accountId: ACCOUNT, stream: STREAM })?.cursor).toBe(2)
    expect(readStream(bench.db, { accountId: ACCOUNT, stream: "team:platform" })?.cursor).toBe("other")
  })
})

describe("appendBatch, whatever order the events arrive in", () => {
  /** A made-up history of two messages: each has several versions at moments of its own, written, deleted or gone out of sight. */
  function history(random: Random): SourceEvent[] {
    return ["m1", "m2"].flatMap((objectId, object) =>
      Array.from({ length: 2 + random.int(5) }, (_, version) => {
        const minutes = version * 2 + object
        const placed = { parentId: random.int(2) === 0 ? null : "m0", containerId: random.int(2) === 0 ? "C-launch" : "C-random" }
        const said = message(objectId, { ...placed, text: `What ${objectId} said at minute ${minutes}.` }, { occurredAt: at(minutes) })
        const change = random.int(5)
        return change < 3 ? said : removal(change === 3 ? "tombstone" : "absent", said, at(minutes))
      })
    )
  }

  function shuffled<T>(items: T[], random: Random): T[] {
    const mixed = [...items]
    for (let last = mixed.length - 1; last > 0; last--) {
      const other = random.int(last + 1)
      const moved = mixed[last]
      mixed[last] = mixed[other] as T
      mixed[other] = moved as T
    }
    return mixed
  }

  /** What a store holds once the events have arrived one by one, told without the order they arrived in. */
  async function loaded(events: SourceEvent[]) {
    const bench = openBench()
    for (const event of events) append(bench, [event])
    await deriveQueued(bench)
    return {
      events: bench.db.all<{ op: string; payload_json: string | null }>(
        "SELECT event_id, op, payload_json FROM source_event ORDER BY event_id"
      ),
      heads: bench.db.all(
        `SELECT h.object_id, e.event_id, h.op, h.occurred_at, h.source_version, h.created_at, h.parent_id, h.container_id, h.key
         FROM object_head h JOIN source_event e ON e.seq = h.latest_seq ORDER BY h.object_id`
      ),
      chunks: bench.db.all("SELECT unit_key, ordinal, title, text, ts FROM chunk ORDER BY unit_key, ordinal")
    }
  }

  test("holds the same events with the same content, the same heads and the same chunks as when they arrive as they happened", async () => {
    const erased = new Set<boolean>()
    for (let seed = 1; seed <= 40; seed++) {
      const random = seededRandom(seed)
      const happened = history(random)
      const inOrder = await loaded(happened.toSorted((a, b) => (a.occurredAt < b.occurredAt ? -1 : 1)))

      expect(await loaded(shuffled(happened, random)), `seed ${seed}`).toEqual(inOrder)
      for (const event of inOrder.events.filter((stored) => stored.op === "upsert")) erased.add(event.payload_json === null)
    }
    // The histories hold both kinds of version: some written before a deletion, some never deleted.
    expect(erased).toEqual(new Set([true, false]))
  })
})

describe("appendBatch and items that failed", () => {
  const unreadable: ItemFailure = { source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }

  /** How the one failing item stands: how often it was counted, when last, and when its next try is planned. */
  function counted(bench: Bench) {
    return bench.db.get<{ attempts: number; lastAt: string; nextAt: string | null }>(
      "SELECT attempts, last_at AS lastAt, next_at AS nextAt FROM sync_failure"
    )
  }

  test("an event that does not match the schema is recorded as a failure and skipped, and the rest is stored", () => {
    const bench = openBench()
    const wrong = { ...message("m2"), visibility: "everyone" } as unknown as SourceEvent
    const shapeless = "not an event" as unknown as SourceEvent

    expect(append(bench, [message("m1"), wrong, shapeless, message("m3")])).toEqual({
      inserted: 2,
      duplicates: 0,
      failures: 2,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m3"])
    expect(failures(bench)).toEqual([
      {
        stream: STREAM,
        source: "slack",
        kind: "message",
        objectId: "m2",
        reason: "invalid_event",
        attempts: 1,
        firstAt: at(0),
        lastAt: at(0),
        nextAt: null
      },
      {
        stream: STREAM,
        source: "unknown",
        kind: "unknown",
        objectId: "unknown",
        reason: "invalid_event",
        attempts: 1,
        firstAt: at(0),
        lastAt: at(0),
        nextAt: null
      }
    ])
  })

  test("a message that names the empty string as its parent is no event: no thread could be told apart by that name", () => {
    const bench = openBench()

    expect(append(bench, [message("m1"), message("m2", { parentId: "" })])).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(failures(bench)).toMatchObject([{ source: "slack", kind: "message", objectId: "m2", reason: "invalid_event" }])
    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual([`window:C-launch:${at(0)}`])
  })

  test("an event whose content does not fit its kind is invalid too", () => {
    const bench = openBench()
    const wrong: SourceEvent = { ...issue("issue-1"), kind: "message" }

    expect(append(bench, [wrong])).toEqual({ inserted: 0, duplicates: 0, failures: 1, erasedAnswers: [], changedSubjects: [] })
    expect(failures(bench)).toMatchObject([{ source: "linear", kind: "message", objectId: "issue-1", reason: "invalid_event" }])
  })

  test("records what the connector could not read: each report counts, until the item is set aside at its third failure", () => {
    const bench = openBench()
    const seen: unknown[] = []

    for (let run = 0; run < 3; run++) {
      append(bench, [], { failures: [unreadable] })
      seen.push(bench.db.get("SELECT attempts, first_at AS firstAt, last_at AS lastAt, next_at AS nextAt FROM sync_failure"))
      bench.clock.advance(10 * MINUTE)
    }

    expect(seen).toEqual([
      { attempts: 1, firstAt: at(0), lastAt: at(0), nextAt: null },
      { attempts: 2, firstAt: at(0), lastAt: at(10), nextAt: null },
      { attempts: 3, firstAt: at(0), lastAt: at(20), nextAt: at(20 + 60) }
    ])
    expect(failures(bench)).toHaveLength(1)
  })

  test("an item that is set aside is counted again only from the time planned for it: after 1, 6 and 24 hours, and then given up", () => {
    const bench = openBench()
    for (let run = 0; run < 3; run++) append(bench, [], { failures: [unreadable] })
    const seen: [reportedAt: number, attempts: unknown, lastAt: unknown, nextAt: unknown][] = []

    // Minutes after the start. The third failure, at the start, planned the next try for an hour later.
    for (const minutes of [1, 59, 60, 61, 60 + 359, 60 + 360, 420 + 1439, 420 + 1440, 1860 + 1]) {
      bench.clock.advance(minutes * MINUTE - (bench.clock.now() - Date.parse(at(0))))
      append(bench, [], { failures: [unreadable] })
      const row = bench.db.get<{ attempts: number; lastAt: string; nextAt: string | null }>(
        "SELECT attempts, last_at AS lastAt, next_at AS nextAt FROM sync_failure"
      )
      seen.push([minutes, row?.attempts, row?.lastAt, row?.nextAt])
    }

    expect(seen).toEqual([
      [1, 3, at(0), at(60)],
      [59, 3, at(0), at(60)],
      [60, 4, at(60), at(420)],
      [61, 4, at(60), at(420)],
      [419, 4, at(60), at(420)],
      [420, 5, at(420), at(1860)],
      [1859, 5, at(420), at(1860)],
      [1860, 6, at(1860), null],
      [1861, 7, at(1861), null]
    ])
  })

  test("with the hold, an item that failed once is set aside for 600,000 ms, and no report before that time counts", () => {
    const bench = openBench()
    const held = { failures: [unreadable], holdAtFirstFailure: true }

    append(bench, [], held)
    const first = counted(bench)
    bench.clock.advance(599_999)
    append(bench, [], held)
    append(bench, [], { failures: [unreadable] })
    const early = counted(bench)
    bench.clock.advance(1)
    append(bench, [], held)

    expect(first).toEqual({ attempts: 1, lastAt: afterMs(0), nextAt: afterMs(600_000) })
    expect(early).toEqual(first)
    expect(counted(bench)).toEqual({ attempts: 2, lastAt: afterMs(600_000), nextAt: afterMs(600_000 + 3_600_000) })
  })

  test("an item set aside at its first failure then waits 1, 6 and 24 hours, and is given up at its fifth failure", () => {
    const bench = openBench()
    const held = { failures: [unreadable], holdAtFirstFailure: true }
    append(bench, [], held)
    bench.clock.advance(600_000)
    append(bench, [], held)
    const seen: [reportedAt: number, attempts: unknown, lastAt: unknown, nextAt: unknown][] = []

    // Milliseconds after the start. The second failure, 600,000 ms after it, planned the next try for an hour later.
    for (const ms of [
      600_000 + 3_599_999,
      600_000 + 3_600_000,
      4_200_000 + 21_599_999,
      4_200_000 + 21_600_000,
      25_800_000 + 86_399_999,
      25_800_000 + 86_400_000
    ]) {
      bench.clock.advance(ms - (bench.clock.now() - START))
      append(bench, [], held)
      const row = counted(bench)
      seen.push([ms, row?.attempts, row?.lastAt, row?.nextAt])
    }

    expect(seen).toEqual([
      [4_199_999, 2, afterMs(600_000), afterMs(4_200_000)],
      [4_200_000, 3, afterMs(4_200_000), afterMs(25_800_000)],
      [25_799_999, 3, afterMs(4_200_000), afterMs(25_800_000)],
      [25_800_000, 4, afterMs(25_800_000), afterMs(112_200_000)],
      [112_199_999, 4, afterMs(25_800_000), afterMs(112_200_000)],
      [112_200_000, 5, afterMs(112_200_000), null]
    ])
  })

  // The cursor passes an event that is no event as it passes an item its connector could not read.
  test("with the hold, an event that does not match the schema is set aside at its first failure, as a reported item is", () => {
    const bench = openBench()
    const wrong = { ...message("m2"), visibility: "everyone" } as unknown as SourceEvent

    expect(append(bench, [wrong], { failures: [unreadable], holdAtFirstFailure: true })).toMatchObject({ inserted: 0, failures: 2 })

    expect(failures(bench)).toMatchObject([
      { objectId: "m2", reason: "invalid_event", attempts: 1, nextAt: afterMs(600_000) },
      { objectId: "m9", reason: "unreadable_item", attempts: 1, nextAt: afterMs(600_000) }
    ])
  })

  test("without the hold, left out or declined, the first failure plans nothing", () => {
    const bench = openBench()

    append(bench, [], { failures: [unreadable] })
    append(bench, [], { failures: [{ ...unreadable, objectId: "m8" }], holdAtFirstFailure: false })

    expect(failures(bench)).toMatchObject([
      { objectId: "m8", attempts: 1, nextAt: null },
      { objectId: "m9", attempts: 1, nextAt: null }
    ])
  })

  test("an item that failed is no longer counted as failing once an event of it is stored", () => {
    const bench = openBench()
    const wrong = { ...issue("issue-1"), visibility: "everyone" } as unknown as SourceEvent
    append(bench, [wrong], { failures: [unreadable] })
    const before = failures(bench).map((failure) => failure.objectId)
    bench.clock.advance(MINUTE)

    expect(append(bench, [issue("issue-1")])).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })

    expect(before).toEqual(["issue-1", "m9"])
    expect(failures(bench).map((failure) => failure.objectId)).toEqual(["m9"])
  })

  test("an item whose read failed once is cleared by the next read of it, though the log held it already", () => {
    const bench = openBench()
    append(bench, [message("m9")])
    append(bench, [], { failures: [unreadable] })

    expect(append(bench, [message("m9")])).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })

    expect(failures(bench)).toEqual([])
  })

  test("a removal of an item clears its failure too, and an event of another item, kind, source or stream clears nothing", () => {
    const bench = openBench()
    const others = [message("m8"), comment("m9"), message("m9", {}, { source: "teams" })]
    append(bench, [], { failures: [unreadable] })
    append(bench, others)
    append(bench, [message("m9")], { stream: "channel:another" })
    const afterTheOthers = failures(bench).length

    append(bench, [removal("tombstone", message("m9"), at(3))])

    expect(afterTheOthers).toBe(1)
    expect(failures(bench)).toEqual([])
  })

  test.each([
    ["an issue that its source made a pull request", "issue", "pull_request"],
    ["a pull request of which a version from before it was one arrives", "pull_request", "issue"]
  ] as const)(
    "an item that failed under one of its two kinds is failing no longer once it is read under the other: %s",
    (_name, failed, read) => {
      const bench = openBench()
      const item: ItemFailure = { source: "github", kind: failed, objectId: NUMBER_FOURTEEN, reason: "unreadable_item" }
      // A document's failure under the item's id is another item's: nothing of an issue or a pull request ends it.
      append(bench, [], { failures: [item, { ...item, kind: "document" }] })

      append(bench, [numberFourteen(read, 5)])

      expect(failures(bench)).toMatchObject([{ kind: "document", objectId: NUMBER_FOURTEEN }])
    }
  )

  test("a batch that reads an item under one of its two kinds and says that it fails under the other keeps that failure", () => {
    const bench = openBench()
    const asIssue: ItemFailure = { source: "github", kind: "issue", objectId: NUMBER_FOURTEEN, reason: "unreadable_item" }
    append(bench, [], { failures: [asIssue] })

    append(bench, [numberFourteen("pull_request", 5)], { failures: [asIssue] })

    expect(failures(bench)).toMatchObject([{ kind: "issue", objectId: NUMBER_FOURTEEN, attempts: 2 }])
  })

  test("a batch that brings an event of an item and a failure of it keeps the failure, and goes on counting", () => {
    const bench = openBench()
    append(bench, [], { failures: [unreadable] })
    bench.clock.advance(MINUTE)

    expect(append(bench, [message("m9")], { failures: [unreadable] })).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(failures(bench)).toMatchObject([{ objectId: "m9", attempts: 2, firstAt: at(0), lastAt: at(1) }])
  })

  test("an item reported more than once in a batch fails once, under the reason given last", () => {
    const bench = openBench()

    expect(append(bench, [], { failures: [unreadable, { ...unreadable, reason: "too_large" }] })).toMatchObject({ failures: 1 })

    expect(failures(bench)).toMatchObject([{ objectId: "m9", reason: "too_large", attempts: 1 }])
  })

  test("keeps failures apart by stream, source, kind and object", () => {
    const bench = openBench()
    append(bench, [], { failures: [unreadable, { ...unreadable, objectId: "m8" }, { ...unreadable, kind: "comment" }] })
    append(bench, [], { failures: [unreadable], stream: "channel:another" })

    expect(failures(bench)).toHaveLength(4)
    expect(bench.db.get("SELECT max(attempts) AS most FROM sync_failure")).toEqual({ most: 1 })
  })
})

describe("appendBatch and content of another kind under a known id", () => {
  const REFUSED = { inserted: 0, duplicates: 0, failures: 1, erasedAnswers: [], changedSubjects: [] }
  const STORED_ONE = { inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] }
  /** Number 14 of the made-up code host: an issue that its source made a pull request under the one id. */
  const FOURTEEN = { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN }
  const ONE_READING_OF_FOURTEEN = [{ key: JSON.stringify([ACCOUNT, "github", NUMBER_FOURTEEN]) }]

  /** A document of the made-up tracker under the id of its issue `issue-1`, written at a minute. */
  function page(minute: number): SourceEvent {
    return document("issue-1", {}, { source: "linear", occurredAt: at(minute) })
  }

  /** A document of the made-up code host under the id of its number 14, written at a minute. */
  function pageFourteen(minute: number): SourceEvent {
    return document(NUMBER_FOURTEEN, {}, { source: "github", occurredAt: at(minute) })
  }

  /** The log, the heads and the queue: what a version that is not stored leaves as they were. */
  function kept(bench: Bench) {
    return [rows(bench.db, "source_event"), rows(bench.db, "object_head"), rows(bench.db, "job")]
  }

  /** What the log holds of number 14, in the order it was stored: each version's kind, and whether its content is kept. */
  function versionsOfFourteen(bench: Bench) {
    return bench.db
      .all<{ kind: string; op: string; content: number }>(
        "SELECT kind, op, payload_json IS NOT NULL AS content FROM source_event WHERE object_id = ? ORDER BY seq",
        NUMBER_FOURTEEN
      )
      .map(({ kind, op, content }) => `${kind} ${op} ${content === 1 ? "with" : "without"} content`)
  }

  /** The readings of an item's facts that wait in the queue, by their key. */
  function readingsAskedFor(bench: Bench) {
    return bench.db.all("SELECT key FROM job WHERE kind = 'facts' ORDER BY key")
  }

  test.each([
    ["newer than the issue", 4],
    ["older than the issue", 1]
  ])(
    "a document under the id of a stored issue, %s, is not stored: it is one failure of the document, and nothing follows from it",
    (_when, minute) => {
      const bench = openBench()
      append(bench, [issue("issue-1", {}, { occurredAt: at(2) })])
      const before = kept(bench)

      expect(append(bench, [page(minute)])).toEqual(REFUSED)

      expect(failures(bench)).toEqual([
        {
          stream: STREAM,
          source: "linear",
          kind: "document",
          objectId: "issue-1",
          reason: "kind_changed",
          attempts: 1,
          firstAt: at(0),
          lastAt: at(0),
          nextAt: null
        }
      ])
      // No row of the log, no head and no request moved: the issue is what it was, and no unit of a document is left to be cut.
      expect(kept(bench)).toEqual(before)
      expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "issue", op: "upsert", latestSeq: 1 })
      expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["object:issue-1"])
    }
  )

  test("in one batch the first content decides too: the issue is stored, and the document behind it in the batch is the failure", () => {
    const bench = openBench()

    expect(append(bench, [issue("issue-1"), page(4)])).toEqual({ ...REFUSED, inserted: 1 })

    expect(failures(bench)).toMatchObject([{ source: "linear", kind: "document", objectId: "issue-1", reason: "kind_changed" }])
    expect(storedEvents(bench.db).map((event) => event.sourceVersion)).toEqual([at(0)])
    expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "issue", op: "upsert", latestSeq: 1 })
    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["object:issue-1"])
  })

  test.each([
    ["newer than the document", 4],
    ["older than the document", 1]
  ])(
    "the first content decides what an object is: an issue under the id of a stored document, %s, is the one refused, and is neither named nor read for facts",
    (_when, minute) => {
      const bench = openBench()
      append(bench, [page(2)])
      const before = kept(bench)

      expect(append(bench, [issue("issue-1", {}, { occurredAt: at(minute) })])).toEqual(REFUSED)

      expect(failures(bench)).toMatchObject([{ source: "linear", kind: "issue", objectId: "issue-1", reason: "kind_changed", attempts: 1 }])
      // Neither the issue's unit nor a reading of its facts is asked for, and its key names nothing.
      expect(kept(bench)).toEqual(before)
      expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "document", op: "upsert", latestSeq: 1 })
      expect(resolveName(bench.db, "ENG-142")).toEqual([])
    }
  )

  test.each(["tombstone", "absent"] as const)(
    "the first content of an object whose head only a removal made is stored, whatever kind that removal named: %s",
    (op) => {
      const bench = openBench()
      append(bench, [removal(op, page(3), at(3))])
      expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "document", op })

      const stored = append(bench, [issue("issue-1", {}, { occurredAt: at(5) })])

      expect(stored).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
      expect(failures(bench)).toEqual([])
      expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "issue", op: "upsert", latestSeq: 2 })
    }
  )

  test.each([
    ["older than the deletion", 1],
    ["newer than the deletion", 5]
  ])(
    "a document under the id of a deleted issue, %s, is refused though the deletion erased what the issue said: its row still says its kind",
    (_when, minute) => {
      const bench = openBench()
      append(bench, [issue("issue-1"), removal("tombstone", issue("issue-1"), at(3))])
      expect(storedEvents(bench.db).map((event) => event.payload)).toEqual([null, null])
      const before = kept(bench)

      expect(append(bench, [page(minute)])).toEqual(REFUSED)

      expect(failures(bench)).toMatchObject([{ source: "linear", kind: "document", objectId: "issue-1", reason: "kind_changed" }])
      expect(kept(bench)).toEqual(before)
      expect(head(bench, "linear", "issue-1")).toMatchObject({ kind: "issue", op: "tombstone", latestSeq: 2 })
    }
  )

  test("the log is asked for content of another kind only under a head of a kind the event's shares no id with: a version of its object's own kind, a removal, and an issue made a pull request, in either order, cost no read more", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), numberFourteen("issue", 1)])
    const theRead = planOf(bench.db, (noting) =>
      hasContentOfAnotherKind(noting, { accountId: ACCOUNT, source: "linear", objectId: "issue-1" }, ["document"])
    )
    const stepsOf = (event: SourceEvent): string[] => planOf(bench.db, (noting) => append({ ...bench, db: noting }, [event])).split(" || ")

    const ofItsOwnKind = stepsOf(issue("issue-1", {}, { occurredAt: at(2) }))
    const ofARemoval = stepsOf(removal("absent", page(3), at(3)))
    const ofThePullRequestAnIssueWasMade = stepsOf(numberFourteen("pull_request", 5))
    const ofTheIssueItWas = stepsOf(numberFourteen("issue", 3))
    const ofAnotherKind = stepsOf(page(4))

    expect(ofItsOwnKind).not.toContain(theRead)
    expect(ofARemoval).not.toContain(theRead)
    expect(ofThePullRequestAnIssueWasMade).not.toContain(theRead)
    expect(ofTheIssueItWas).not.toContain(theRead)
    // The same question does find the read where it is made.
    expect(ofAnotherKind).toContain(theRead)
    expect(versionsOfFourteen(bench)).toHaveLength(3)
  })

  test.each<[string, SourceEvent[][]]>([
    ["in one batch", [[numberFourteen("issue", 1), numberFourteen("pull_request", 5)]]],
    ["in two batches", [[numberFourteen("issue", 1)], [numberFourteen("pull_request", 5)]]]
  ])(
    "an issue that its source made a pull request under its id is followed, %s: both versions are stored with no failure, and the head, the unit and the reading of facts asked for are the pull request's",
    async (_how, batches) => {
      const bench = openBench()

      for (const batch of batches) {
        expect(append(bench, batch)).toEqual({ ...STORED_ONE, inserted: batch.length })
        // Each batch asks for the item's facts to be read, the pull request's too; what is queued is run before the next.
        expect(readingsAskedFor(bench)).toEqual(ONE_READING_OF_FOURTEEN)
        await deriveQueued(bench)
        await drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })
      }

      expect(failures(bench)).toEqual([])
      expect(versionsOfFourteen(bench)).toEqual(["issue upsert with content", "pull_request upsert with content"])
      expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ kind: "pull_request", op: "upsert", latestSeq: 2, occurredAt: at(5) })
      // One unit under the one id, cut again from what the pull request says.
      const chunks = storedChunks(bench.db).map(({ unitKey, text }) => [
        unitKey,
        text.includes("ready for review"),
        text.includes("stays readable")
      ])
      expect(chunks).toEqual([[`object:${NUMBER_FOURTEEN}`, true, false]])
    }
  )

  test.each<[string, number, string, number]>([
    ["older than it, from before the conversion: the head stays the pull request's", 1, "pull_request", 1],
    ["newer than it: the head is the issue's, as of any two versions the newer is the head", 9, "issue", 2]
  ])("a version of the issue that arrives after the pull request's is stored, %s", (_when, minute, headKind, headSeq) => {
    const bench = openBench()
    append(bench, [numberFourteen("pull_request", 5)])

    expect(append(bench, [numberFourteen("issue", minute)])).toEqual(STORED_ONE)

    expect(failures(bench)).toEqual([])
    expect(versionsOfFourteen(bench)).toEqual(["pull_request upsert with content", "issue upsert with content"])
    expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ kind: headKind, op: "upsert", latestSeq: headSeq })
    expect(readingsAskedFor(bench)).toEqual(ONE_READING_OF_FOURTEEN)
  })

  test.each<[string, SourceEvent[]]>([
    ["the head the pull request's", [numberFourteen("issue", 1), numberFourteen("pull_request", 5)]],
    ["the head the issue's", [numberFourteen("pull_request", 1), numberFourteen("issue", 5)]]
  ])("a document under an id that holds content of an issue and of a pull request is refused, %s", (_which, held) => {
    const bench = openBench()
    append(bench, held)
    const before = kept(bench)

    expect(append(bench, [pageFourteen(7)])).toEqual(REFUSED)

    expect(failures(bench)).toMatchObject([{ source: "github", kind: "document", objectId: NUMBER_FOURTEEN, reason: "kind_changed" }])
    expect(kept(bench)).toEqual(before)
  })

  test.each(["issue", "pull_request"] as const)(
    "an item under the id of a stored document is refused whichever of its two kinds it is, and neither it nor its repository is named: %s",
    (kind) => {
      const bench = openBench()
      append(bench, [pageFourteen(2)])
      const before = kept(bench)

      expect(append(bench, [numberFourteen(kind, 4)])).toEqual(REFUSED)

      expect(failures(bench)).toMatchObject([{ source: "github", kind, objectId: NUMBER_FOURTEEN, reason: "kind_changed", attempts: 1 }])
      expect(kept(bench)).toEqual(before)
      expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ kind: "document", op: "upsert", latestSeq: 1 })
      for (const name of ["#14", "ledger-service"]) expect(resolveName(bench.db, name), name).toEqual([])
    }
  )

  test("a pull request under the id of a deleted issue, from before the deletion, is taken as any such version is: stored without its content, and the item stays deleted", () => {
    const bench = openBench()
    append(bench, [numberFourteen("issue", 1), removal("tombstone", numberFourteen("issue", 1), at(5))])

    expect(append(bench, [numberFourteen("pull_request", 3)])).toEqual(STORED_ONE)

    expect(failures(bench)).toEqual([])
    expect(versionsOfFourteen(bench)).toEqual([
      "issue upsert without content",
      "issue tombstone without content",
      "pull_request upsert without content"
    ])
    expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ op: "tombstone", latestSeq: 2, occurredAt: at(5) })
    expect(resolveName(bench.db, "#14")).toEqual([])
  })

  test("a pull request under the id of a deleted issue, newer than the deletion, is taken as any such version is: the item is live again, and is a pull request", () => {
    const bench = openBench()
    append(bench, [numberFourteen("issue", 1), removal("tombstone", numberFourteen("issue", 1), at(5))])

    expect(append(bench, [numberFourteen("pull_request", 7)])).toEqual(STORED_ONE)

    expect(failures(bench)).toEqual([])
    expect(versionsOfFourteen(bench).at(-1)).toBe("pull_request upsert with content")
    expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ kind: "pull_request", op: "upsert", latestSeq: 3, occurredAt: at(7) })
    expect(resolveName(bench.db, "#14")).toEqual([{ kind: "entity", entityId: entityIdOf(FOURTEEN), type: "pull_request" }])
  })

  test("the log is asked for content that is of neither of an item's two kinds: under a head that says a third, the pull request an issue was made is taken", () => {
    const bench = openBench()
    append(bench, [numberFourteen("issue", 1), removal("absent", numberFourteen("issue", 1), at(3))])
    // By hand, as an earlier build left a head under the kind a removal named: this build's head keeps its object's kind.
    bench.db.run("UPDATE object_head SET kind = 'document' WHERE object_id = ?", NUMBER_FOURTEEN)

    expect(append(bench, [numberFourteen("pull_request", 5)])).toEqual(STORED_ONE)

    expect(failures(bench)).toEqual([])
    expect(head(bench, "github", NUMBER_FOURTEEN)).toMatchObject({ kind: "pull_request", op: "upsert", latestSeq: 3 })
  })
})

describe("forgetOtherFailures", () => {
  const failed = (objectId: string, kind = "message"): ItemFailure => ({ source: "slack", kind, objectId, reason: "unreadable_item" })

  test("forgets the failures of a stream but those of the items it is given, which stay as they were", async () => {
    const bench = openBench()
    append(bench, [], { failures: [failed("m1"), failed("m2"), failed("m3"), failed("m2", "comment")] })
    bench.clock.advance(MINUTE)
    append(bench, [], { failures: [failed("m2")] })
    const before = failures(bench)

    await forgetOtherFailures(bench, { accountId: ACCOUNT, stream: STREAM }, new Set([failed("m2"), failed("m9")].map(itemKey)))

    expect(before).toHaveLength(4)
    expect(failures(bench)).toMatchObject([{ kind: "message", objectId: "m2", attempts: 2, firstAt: at(0), lastAt: at(1) }])
    expect(before).toContainEqual(failures(bench)[0])
  })

  test("given no item, forgets every failure of the stream, and none of another stream or another account", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [], { failures: [failed("m1"), failed("m2")] })
    append(bench, [], { failures: [failed("m1")], stream: "channel:another" })
    append(bench, [], { failures: [failed("m1")], accountId: OTHER_ACCOUNT })

    await forgetOtherFailures(bench, { accountId: ACCOUNT, stream: STREAM }, new Set())

    expect(bench.db.all("SELECT account_id AS accountId, stream FROM sync_failure ORDER BY account_id")).toEqual([
      { accountId: OTHER_ACCOUNT, stream: STREAM },
      { accountId: ACCOUNT, stream: "channel:another" }
    ])
  })

  test("goes through more failures than a page of them holds, and gives the event loop its turn after each page", async () => {
    const clock = new TurnCountingClock(START)
    const bench = openBench(clock)
    const name = (number: number): string => `m${String(number).padStart(4, "0")}`
    const all = Array.from({ length: FAILURE_PAGE_SIZE * 2 + 30 }, (_, n) => failed(name(n)))
    append(bench, [], { failures: all })
    // One of every seven stays, on each of the three pages.
    const kept = all.filter((_, n) => n % 7 === 0)

    await forgetOtherFailures(bench, { accountId: ACCOUNT, stream: STREAM }, new Set(kept.map(itemKey)))

    expect(failures(bench).map((failure) => failure.objectId)).toEqual(kept.map((failure) => failure.objectId))
    expect(clock.turns).toBe(3)
  })

  test("leaves the stream as it was when the store refuses a deletion: no page is half forgotten", async () => {
    const bench = openBench()
    append(bench, [], { failures: [failed("m1"), failed("m2"), failed("m3")] })
    const before = failures(bench)
    bench.db.exec(
      "CREATE TRIGGER refuse_m3 BEFORE DELETE ON sync_failure WHEN OLD.object_id = 'm3' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )

    await expect(forgetOtherFailures(bench, { accountId: ACCOUNT, stream: STREAM }, new Set())).rejects.toThrow("refused by the test")

    expect(failures(bench)).toEqual(before)
  })
})

describe("appendBatch and the units an event leaves stale", () => {
  test("queues the unit of each new head: at once for an issue or a document, after ten quiet seconds for messages", () => {
    const bench = openBench()

    append(bench, [message("m1"), issue("issue-1"), document("doc-1"), line(3)])

    expect(queuedUnits(bench.db)).toEqual([
      { kind: "derive", unitKey: "doc:doc-1", status: "pending", runAt: at(0) },
      { kind: "derive", unitKey: "meeting:meeting-1:0", status: "pending", runAt: at(0) },
      { kind: "derive", unitKey: "object:issue-1", status: "pending", runAt: at(0) },
      { kind: "derive", unitKey: `window:C-launch:${at(0)}`, status: "pending", runAt: at(0, 10) }
    ])
  })

  test("a burst of replies to one thread is one job, put off by each reply", () => {
    const bench = openBench()
    append(bench, [message("m2", { parentId: "m1", createdAt: at(1) })])
    bench.clock.advance(4 * SECOND)
    append(bench, [message("m3", { parentId: "m1", createdAt: at(1, 4) })])
    bench.clock.advance(4 * SECOND)
    append(bench, [message("m4", { parentId: "m1", createdAt: at(1, 8) })])

    expect(queuedUnits(bench.db)).toEqual([{ kind: "derive", unitKey: "thread:m1", status: "pending", runAt: at(0, 18) }])
  })

  test("replies that never stop put their thread's job off for a minute at most", () => {
    const bench = openBench()

    for (let reply = 0; reply < 10; reply++) {
      append(bench, [message(`m-reply-${reply}`, { parentId: "m1", createdAt: at(0, reply * 9) })])
      bench.clock.advance(9 * SECOND)
    }

    expect(queuedUnits(bench.db)).toEqual([{ kind: "derive", unitKey: "thread:m1", status: "pending", runAt: at(1) }])
  })

  test.each(["tombstone", "absent"] as const)(
    "a message that is %s makes its unit due at once, though the unit was waiting for quiet",
    (op) => {
      const bench = openBench()
      append(bench, [message("m2", { parentId: "m1", createdAt: at(1) }), message("m3", { parentId: "m1", createdAt: at(2) })])
      bench.clock.advance(4 * SECOND)

      append(bench, [removal(op, message("m3", { parentId: "m1" }), at(3))])
      const afterTheRemoval = queuedUnits(bench.db)
      bench.clock.advance(SECOND)
      append(bench, [message("m4", { parentId: "m1", createdAt: at(4) })])

      expect(afterTheRemoval).toEqual([{ kind: "derive", unitKey: "thread:m1", status: "pending", runAt: at(0, 4) }])
      expect(queuedUnits(bench.db)).toEqual(afterTheRemoval)
    }
  )

  test("a removal queues a unit of messages without a quiet period, also in a batch that brings the unit new messages", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { createdAt: at(1) })])
    bench.db.exec("DELETE FROM job")

    append(bench, [message("m3", { createdAt: at(2) }), removal("tombstone", message("m2"), at(3)), message("m4", { createdAt: at(4) })])

    expect(queuedUnits(bench.db)).toEqual([{ kind: "derive", unitKey: `window:C-launch:${at(0)}`, status: "pending", runAt: at(0) }])
  })

  test("a message's first reply leaves both its window and its new thread stale", () => {
    const bench = openBench()
    append(bench, [message("m1")])
    bench.db.exec("DELETE FROM job")

    append(bench, [message("m2", { parentId: "m1", createdAt: at(1) })])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["thread:m1", `window:C-launch:${at(0)}`])
  })

  test("a second reply leaves only the thread stale", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1) })])
    bench.db.exec("DELETE FROM job")

    append(bench, [message("m3", { parentId: "m1", createdAt: at(2) })])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["thread:m1"])
  })

  test("losing its only reply sends a message back to its window, and both units are stale again", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1) })])
    bench.db.exec("DELETE FROM job")

    append(bench, [removal("tombstone", message("m2"), at(2))])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["thread:m1", `window:C-launch:${at(0)}`])
  })

  test("losing its only reply to a removal that names another kind sends a message back to its window all the same", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1) })])
    bench.db.exec("DELETE FROM job")

    append(bench, [removal("tombstone", document("m2", {}, { source: "slack" }), at(2))])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["thread:m1", `window:C-launch:${at(0)}`])
  })

  test("a message that moves to another window leaves both windows stale", () => {
    const bench = openBench()
    append(bench, [message("m1", { createdAt: at(2) })])
    bench.db.exec("DELETE FROM job")

    append(bench, [message("m1", { createdAt: at(2), containerId: "C-archive" }, { occurredAt: at(40) })])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual([`window:C-archive:${at(0)}`, `window:C-launch:${at(0)}`])
  })

  test("a deletion leaves stale the unit the object was in", () => {
    const bench = openBench()
    append(bench, [line(9)])
    bench.db.exec("DELETE FROM job")

    append(bench, [removal("tombstone", line(9), at(5))])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["meeting:meeting-1:1"])
  })

  test("a comment's unit is stale again when what it was made on arrives or gets another name, and only then", () => {
    const bench = openBench()
    append(bench, [comment("c1", { parentId: "issue-1" }), comment("c2", { parentId: "issue-2" })])
    bench.db.exec("DELETE FROM job")

    append(bench, [issue("issue-1", { title: "Rotate the signing keys" })])
    const afterArrival = queuedUnits(bench.db).map((job) => job.unitKey)
    bench.db.exec("DELETE FROM job")
    append(bench, [issue("issue-1", { title: "Rotate the signing keys", fields: { status: "Done" } }, { occurredAt: at(1) })])
    const afterAnotherField = queuedUnits(bench.db).map((job) => job.unitKey)
    bench.db.exec("DELETE FROM job")
    append(bench, [issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(2) })])

    expect(afterArrival).toEqual(["object:c1", "object:issue-1"])
    expect(afterAnotherField).toEqual(["object:issue-1"])
    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["object:c1", "object:issue-1"])
  })

  test("a comment leaves only its own unit stale, not the unit of what it was made on", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    bench.db.exec("DELETE FROM job")

    append(bench, [comment("c1", { parentId: "issue-1" })])

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["object:c1"])
  })
})

describe("a removal and the chunks that name its object", () => {
  const QUORUM = issue("issue-1", { key: "OPS-7", title: "Zebrafinch quorum", text: "The zebrafinch quorum meets in the vault on Friday." })
  const PRINTER = issue("issue-2", { key: "OPS-8", title: "Order the badge printer", text: "The printer is on order." })
  const NOTE = comment("comment-1", { parentId: "issue-1", text: "The staging keys are done.", createdAt: at(1) }, { occurredAt: at(1) })
  const NOTE_TEXT = "Priya Raman (2026-10-10 09:01): The staging keys are done."
  const long = (word: string): string => Array.from({ length: 150 }, () => word).join(" ")
  // A thread of three chunks: its first message and the first reply, then a reply each.
  const OPENING = message("m-opening", { text: "Zebrafinch quorum meets in the vault.", createdAt: at(1) }, { occurredAt: at(1) })
  const reply = (n: number): SourceEvent =>
    message(`m-reply-${n}`, { text: long(`reply${n}`), createdAt: at(1 + n), parentId: "m-opening" }, { occurredAt: at(1 + n) })
  const THREAD = "#launch: Zebrafinch quorum meets in the vault."
  const AGREED = message("m-agreed", { text: "Agreed.", createdAt: at(3), parentId: "m-opening" }, { occurredAt: at(3) })
  const STRETCH = `window:C-launch:${at(0)}`
  // The four ways a removal is stored: as an event of a batch, and as what a reading says is gone.
  const WAYS = ["tombstone", "absent", "hidden", "deleted"] as const
  const due = (unitKey: string) => ({ kind: "derive", unitKey, status: "pending", runAt: at(0) })

  /** A bench whose store holds the chunks of these events, and whose queue holds no job. */
  async function cut(events: SourceEvent[]): Promise<Bench> {
    const bench = openBench()
    append(bench, events)
    await deriveQueued(bench)
    return bench
  }

  function titles(bench: Bench): string[] {
    return storedChunks(bench.db).map((chunk) => chunk.title)
  }

  /** Stores the removal of an object so many minutes after the start, in one of the four ways. */
  function remove(bench: Bench, way: (typeof WAYS)[number], of: SourceEvent, minutes: number): AppendResult {
    if (way === "tombstone" || way === "absent") return append(bench, [removal(way, of, at(minutes))])
    const reading = { events: [], gone: [{ objectId: of.objectId, kind: of.kind, how: way }], failures: [], at: at(minutes) }
    return appendReading(bench, { accountId: ACCOUNT, stream: STREAM, source: of.source, reading })
  }

  test.each(WAYS)("an item loses its chunks in the transaction that stores its removal (%s), and its cut stays queued", async (way) => {
    const agenda = issue("issue-1", { key: "OPS-7", title: "Zebrafinch quorum", text: `${long("zebrafinch")} ${long("quorum")}` })
    const bench = await cut([agenda, PRINTER])
    const before = titles(bench)

    remove(bench, way, agenda, 5)
    const stored = { titles: titles(bench), found: search(bench.db, "zebrafinch OR quorum"), queued: queuedUnits(bench.db) }
    assertIndexInStep(bench.db)
    await deriveQueued(bench)

    expect(before).toEqual(["OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum", "OPS-8 Order the badge printer"])
    expect(stored).toEqual({ titles: ["OPS-8 Order the badge printer"], found: [], queued: [due("object:issue-1")] })
    expect(titles(bench)).toEqual(["OPS-8 Order the badge printer"])
  })

  // A comment's chunk is cut from the comment alone, and its title names what the comment was made on.
  test.each(["absent", "hidden"] as const)(
    "a comment on an item that is removed (%s) loses its chunk with the item's, and is cut again under the title that names nothing",
    async (way) => {
      const bench = await cut([QUORUM, PRINTER, NOTE, comment("comment-2", { parentId: "issue-2", text: "It ships on Tuesday." })])
      const before = titles(bench)

      remove(bench, way, QUORUM, 5)
      const stored = { titles: titles(bench), found: search(bench.db, "zebrafinch OR staging"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(before).toEqual([
        "Comment on OPS-7 Zebrafinch quorum",
        "Comment on OPS-8 Order the badge printer",
        "OPS-7 Zebrafinch quorum",
        "OPS-8 Order the badge printer"
      ])
      // The other item and the comment on it stay as they are.
      expect(stored).toEqual({
        titles: ["Comment on OPS-8 Order the badge printer", "OPS-8 Order the badge printer"],
        found: [],
        queued: [due("object:comment-1"), due("object:issue-1")]
      })
      expect(titles(bench)).toEqual(["Comment", "Comment on OPS-8 Order the badge printer", "OPS-8 Order the badge printer"])
      expect(search(bench.db, "zebrafinch OR staging")).toEqual([NOTE_TEXT])
    }
  )

  // A deletion takes the comment out of sight with the item: what is cut under the title that names nothing is a later version.
  test.each(["tombstone", "deleted"] as const)(
    "a comment on an item that is deleted (%s) goes with it and stays out of the search after the cut, and a later version is cut under the title that names nothing",
    async (way) => {
      const bench = await cut([QUORUM, PRINTER, NOTE, comment("comment-2", { parentId: "issue-2", text: "It ships on Tuesday." })])
      const edited = comment(
        "comment-1",
        { parentId: "issue-1", text: "The staging keys are done and checked.", createdAt: at(1) },
        { occurredAt: at(6) }
      )
      const before = titles(bench)

      remove(bench, way, QUORUM, 5)
      const stored = { titles: titles(bench), found: search(bench.db, "zebrafinch OR staging"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)
      const cutAgain = { titles: titles(bench), found: search(bench.db, "zebrafinch OR staging") }
      append(bench, [edited])
      await deriveQueued(bench)

      expect(before).toEqual([
        "Comment on OPS-7 Zebrafinch quorum",
        "Comment on OPS-8 Order the badge printer",
        "OPS-7 Zebrafinch quorum",
        "OPS-8 Order the badge printer"
      ])
      // The other item and the comment on it stay as they are.
      const others = ["Comment on OPS-8 Order the badge printer", "OPS-8 Order the badge printer"]
      expect(stored).toEqual({ titles: others, found: [], queued: [due("object:comment-1"), due("object:issue-1")] })
      expect(cutAgain).toEqual({ titles: others, found: [] })
      expect(titles(bench)).toEqual(["Comment", ...others])
      expect(search(bench.db, "zebrafinch OR staging")).toEqual(["Priya Raman (2026-10-10 09:01): The staging keys are done and checked."])
    }
  )

  // Every chunk of a thread is titled after its first message, also one that is cut from later messages alone.
  test.each(WAYS)(
    "every chunk of a thread goes with its first message (%s), whose words open each title, and the thread is cut again without them",
    async (way) => {
      const bench = await cut([OPENING, reply(1), reply(2), reply(3)])
      const before = titles(bench)

      remove(bench, way, OPENING, 30)
      const stored = { titles: titles(bench), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(before).toEqual([THREAD, THREAD, THREAD])
      expect(stored).toEqual({ titles: [], queued: [due("thread:m-opening")] })
      // The oldest reply stands in for the first message.
      expect(titles(bench).map((title) => title.slice(0, 22))).toEqual(Array.from({ length: 3 }, () => "#launch: reply1 reply1"))
      expect(search(bench.db, "zebrafinch")).toEqual([])
    }
  )

  test.each(WAYS)(
    "of a thread of three chunks, the one that holds a later message goes with that message (%s), and the two others stay",
    async (way) => {
      const bench = await cut([OPENING, reply(1), reply(2), reply(3)])
      const [first, second, third] = storedChunks(bench.db)
      const lastWords = (chunks: (typeof first)[]): unknown[] => chunks.map((chunk) => chunk?.text.slice(-13))

      remove(bench, way, reply(2), 30)
      const stored = { chunks: storedChunks(bench.db), found: search(bench.db, "reply2"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(lastWords([first, second, third])).toEqual(["reply1 reply1", "reply2 reply2", "reply3 reply3"])
      expect(stored).toEqual({ chunks: [first, third], found: [], queued: [due("thread:m-opening")] })
      expect(lastWords(storedChunks(bench.db))).toEqual(["reply1 reply1", "reply3 reply3"])
    }
  )

  // A stretch of a channel is titled after the channel and a time: only the chunk a message is in holds a word of it.
  test.each(WAYS)(
    "of a stretch of a channel, the chunk that holds a message goes with it (%s), and a chunk that holds none of its words stays",
    async (way) => {
      const early = message("m-early", { text: `Zebrafinch ${long("early")}`, createdAt: at(1) }, { occurredAt: at(1) })
      const late = message("m-late", { text: long("late"), createdAt: at(2) }, { occurredAt: at(2) })
      const bench = await cut([early, late])
      const [, other] = storedChunks(bench.db)

      remove(bench, way, early, 30)
      const stored = { chunks: storedChunks(bench.db), found: search(bench.db, "zebrafinch OR early"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(other).toMatchObject({ unitKey: STRETCH, ordinal: 1, title: "#launch, 2026-10-10 09:00" })
      expect(stored).toEqual({ chunks: [other], found: [], queued: [due(STRETCH)] })
      // Cut again, the stretch is the one chunk of the message that is left.
      expect(storedChunks(bench.db)).toMatchObject([{ unitKey: STRETCH, ordinal: 0, text: other?.text }])
    }
  )

  // An absence erases nothing: what its object said stays in the log's own row, so no emptying of the log file is owed for it.
  test.each([
    ["tombstone", ["derive", "derive", "facts", "truncate-log"]],
    ["absent", ["derive", "derive", "facts"]],
    ["hidden", ["derive", "derive", "facts"]],
    ["deleted", ["derive", "derive", "facts", "truncate-log"]]
  ] as const)(
    "a removal that takes chunks (%s) asks for the cuts of their units, and for the log file's emptying only where it is a deletion",
    async (way, kinds) => {
      const bench = await cut([QUORUM, NOTE])

      remove(bench, way, QUORUM, 5)

      expect(titles(bench)).toEqual([])
      expect(bench.db.all<{ kind: string }>("SELECT kind FROM job ORDER BY kind").map((job) => job.kind)).toEqual(kinds)
    }
  )

  test("a removal takes no chunk that names an object of the same id in another account or under another source", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [QUORUM, { ...QUORUM, source: "github" }])
    append(bench, [QUORUM], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)

    append(bench, [removal("tombstone", QUORUM, at(5))])

    expect(bench.db.all("SELECT account_id AS accountId, source FROM chunk ORDER BY rowid")).toEqual([
      { accountId: ACCOUNT, source: "github" },
      { accountId: OTHER_ACCOUNT, source: "linear" }
    ])
    expect(queuedUnits(bench.db)).toEqual([due("object:issue-1")])
  })

  // The message's newest version places it in its thread: only the chunk's own note of what it was cut from finds the stretch.
  test.each<[how: string, store: (bench: Bench) => void]>([
    ["deleted in the batch that brings its first reply", (bench) => append(bench, [AGREED, removal("tombstone", OPENING, at(4))])],
    ["out of sight in the batch that brings its first reply", (bench) => append(bench, [AGREED, removal("absent", OPENING, at(4))])],
    [
      "deleted in the batch after the one that brought its first reply",
      (bench) => {
        append(bench, [AGREED])
        append(bench, [removal("tombstone", OPENING, at(4))])
      }
    ]
  ])(
    "a message that left its stretch of a channel for a thread, and is %s before the stretch is cut again, is in no chunk",
    async (_how, store) => {
      const lunch = message("m-lunch", { text: "Lunch is at noon.", createdAt: at(2) }, { occurredAt: at(2) })
      const bench = await cut([OPENING, lunch])
      const before = storedChunks(bench.db).map((chunk) => chunk.unitKey)

      store(bench)
      const stored = { titles: titles(bench), found: search(bench.db, "zebrafinch OR lunch"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(before).toEqual([STRETCH])
      expect(stored).toEqual({ titles: [], found: [], queued: [due("thread:m-opening"), due(STRETCH)] })
      // Cut again at their turn, the stretch is the message that is left, and the thread the reply.
      expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.text])).toEqual([
        ["thread:m-opening", "Maya Okafor (2026-10-10 09:03): Agreed."],
        [STRETCH, "Maya Okafor (2026-10-10 09:02): Lunch is at noon."]
      ])
      expect(search(bench.db, "zebrafinch")).toEqual([])
    }
  )

  // The comment's newest version says what it is made on now, and its chunk is titled after what an older version was made on.
  test.each(["tombstone", "absent"] as const)(
    "a comment that was moved to another item is in no chunk titled after the first once that item is %s, before the comment is cut again",
    async (op) => {
      const moved = comment(
        "comment-1",
        { parentId: "issue-2", text: "The staging keys are done.", createdAt: at(1) },
        { occurredAt: at(4) }
      )
      const bench = await cut([QUORUM, PRINTER, NOTE])
      const before = titles(bench)

      append(bench, [moved, removal(op, QUORUM, at(5))])
      const stored = { titles: titles(bench), found: search(bench.db, "zebrafinch OR staging"), queued: queuedUnits(bench.db) }
      assertIndexInStep(bench.db)
      await deriveQueued(bench)

      expect(before).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum", "OPS-8 Order the badge printer"])
      expect(stored).toEqual({
        titles: ["OPS-8 Order the badge printer"],
        found: [],
        queued: [due("object:comment-1"), due("object:issue-1")]
      })
      expect(titles(bench)).toEqual(["Comment on OPS-8 Order the badge printer", "OPS-8 Order the badge printer"])
      expect(search(bench.db, "zebrafinch OR staging")).toEqual([NOTE_TEXT])
    }
  )

  test("a deletion stored behind a newer version, whose cut still waits, takes away the chunk cut from the version it erased", async () => {
    const restored = issue(
      "issue-1",
      { key: "OPS-7", title: "Wombat quorum", text: "The wombat quorum meets on Monday." },
      { occurredAt: at(9) }
    )
    const bench = await cut([QUORUM])
    append(bench, [restored])

    append(bench, [removal("tombstone", QUORUM, at(5))])
    const stored = { titles: titles(bench), queued: queuedUnits(bench.db) }
    assertIndexInStep(bench.db)
    await deriveQueued(bench)

    expect(bench.db.all("SELECT op, payload_json IS NULL AS erased FROM source_event ORDER BY occurred_at")).toEqual([
      { op: "upsert", erased: 1 },
      { op: "tombstone", erased: 1 },
      { op: "upsert", erased: 0 }
    ])
    expect(stored).toEqual({ titles: [], queued: [due("object:issue-1")] })
    expect(titles(bench)).toEqual(["OPS-7 Wombat quorum"])
    expect(search(bench.db, "zebrafinch")).toEqual([])
  })

  // A deletion takes every chunk that names its object, also one cut from a version it leaves alone: the chunk goes, and is cut anew.
  test("a deletion stored behind a newer version that is cut already takes that chunk too, and has the unit cut again at once", async () => {
    const written = message("m1", { text: "Written again after a deletion." }, { occurredAt: at(9) })
    const bench = await cut([written])
    const before = search(bench.db, "written")

    append(bench, [removal("tombstone", written, at(5))])
    const stored = { found: search(bench.db, "written"), jobs: bench.db.all("SELECT kind, run_at AS runAt FROM job ORDER BY kind") }
    await deriveQueued(bench)

    expect(before).toEqual(["Maya Okafor (2026-10-10 09:00): Written again after a deletion."])
    // The message's stretch waits for no quiet, and the log file is emptied though no version lost its content.
    expect(stored).toEqual({
      found: [],
      jobs: [
        { kind: "derive", runAt: at(0) },
        { kind: "truncate-log", runAt: at(0, 2) }
      ]
    })
    expect(storedEvents(bench.db)[0]).toMatchObject({ payload: { text: "Written again after a deletion." } })
    expect(search(bench.db, "written")).toEqual(before)
  })

  // Behind a newer version a deletion leaves no unit stale by itself: each is cut again only because a chunk of it went.
  test("a deletion stored behind a newer version has every unit it took a chunk from cut again: the item's, and that of a comment on it", async () => {
    const newer = issue("issue-1", { key: "OPS-7", title: "Zebrafinch quorum" }, { occurredAt: at(9) })
    const bench = await cut([newer, NOTE])
    const before = titles(bench)

    append(bench, [removal("tombstone", newer, at(5))])
    const stored = { titles: titles(bench), queued: queuedUnits(bench.db) }
    await deriveQueued(bench)

    expect(before).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect(stored).toEqual({ titles: [], queued: [due("object:comment-1"), due("object:issue-1")] })
    expect(titles(bench)).toEqual(before)
  })

  // What changed is not removed: its chunk says the older words until its unit is cut again, and a search finds them.
  test("an item that changed, and a comment on an item that was renamed, keep their chunks until they are cut again", async () => {
    const bench = await cut([QUORUM, NOTE])

    append(bench, [
      issue("issue-1", { key: "OPS-7", title: "Wombat quorum", text: "The wombat quorum meets on Monday." }, { occurredAt: at(5) })
    ])

    expect(titles(bench)).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect(search(bench.db, "zebrafinch")).toHaveLength(2)
    expect(queuedUnits(bench.db)).toEqual([due("object:comment-1"), due("object:issue-1")])
  })

  test("a message that gains its first reply leaves the chunk of its stretch in the search until the stretch is cut again", async () => {
    const lunch = message("m-lunch", { text: "Lunch is at noon.", createdAt: at(2) }, { occurredAt: at(2) })
    const bench = await cut([OPENING, lunch])
    const before = storedChunks(bench.db)

    append(bench, [AGREED])

    expect(storedChunks(bench.db)).toEqual(before)
    expect(search(bench.db, "zebrafinch")).toHaveLength(1)
    // Nothing was removed: both units wait out their quiet period.
    expect(queuedUnits(bench.db).map((job) => [job.unitKey, job.runAt])).toEqual([
      ["thread:m-opening", at(0, 10)],
      [STRETCH, at(0, 10)]
    ])
  })

  // The object is in sight in its newest version, and nothing of it was erased.
  test("an absence stored behind a newer version takes no chunk away, and asks for no cut", async () => {
    const newer = issue("issue-1", { key: "OPS-7", title: "Zebrafinch quorum" }, { occurredAt: at(9) })
    const bench = await cut([newer, NOTE])

    expect(append(bench, [removal("absent", newer, at(5))])).toMatchObject({ inserted: 1 })

    expect(titles(bench)).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect(search(bench.db, "zebrafinch")).toHaveLength(2)
    // An issue's own record is read again for any version of it, a removal too: that is the one job, and no cut is asked.
    expect(bench.db.all("SELECT kind FROM job")).toEqual([{ kind: "facts" }])
  })

  test("a batch that fails after its removal takes no chunk away", async () => {
    const bench = await cut([QUORUM, NOTE])
    refuseObject(bench.db, "issue-refused")

    expect(() => append(bench, [removal("tombstone", QUORUM, at(5)), issue("issue-refused")])).toThrow("refused by the test")

    expect(titles(bench)).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect(search(bench.db, "zebrafinch")).toHaveLength(2)
    assertIndexInStep(bench.db)
  })
})

describe("the comments of a deleted object", () => {
  const FIRST = comment("comment-1", { createdAt: at(1) })
  const SECOND = comment("comment-2", { createdAt: at(2) })

  function isLive(bench: Bench, objectId: string, source = "linear"): boolean {
    return readPlacement(bench.db, { accountId: ACCOUNT, source, objectId }) !== undefined
  }

  /** What the log holds of an object, oldest first: each version's change, name and way in, and its content or null. */
  function versionsOf(bench: Bench, objectId: string) {
    return bench.db
      .all<{ op: string; sourceVersion: string; via: string; payloadJson: string | null }>(
        "SELECT op, source_version AS sourceVersion, via, payload_json AS payloadJson FROM source_event WHERE object_id = ? ORDER BY seq",
        objectId
      )
      .map(({ payloadJson, ...version }) => ({ ...version, payload: payloadJson === null ? null : (JSON.parse(payloadJson) as unknown) }))
  }

  function unitKeys(bench: Bench): string[] {
    return storedChunks(bench.db).map((chunk) => chunk.unitKey)
  }

  test("a deletion puts each live comment on the object out of sight in its transaction, timed at the deletion", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), FIRST, SECOND, comment("comment-3", { parentId: "issue-2", createdAt: at(3) })])
    await deriveQueued(bench)
    const before = unitKeys(bench)

    const stored = append(bench, [removal("tombstone", issue("issue-1"), at(5))])
    const straightAfter = unitKeys(bench)
    await deriveQueued(bench)

    // The item's own entity, which its names made, goes with it.
    const subject = entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "issue-1" })
    expect(stored).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [subject] })
    const name = `${at(1)}+gone@${at(5)}`
    expect(head(bench, "linear", "comment-1")).toMatchObject({ op: "absent", occurredAt: at(5), sourceVersion: name, stream: STREAM })
    expect(versionsOf(bench, "comment-1")).toEqual([
      { op: "upsert", sourceVersion: at(1), via: "poll", payload: FIRST.payload },
      { op: "absent", sourceVersion: name, via: "reconcile", payload: null }
    ])
    expect(["comment-1", "comment-2", "comment-3"].map((objectId) => isLive(bench, objectId))).toEqual([false, false, true])
    // Their chunks went in the batch's transaction, and the cuts it made due bring none back.
    expect(before).toEqual(["object:comment-1", "object:comment-2", "object:comment-3", "object:issue-1"])
    expect(straightAfter).toEqual(["object:comment-3"])
    expect(unitKeys(bench)).toEqual(["object:comment-3"])
  })

  test("a comment whose newest version is later than the deletion is put out of sight at its own time", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), comment("comment-1", { createdAt: at(1) }, { occurredAt: at(8) })])

    append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    expect(head(bench, "linear", "comment-1")).toMatchObject({ op: "absent", occurredAt: at(8), sourceVersion: `${at(8)}+gone@${at(5)}` })
    expect(isLive(bench, "comment-1")).toBe(false)
  })

  test("a deletion that lands behind a newer version of the object leaves its comments live", () => {
    const bench = openBench()
    append(bench, [issue("issue-1", {}, { occurredAt: at(9) }), FIRST])

    expect(append(bench, [removal("tombstone", issue("issue-1"), at(5))])).toMatchObject({ inserted: 1 })

    expect(head(bench, "linear", "issue-1")).toMatchObject({ op: "upsert", occurredAt: at(9) })
    expect(isLive(bench, "comment-1")).toBe(true)
    expect(versionsOf(bench, "comment-1")).toHaveLength(1)
  })

  test("a deletion of an object the store never held hides the comments it holds of it", () => {
    const bench = openBench()
    append(bench, [comment("comment-1", { parentId: "issue-7" })])

    append(bench, [removal("tombstone", issue("issue-7"), at(5))])

    expect(isLive(bench, "comment-1")).toBe(false)
  })

  test("a deleted message keeps its replies", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1) })])

    append(bench, [removal("tombstone", message("m1"), at(5))])

    expect(isLive(bench, "m2", "slack")).toBe(true)
  })

  test("a document's comments go with it, and the same deletion a second time writes nothing more", () => {
    const bench = openBench()
    const plan = document("doc-1")
    append(bench, [plan, comment("comment-1", { parentId: "doc-1", createdAt: at(1) }, { source: "gdrive" })])
    append(bench, [removal("tombstone", plan, at(5))])
    const hidden = { live: isLive(bench, "comment-1", "gdrive"), versions: versionsOf(bench, "comment-1").length }

    const again = append(bench, [removal("tombstone", plan, at(5)), removal("tombstone", plan, at(5, 1))])

    expect(hidden).toEqual({ live: false, versions: 2 })
    expect(again).toMatchObject({ inserted: 1, duplicates: 1 })
    expect(versionsOf(bench, "comment-1")).toHaveLength(2)
  })

  test("a comment that is already out of sight, and one that was deleted, get no row more when the object they were made on is deleted", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), FIRST, SECOND])
    append(bench, [removal("absent", FIRST, at(3)), removal("tombstone", SECOND, at(3))])
    const before = [head(bench, "linear", "comment-1"), head(bench, "linear", "comment-2")]

    append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    expect([versionsOf(bench, "comment-1"), versionsOf(bench, "comment-2")].map((versions) => versions.length)).toEqual([2, 2])
    expect([head(bench, "linear", "comment-1"), head(bench, "linear", "comment-2")]).toEqual(before)
  })

  // The comment's own read by id is what erases its text where its source deleted it: the absence only hides it.
  test("a comment that is failing in the stream of the deletion is failing still once it is put out of sight", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), FIRST])
    append(bench, [], { failures: [{ source: "linear", kind: "comment", objectId: "comment-1", reason: "item_unread" }] })
    const before = failures(bench)

    append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    expect(before).toEqual([expect.objectContaining({ stream: STREAM, kind: "comment", objectId: "comment-1", attempts: 1 })])
    expect(failures(bench)).toEqual(before)
    expect(isLive(bench, "comment-1")).toBe(false)
  })

  // The other tests here read the store once the batch has returned: this one fails where the absences have a transaction of their own.
  test("a deletion whose comment cannot be put out of sight is not stored either", () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), FIRST])
    bench.db.exec(
      `CREATE TRIGGER refuse_absence BEFORE INSERT ON source_event WHEN NEW.op = 'absent'
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    expect(() => append(bench, [removal("tombstone", issue("issue-1"), at(5))])).toThrow("refused by the test")

    expect(head(bench, "linear", "issue-1")).toMatchObject({ op: "upsert" })
    expect(storedEvents(bench.db).map((event) => [event.objectId, event.op, event.payload !== null])).toEqual([
      ["issue-1", "upsert", true],
      ["comment-1", "upsert", true]
    ])
  })
})

describe("appendBatch and the stream an object was read in", () => {
  const OTHER_STREAM = "channel:general"

  test("a new object's head records the stream its batch was read in", () => {
    const bench = openBench()

    append(bench, [message("m1")])
    append(bench, [message("m2")], { stream: OTHER_STREAM })

    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, stream: STREAM })
    expect(head(bench, "slack", "m2")).toMatchObject({ latestSeq: 2, stream: OTHER_STREAM })
  })

  test("a newer version read in another stream moves the head's stream there", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Monday." })])

    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(4) })], { stream: OTHER_STREAM })

    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, occurredAt: at(4), stream: OTHER_STREAM })
  })

  test("an older version read in another stream leaves the head's stream where it was", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(4) })])

    append(bench, [message("m1", { text: "The rollout starts on Monday." })], { stream: OTHER_STREAM })

    expect(storedEvents(bench.db)).toHaveLength(2)
    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, occurredAt: at(4), stream: STREAM })
  })

  test.each(["tombstone", "absent"] as const)("the head of a removal records the stream that brought the removal: %s", (op) => {
    const bench = openBench()
    append(bench, [message("m1")])

    append(bench, [removal(op, message("m1"), at(3))], { stream: OTHER_STREAM })

    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 2, op, stream: OTHER_STREAM })
  })

  test("an older version that gives a removal's head what placed the object leaves the head's stream where it was", () => {
    const bench = openBench()
    append(bench, [removal("absent", message("m1"), at(3))])

    append(bench, [message("m1", { containerId: "C-random" })], { stream: OTHER_STREAM })

    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, op: "absent", containerId: "C-random", stream: STREAM })
  })

  test("a duplicate changes no stream", () => {
    const bench = openBench()
    append(bench, [message("m1")])

    expect(append(bench, [message("m1")], { stream: OTHER_STREAM })).toMatchObject({ inserted: 0, duplicates: 1 })

    expect(head(bench, "slack", "m1")).toMatchObject({ latestSeq: 1, stream: STREAM })
  })
})

describe("appendBatch and a person", () => {
  const MAYA = "linear:user:u-maya"

  test("a person is stored with its content and moves a head like any object, and leaves no unit stale: nothing is queued", () => {
    const bench = openBench()
    const maya = person("u-maya")
    const renamed = person("u-maya", { displayName: "Maya Okafor-Brandt" }, { occurredAt: at(5) })

    const appended = [append(bench, [maya]), append(bench, [renamed])]

    expect(appended).toEqual([
      { inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] },
      { inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] }
    ])
    expect(storedEvents(bench.db)).toEqual([
      { seq: 1, objectId: MAYA, sourceVersion: at(0), op: "upsert", payload: maya.payload },
      { seq: 2, objectId: MAYA, sourceVersion: at(5), op: "upsert", payload: renamed.payload }
    ])
    expect(head(bench, "linear", MAYA)).toMatchObject({
      kind: "person",
      latestSeq: 2,
      op: "upsert",
      occurredAt: at(5),
      createdAt: at(0),
      parentId: null,
      containerId: null,
      key: null
    })
    expect(queuedUnits(bench.db)).toEqual([])
  })

  test("a person whose source does not say when they joined has a head with no creation time, and is live", () => {
    const bench = openBench()

    append(bench, [person("u-theo", { createdAt: null }, { occurredAt: at(4) })])

    expect(head(bench, "linear", "linear:user:u-theo")).toMatchObject({ kind: "person", op: "upsert", occurredAt: at(4), createdAt: null })
    expect(readPlacement(bench.db, { accountId: ACCOUNT, source: "linear", objectId: "linear:user:u-theo" })).toMatchObject({
      kind: "person",
      createdAt: null
    })
  })

  test("beside an issue in one batch, only the issue's unit is queued", () => {
    const bench = openBench()

    expect(append(bench, [person("u-theo"), issue("issue-1"), person("u-maya")])).toEqual({
      inserted: 3,
      duplicates: 0,
      failures: 0,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual(["object:issue-1"])
  })

  test("a person not named by its id is no event: it is a failure under what it was named, and the rest of its batch is stored", () => {
    const bench = openBench()
    const misnamed: SourceEvent = { ...person("u-maya"), objectId: "u-maya" }

    expect(append(bench, [misnamed, issue("issue-1")])).toEqual({
      inserted: 1,
      duplicates: 0,
      failures: 1,
      erasedAnswers: [],
      changedSubjects: []
    })

    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["issue-1"])
    expect(failures(bench)).toMatchObject([{ source: "linear", kind: "person", objectId: "u-maya", reason: "invalid_event" }])
    expect(head(bench, "linear", "u-maya")).toBeUndefined()
  })

  test("a person's tombstone erases its content, as the deletion of any object does, and queues nothing", () => {
    const bench = openBench()
    append(bench, [person("u-maya")])

    append(bench, [removal("tombstone", person("u-maya"), at(3))])

    expect(storedEvents(bench.db)).toEqual([
      { seq: 1, objectId: MAYA, sourceVersion: at(0), op: "upsert", payload: null },
      { seq: 2, objectId: MAYA, sourceVersion: at(3), op: "tombstone", payload: null }
    ])
    expect(head(bench, "linear", MAYA)).toMatchObject({ kind: "person", latestSeq: 2, op: "tombstone" })
    expect(queuedUnits(bench.db)).toEqual([])
  })
})

describe("the event log", () => {
  test("the database itself refuses to change a field of a stored event", () => {
    const bench = openBench()
    append(bench, [message("m1")])

    const changes = [
      "occurred_at = '2030-01-01T00:00:00.000Z'",
      "payload_json = '{}'",
      "visibility = 'dm'",
      "actor_ref = 'U-theo'",
      "content_hash = ''",
      "content_hash = 'another-hash'"
    ]
    for (const change of changes) {
      expect(() => bench.db.run(`UPDATE source_event SET ${change} WHERE seq = 1`), change).toThrow(
        "source_event is append-only: an update may only erase a payload and its hash"
      )
    }
    expect(storedEvents(bench.db)).toMatchObject([{ seq: 1, payload: { text: "The rollout starts on Monday." } }])
  })

  test("the database itself refuses to delete an event while its account is connected, paused or in error", () => {
    const bench = openBench()
    append(bench, [message("m1")])

    for (const status of ["connected", "paused", "error"]) {
      bench.db.run("UPDATE source_account SET status = ? WHERE id = ?", status, ACCOUNT)
      expect(() => bench.db.run("DELETE FROM source_event WHERE seq = 1"), status).toThrow(
        "source_event is append-only: rows are removed only with a disconnected account"
      )
    }
    expect(storedEvents(bench.db)).toHaveLength(1)
  })

  test("the database itself refuses to replace a stored event, whether by its identity or by its place in the log", () => {
    const bench = openBench()
    append(bench, [message("m1")])
    const before = rows(bench.db, "source_event")
    const rest =
      "account_id, source, kind, object_id, source_version, op, via, occurred_at, received_at, actor_ref, content_hash, visibility"
    const replacements = [
      `INSERT OR REPLACE INTO source_event (event_id, ${rest}, payload_json) SELECT event_id, ${rest}, '{}' FROM source_event`,
      `REPLACE INTO source_event (seq, event_id, ${rest}, payload_json) SELECT seq, 'another-id', ${rest}, NULL FROM source_event`
    ]

    for (const replacement of replacements) {
      expect(() => bench.db.run(replacement), replacement).toThrow(
        "source_event is append-only: rows are removed only with a disconnected account"
      )
    }
    expect(rows(bench.db, "source_event")).toEqual(before)
  })

  test("lets a payload be erased, with its hash or without, and nothing else with it", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2")])

    expect(() => bench.db.run("UPDATE source_event SET payload_json = NULL, via = 'push' WHERE seq = 1")).toThrow(/append-only/)
    expect(() => bench.db.run("UPDATE source_event SET payload_json = NULL, content_hash = 'another-hash' WHERE seq = 1")).toThrow(
      /append-only/
    )
    expect(bench.db.run("UPDATE source_event SET payload_json = NULL WHERE seq = 1").changes).toBe(1)
    expect(bench.db.run("UPDATE source_event SET payload_json = NULL, content_hash = '' WHERE seq = 2").changes).toBe(1)
  })
})
