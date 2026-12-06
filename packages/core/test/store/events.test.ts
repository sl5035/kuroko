import { describe, expect, test } from "vitest"
import { readChunk } from "../../src/store/chunks"
import { eventTimes } from "../../src/store/events"
import { append, at, deriveQueued, message, openBench, storedEvents, type Bench } from "../ingest/support"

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
