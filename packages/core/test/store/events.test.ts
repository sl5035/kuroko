import { describe, expect, test } from "vitest"
import { ITEM_KINDS } from "../../src/connectors/contract"
import { readChunk } from "../../src/store/chunks"
import { eventTimes, objectsOfKinds } from "../../src/store/events"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  OTHER_ACCOUNT,
  removal,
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
