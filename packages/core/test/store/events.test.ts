import { describe, expect, test } from "vitest"
import { ITEM_KINDS, personRef, type SourceEvent } from "../../src/connectors/contract"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { deleteAccount } from "../../src/store/accounts"
import { readChunk } from "../../src/store/chunks"
import {
  deletionReceivedSince,
  erasePayloadsBefore,
  eventTimes,
  isErased,
  objectsOfKinds,
  readHead,
  storedVersion,
  versionsBefore,
  versionVisibilities
} from "../../src/store/events"
import { FakeClock } from "../../src/testing/index"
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
  message,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  OTHER_ACCOUNT,
  person,
  removal,
  START,
  storedEvents,
  type Bench
} from "../ingest/support"
import { planOf } from "./support"

/** A bench whose log holds three events: a message, a reply to it, and that reply as it was edited six minutes after it was written. */
function benchWithAnEdit(): Bench {
  const bench = openBench()
  append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1), text: "Monday works." })])
  append(bench, [
    message("m2", { parentId: "m1", createdAt: at(1), text: "Tuesday works better." }, { occurredAt: at(7), sourceVersion: "edited" })
  ])
  return bench
}

describe("eventTimes", () => {
  test("gives when each of the events named happened, by its place in the log: each version of an edited message has a time of its own", () => {
    const { db } = benchWithAnEdit()

    expect(storedEvents(db).map((event) => [event.seq, event.objectId])).toEqual([
      [1, "m1"],
      [2, "m2"],
      [3, "m2"]
    ])
    expect(eventTimes(db, [1, 2, 3])).toEqual(
      new Map([
        [1, at(0)],
        [2, at(1)],
        [3, at(7)]
      ])
    )
  })

  test("gives the events named and no other, in whatever order they are named, and one that is named twice once", () => {
    const { db } = benchWithAnEdit()

    expect(eventTimes(db, [3, 1, 3])).toEqual(
      new Map([
        [1, at(0)],
        [3, at(7)]
      ])
    )
  })

  test("has no entry for a number the log does not hold, beside the entries of those it holds", () => {
    const { db } = benchWithAnEdit()

    expect(eventTimes(db, [99, 2, 0, -1, 1.5])).toEqual(new Map([[2, at(1)]]))
    expect(eventTimes(db, [4])).toEqual(new Map())
  })

  test("gives an empty map for no numbers, and asks nothing of the database for it", () => {
    const { db } = benchWithAnEdit()
    const none = eventTimes(db, [])

    db.close()

    expect(none).toEqual(new Map())
    // A closed database refuses whatever it is asked: for no numbers it is asked nothing.
    expect(eventTimes(db, [])).toEqual(new Map())
    expect(() => eventTimes(db, [1])).toThrow(/not open/)
  })

  test("dates the spans of a chunk: each names the event its text was cut from, and an edited message is dated by its edit", async () => {
    const bench = benchWithAnEdit()
    await deriveQueued(bench)
    const stored = bench.db.all<{ id: string }>("SELECT id FROM chunk WHERE unit_key = ?", "thread:m1")
    const spans = stored.flatMap(({ id }) => readChunk(bench.db, id)?.spans ?? [])
    const seqs = spans.map((span) => span.eventSeq)

    expect(spans.map((span) => span.objectId)).toEqual(["m1", "m2"])
    expect(seqs).toEqual([1, 3])
    expect(eventTimes(bench.db, seqs)).toEqual(
      new Map([
        [1, at(0)],
        [3, at(7)]
      ])
    )
  })
})

describe("the stored versions of an object", () => {
  const PLAN = { accountId: ACCOUNT, source: "gdrive", objectId: "d-plan" }

  /**
   * A bench whose log holds five versions of the plan: two drafts whose content is erased, an absence, the private version named,
   * and one after it; beside them a version of another document and a person's, between the plan's.
   */
  function benchOfVersions(): { bench: Bench; seqs: number[] } {
    const bench = openBench()
    const draft = document("d-plan", { text: "First draft." }, { occurredAt: at(0) })
    append(bench, [
      draft,
      document("d-plan", { text: "Second draft." }, { occurredAt: at(1) }),
      document("d-other", {}, { occurredAt: at(1) })
    ])
    append(bench, [removal("absent", draft, at(2)), person("u-maya", {}, { occurredAt: at(2) })])
    append(bench, [document("d-plan", { text: "We cap webhook retries at 3." }, { occurredAt: at(3), visibility: "private" })])
    append(bench, [document("d-plan", { text: "We cap webhook retries at 5." }, { occurredAt: at(4) })])
    erasePayloadsBefore(bench.db, PLAN, { occurredAt: at(2), sourceVersion: at(2) })
    const seqs = storedEvents(bench.db)
      .filter((event) => event.objectId === "d-plan")
      .map((event) => event.seq)
    return { bench, seqs }
  }

  test("gives one by its number: its kind, operation, time, visibility and text, the text null once its content is erased", () => {
    const { bench, seqs } = benchOfVersions()
    const [, second, absence, named] = seqs

    expect(seqs).toHaveLength(5)
    expect(storedVersion(bench.db, named ?? 0)).toEqual({
      eventSeq: named,
      kind: "document",
      op: "upsert",
      occurredAt: at(3),
      visibility: "private",
      text: "We cap webhook retries at 3."
    })
    expect(storedVersion(bench.db, second ?? 0)).toEqual({
      eventSeq: second,
      kind: "document",
      op: "upsert",
      occurredAt: at(1),
      visibility: "public",
      text: null
    })
    expect(storedVersion(bench.db, absence ?? 0)).toMatchObject({ op: "absent", text: null })
  })

  test("gives a text null for a version that holds none, and nothing for a number the log does not hold", () => {
    const { bench } = benchOfVersions()
    const [personVersion] = storedEvents(bench.db).filter((event) => event.objectId === personRef("linear", "u-maya"))

    expect(storedVersion(bench.db, personVersion?.seq ?? 0)).toMatchObject({ kind: "person", op: "upsert", text: null })
    expect(storedVersion(bench.db, 999)).toBeUndefined()
    expect(storedVersion(bench.db, 0)).toBeUndefined()
  })

  test("gives the versions before one, newest first and at most the limit: an erased one with its text null, and an absence with its operation", () => {
    const { bench, seqs } = benchOfVersions()
    const [first, second, absence, named] = seqs

    expect(versionsBefore(bench.db, PLAN, named ?? 0, 2)).toEqual([
      { eventSeq: absence, kind: "document", op: "absent", occurredAt: at(2), visibility: "public", text: null },
      { eventSeq: second, kind: "document", op: "upsert", occurredAt: at(1), visibility: "public", text: null }
    ])
    expect(versionsBefore(bench.db, PLAN, named ?? 0, 100).map((version) => version.eventSeq)).toEqual([absence, second, first])
  })

  test("gives none of a version after the one named, of another object, or before the first, and none for a number the log does not hold", () => {
    const { bench, seqs } = benchOfVersions()
    const [first, , , named, last] = seqs

    expect(versionsBefore(bench.db, PLAN, last ?? 0, 100).map((version) => version.eventSeq)).toEqual(seqs.slice(0, 4).reverse())
    expect(versionsBefore(bench.db, PLAN, named ?? 0, 100).map((version) => version.eventSeq)).not.toContain(last)
    expect(versionsBefore(bench.db, PLAN, first ?? 0, 100)).toEqual([])
    expect(versionsBefore(bench.db, PLAN, 999, 100)).toEqual([])
  })

  test("reads one version by the log's key, and the versions before one through the log's index by object, newest first with no sort", () => {
    const { bench, seqs } = benchOfVersions()
    const named = seqs.at(3) ?? 0

    expect(planOf(bench.db, (noting) => storedVersion(noting, named))).toBe("SEARCH source_event USING INTEGER PRIMARY KEY (rowid=?)")
    expect(planOf(bench.db, (noting) => versionsBefore(noting, PLAN, named, 100))).toBe(
      "SEARCH source_event USING INDEX source_event_object (account_id=? AND source=? AND object_id=? AND occurred_at<?) | SCALAR SUBQUERY 1 | SEARCH source_event USING INTEGER PRIMARY KEY (rowid=?) | REUSE SUBQUERY 1"
    )
  })
})

describe("versionVisibilities", () => {
  /** A bench whose log holds a public message, a private one, a direct message, and the first edited where only some can see it. */
  function benchOfVisibilities(): Bench {
    const bench = openBench()
    append(bench, [
      message("m1"),
      message("m2", { createdAt: at(1) }, { visibility: "private" }),
      message("m3", { createdAt: at(2) }, { visibility: "dm" })
    ])
    append(bench, [message("m1", {}, { occurredAt: at(7), sourceVersion: "edited", visibility: "private" })])
    return bench
  }

  test("gives the visibility of each version named, by its place in the log: each version of an edited message has its own", () => {
    const { db } = benchOfVisibilities()

    expect(storedEvents(db).map((event) => [event.seq, event.objectId])).toEqual([
      [1, "m1"],
      [2, "m2"],
      [3, "m3"],
      [4, "m1"]
    ])
    expect(versionVisibilities(db, [4, 3, 2, 1])).toEqual(
      new Map([
        [1, "public"],
        [2, "private"],
        [3, "dm"],
        [4, "private"]
      ])
    )
  })

  test("leaves out a number the log does not hold, and gives a version whose content is erased all the same", () => {
    const { db } = benchOfVisibilities()
    erasePayloadsBefore(db, { accountId: ACCOUNT, source: "slack", objectId: "m1" }, { occurredAt: at(7), sourceVersion: "edited" })

    expect(storedVersion(db, 1)).toMatchObject({ text: null })
    expect(versionVisibilities(db, [99, 1, 0, -1, 1.5, 3, 1])).toEqual(
      new Map([
        [1, "public"],
        [3, "dm"]
      ])
    )
    expect(versionVisibilities(db, [5])).toEqual(new Map())
  })

  test("gives an empty map for no numbers, and asks nothing of the database for it", () => {
    const { db } = benchOfVisibilities()

    db.close()

    // A closed database refuses whatever it is asked: for no numbers it is asked nothing.
    expect(versionVisibilities(db, [])).toEqual(new Map())
    expect(() => versionVisibilities(db, [1])).toThrow(/not open/)
  })

  test("reads each version by the log's key, and scans no table of the log", () => {
    const { db } = benchOfVisibilities()

    const steps = planOf(db, (noting) => versionVisibilities(noting, [1, 3]))

    expect(steps).toContain("SEARCH source_event USING INTEGER PRIMARY KEY (rowid=?)")
    expect(steps).not.toMatch(/SCAN source_event\b/)
  })
})

describe("objectsOfKinds", () => {
  /** A bench whose log holds the items of two accounts, one deleted and one out of sight, beside objects of three other kinds. */
  function benchOfItems(): Bench {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const [deleted, unseen] = [issue("issue-3"), issue("issue-4")]
    append(bench, [issue("issue-2"), issue("issue-1"), deleted, unseen, numberFourteen("pull_request", 1)])
    append(bench, [message("m1"), comment("c1"), document("d1")])
    append(bench, [removal("tombstone", deleted, at(5)), removal("absent", unseen, at(5))])
    append(bench, [issue("issue-1")], { accountId: OTHER_ACCOUNT })
    return bench
  }

  test("gives every object of the kinds asked for, live, out of sight or deleted, by account, source and id, and of no other kind", () => {
    const { db } = benchOfItems()

    expect(objectsOfKinds(db, ITEM_KINDS, { limit: 100 })).toEqual([
      { accountId: OTHER_ACCOUNT, source: "linear", objectId: "issue-1" },
      { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN },
      { accountId: ACCOUNT, source: "linear", objectId: "issue-1" },
      { accountId: ACCOUNT, source: "linear", objectId: "issue-2" },
      { accountId: ACCOUNT, source: "linear", objectId: "issue-3" },
      { accountId: ACCOUNT, source: "linear", objectId: "issue-4" }
    ])
    expect(objectsOfKinds(db, ["message", "document"], { limit: 100 })).toEqual([
      { accountId: ACCOUNT, source: "gdrive", objectId: "d1" },
      { accountId: ACCOUNT, source: "slack", objectId: "m1" }
    ])
  })

  test("gives at most as many as the limit, from the one after the object it is given, and none for no kind", () => {
    const { db } = benchOfItems()
    const all = objectsOfKinds(db, ITEM_KINDS, { limit: 100 })

    expect(all).toHaveLength(6)
    expect(objectsOfKinds(db, ITEM_KINDS, { limit: 2 })).toEqual(all.slice(0, 2))
    expect(objectsOfKinds(db, ITEM_KINDS, { after: all.at(1), limit: 2 })).toEqual(all.slice(2, 4))
    expect(objectsOfKinds(db, ITEM_KINDS, { after: all.at(4), limit: 2 })).toEqual(all.slice(5))
    expect(objectsOfKinds(db, ITEM_KINDS, { after: all.at(5), limit: 2 })).toEqual([])
    expect(objectsOfKinds(db, [], { limit: 100 })).toEqual([])
  })

  test("finds a page through the index of the heads' names, from where the page before it ended, and reads no table whole", () => {
    const { db } = benchOfItems()
    const [first] = objectsOfKinds(db, ITEM_KINDS, { limit: 1 })

    const steps = [
      planOf(db, (noting) => objectsOfKinds(noting, ITEM_KINDS, { limit: 200 })),
      planOf(db, (noting) => objectsOfKinds(noting, ITEM_KINDS, { after: first, limit: 200 }))
    ]

    expect(steps).toEqual([
      "SEARCH object_head USING INDEX sqlite_autoindex_object_head_1 ((account_id,source,object_id)>(?,?,?))",
      "SEARCH object_head USING INDEX sqlite_autoindex_object_head_1 ((account_id,source,object_id)>(?,?,?))"
    ])
  })
})

describe("the deletions of an object", () => {
  const REPLY = { accountId: ACCOUNT, source: "slack", objectId: "m-reply" }
  const REPLY_DELETED = removal("tombstone", message("m-reply"), at(5))
  const REPLY_ANEW = message("m-reply", { text: "The rollout starts on Tuesday." }, { occurredAt: at(6) })

  /** A bench an hour after the start, whose log holds the reply and then receives `later`, as the clock stands at that hour. */
  function benchReceiving(later: SourceEvent[]): Bench {
    const bench = openBench(new FakeClock(START + HOUR))
    append(bench, [message("m-reply")])
    if (later.length > 0) append(bench, later)
    return bench
  }

  test("are received since a moment when the log received one at that moment or after it, and not when it received one a millisecond before: when the source dates it does not count", () => {
    const { db } = benchReceiving([REPLY_DELETED])

    expect([afterMs(HOUR - 1), afterMs(HOUR), afterMs(HOUR + 1)].map((since) => deletionReceivedSince(db, REPLY, since))).toEqual([
      true,
      true,
      false
    ])
    expect(isErased(db, REPLY)).toBe(true)
  })

  test.each([
    ["deleted and then written anew under its id", [REPLY_DELETED, REPLY_ANEW]],
    ["written anew and its deletion stored behind that version", [REPLY_ANEW, REPLY_DELETED]]
  ])("are received since a moment when the object was %s, though it is live again and its newest version is not one", (_how, later) => {
    const { db } = benchReceiving(later)

    expect(readHead(db, REPLY)).toMatchObject({ op: "upsert", occurredAt: at(6) })
    expect(isErased(db, REPLY)).toBe(false)
    expect(deletionReceivedSince(db, REPLY, afterMs(HOUR))).toBe(true)
  })

  test.each([
    ["only changed", [REPLY_ANEW]],
    ["only went out of sight", [removal("absent", message("m-reply"), at(5))]],
    ["not changed", []]
  ])("are none when the object %s since, and it is not erased", (_how, later) => {
    const { db } = benchReceiving(later)

    expect(deletionReceivedSince(db, REPLY, at(0))).toBe(false)
    expect(isErased(db, REPLY)).toBe(false)
  })

  test("are told apart by account, by source and by object: a deletion of an object of the same id elsewhere, or of another, is none of its own", () => {
    const bench = benchReceiving([])
    connect(bench.db, OTHER_ACCOUNT)
    const others = [message("m-other"), issue("m-reply")]
    append(bench, others)
    append(bench, [message("m-reply")], { accountId: OTHER_ACCOUNT })
    append(
      bench,
      others.map((other) => removal("tombstone", other, at(5)))
    )
    append(bench, [REPLY_DELETED], { accountId: OTHER_ACCOUNT })

    expect(deletionReceivedSince(bench.db, REPLY, at(0))).toBe(false)
    expect(isErased(bench.db, REPLY)).toBe(false)
    expect(deletionReceivedSince(bench.db, { ...REPLY, accountId: OTHER_ACCOUNT }, at(0))).toBe(true)
  })

  test("are looked for through the index of the log by object: no version of another object is read", () => {
    const { db } = benchReceiving([REPLY_DELETED])

    expect(planOf(db, (noting) => deletionReceivedSince(noting, REPLY, at(0)))).toBe(
      "SEARCH source_event USING INDEX source_event_object (account_id=? AND source=? AND object_id=?)"
    )
  })
})

describe("isErased", () => {
  test("is true for every object of an account that is marked for removal, live or not, and for one of an account that is gone", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [message("m-reply")], { accountId: OTHER_ACCOUNT })
    const live = { accountId: OTHER_ACCOUNT, source: "slack", objectId: "m-reply" }
    const before = isErased(bench.db, live)

    disconnectAccount(bench, OTHER_ACCOUNT)
    const marked = [isErased(bench.db, live), isErased(bench.db, { ...live, objectId: "m-never-read" })]
    connect(bench.db, "acct-gone")
    deleteAccount(bench.db, "acct-gone")

    expect([before, ...marked]).toEqual([false, true, true])
    expect(isErased(bench.db, { accountId: "acct-gone", source: "slack", objectId: "m-reply" })).toBe(true)
  })
})
