import { describe, expect, test } from "vitest"
import { searchVectors, type VectorQuery } from "../../src/index/vectors"
import { seededRandom } from "../../src/platform/random"
import { deleteChunksFrom, openDatabase, setAccountStatus, writeChunk, type Db, type VectorIndex } from "../../src/store"
import { ACCOUNT, at, connect, OTHER_ACCOUNT } from "../ingest/support"
import { closing } from "../store/support"
import { chunkOf, embedded, openVectorBench, rowidOf, unit, wordIndex, wordVector } from "./support"

const KEYS = chunkOf("keys are rotated every quarter")
const LUNCH = chunkOf("lunch is pizza on friday")
const ROLLOUT = chunkOf("rollout starts on monday")
const EIGHT = { model: "hand-made", dimensions: 8 }
const ALONG = Float32Array.of(1, 1, 1, 1, 1, 1, 1, 1)

/** The ids of the chunks a search finds, nearest first. */
function found(db: Db, index: VectorIndex, vector: Float32Array, query: Partial<VectorQuery> = {}): string[] {
  return searchVectors(db, index, vector, { limit: 10, ...query }).map((hit) => hit.chunkId)
}

/** A bench that holds three notes with the vectors of their words. */
function threeNotes() {
  const bench = openVectorBench()
  const index = wordIndex(bench.db)
  for (const chunk of [KEYS, LUNCH, ROLLOUT]) embedded(bench.db, index, chunk)
  return { ...bench, index }
}

/** A vector that points nearly the way `towards` does: the less the `spread`, the nearer. */
function near(towards: Float32Array, spread: number, random: { next(): number }): Float32Array {
  return unit(towards.map((value) => value + (random.next() * 2 - 1) * spread))
}

describe("searchVectors", () => {
  test("finds the chunks whose vectors point most nearly the way the query's does, nearest first, each with its row, id and score", () => {
    const { db, index } = threeNotes()

    // The first note shares three of these words, the second two, the third one.
    const hits = searchVectors(db, index, wordVector("the keys are rotated on monday"), { limit: 10 })
    const [own] = searchVectors(db, index, wordVector("keys\nkeys are rotated every quarter"), { limit: 1 })

    expect(hits.map((hit) => hit.chunkId)).toEqual(["keys", "rollout", "lunch"])
    expect(hits.map((hit) => hit.score)).toEqual([...hits.map((hit) => hit.score)].sort((a, b) => b - a))
    expect(hits.every((hit) => hit.score > 0 && hit.score < 1)).toBe(true)
    // A chunk lies along its own embedding text exactly.
    expect(own).toEqual({ chunkRowid: rowidOf(db, "keys"), chunkId: "keys", score: expect.closeTo(1, 5) })
  })

  test("returns the nearest only, up to the limit", () => {
    const { db, index } = threeNotes()
    const query = wordVector("the rollout starts on monday and the keys are rotated")

    expect(found(db, index, query, { limit: 2 })).toEqual(found(db, index, query).slice(0, 2))
    expect(found(db, index, query, { limit: 1 })).toEqual(["rollout"])
    expect(found(db, index, query)).toHaveLength(3)
  })

  test("scores by the whole vectors: one that leans away a little is nearer than one that leans the same way and far off", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, EIGHT)
    // The second has every sign the query has and lies at 41 degrees; the third has one sign against it and lies at 21.
    embedded(db, index, chunkOf("same"), ALONG)
    embedded(db, index, chunkOf("skewed"), Float32Array.of(5, 1, 1, 1, 1, 1, 1, 1))
    embedded(db, index, chunkOf("tilted"), Float32Array.of(1, 1, 1, 1, 1, 1, 1, -0.01))
    embedded(
      db,
      index,
      chunkOf("opposite"),
      ALONG.map((value) => -value)
    )

    const hits = searchVectors(db, index, ALONG, { limit: 10 })

    expect(hits.map((hit) => hit.chunkId)).toEqual(["same", "tilted", "skewed", "opposite"])
    expect(hits.map((hit) => hit.score)).toEqual([
      expect.closeTo(1, 5),
      expect.closeTo(0.9341, 3),
      expect.closeTo(0.75, 5),
      expect.closeTo(-1, 5)
    ])
  })

  test("finds the nearest among many more vectors than its first pass keeps, in the order of their whole vectors", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, { model: "hand-made", dimensions: 64 })
    const random = seededRandom(7)
    const target = unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1))
    const spreads = [0.3, 0.05, 0.2, 0.1, 0.15]
    db.transaction(() => {
      for (let n = 0; n < 400; n++) {
        embedded(db, index, chunkOf(`far-${n} lies somewhere else`), unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1)))
      }
      spreads.forEach((spread, n) => embedded(db, index, chunkOf(`near-${n} lies close by`), near(target, spread, random)))
    })

    expect(found(db, index, target, { limit: 5 })).toEqual(["near-1", "near-3", "near-4", "near-2", "near-0"])
    expect(found(db, index, target, { limit: 3 })).toEqual(["near-1", "near-3", "near-4"])
  })

  test("puts chunks whose vectors are the same in the order of their rows, so the same search always gives the same list", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, EIGHT)
    for (const name of ["first", "second", "third"]) embedded(db, index, chunkOf(name), ALONG)

    expect(found(db, index, ALONG)).toEqual(["first", "second", "third"])
  })

  describe("filters", () => {
    const CHAT = chunkOf("chat about the rollout on monday", { source: "slack", ts: at(10) })
    const TICKET = chunkOf("ticket for the rollout checklist", { source: "linear", ts: at(20) })
    const PLAN = chunkOf("plan of how the rollout goes", { source: "gdrive", ts: at(30) })
    const QUERY = wordVector("rollout")

    function sourcesAndTimes() {
      const bench = openVectorBench()
      const index = wordIndex(bench.db)
      for (const chunk of [CHAT, TICKET, PLAN]) embedded(bench.db, index, chunk)
      return { ...bench, index }
    }

    test("keeps only the chunks of the sources it is given", () => {
      const { db, index } = sourcesAndTimes()

      expect(found(db, index, QUERY).sort()).toEqual(["chat", "plan", "ticket"])
      expect(found(db, index, QUERY, { sources: ["linear"] })).toEqual(["ticket"])
      expect(found(db, index, QUERY, { sources: ["gdrive", "slack"] }).sort()).toEqual(["chat", "plan"])
      expect(found(db, index, QUERY, { sources: ["notion"] })).toEqual([])
      expect(found(db, index, QUERY, { sources: [] })).toEqual([])
    })

    test("keeps only the chunks dated at or after since and at or before until", () => {
      const { db, index } = sourcesAndTimes()

      expect(found(db, index, QUERY, { since: at(20) }).sort()).toEqual(["plan", "ticket"])
      expect(found(db, index, QUERY, { since: at(20, 1) })).toEqual(["plan"])
      expect(found(db, index, QUERY, { until: at(20) }).sort()).toEqual(["chat", "ticket"])
      expect(found(db, index, QUERY, { until: at(19, 59) })).toEqual(["chat"])
      expect(found(db, index, QUERY, { since: at(20), until: at(20) })).toEqual(["ticket"])
      expect(found(db, index, QUERY, { since: at(31) })).toEqual([])
      expect(found(db, index, QUERY, { sources: ["slack", "linear"], since: at(15) })).toEqual(["ticket"])
    })

    test("applies them inside the search: the nearest that pass are found, however many nearer chunks do not", () => {
      const { db } = openVectorBench()
      const index = wordIndex(db, { model: "hand-made", dimensions: 64 })
      const random = seededRandom(11)
      const target = unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1))
      // Far more chunks than the first pass keeps lie nearer the query than the few a filter leaves.
      db.transaction(() => {
        for (let n = 0; n < 250; n++) {
          embedded(db, index, chunkOf(`chat-${n} is close`, { source: "slack", ts: at(10) }), near(target, 0.05, random))
        }
        for (let n = 0; n < 3; n++) {
          embedded(db, index, chunkOf(`ticket-${n} is further`, { source: "linear", ts: at(10) }), near(target, 0.6, random))
        }
        for (let n = 0; n < 2; n++) {
          embedded(db, index, chunkOf(`plan-${n} is old`, { source: "slack", ts: at(1) }), near(target, 0.6, random))
        }
      })

      expect(found(db, index, target, { limit: 5 }).every((id) => id.startsWith("chat-"))).toBe(true)
      expect(found(db, index, target, { limit: 5, sources: ["linear"] }).sort()).toEqual(["ticket-0", "ticket-1", "ticket-2"])
      expect(found(db, index, target, { limit: 5, until: at(5) }).sort()).toEqual(["plan-0", "plan-1"])
      expect(found(db, index, target, { limit: 1, sources: ["linear", "gdrive"] })).toHaveLength(1)
      // Of several sources the nearest of them all are found, not the nearest of each.
      const ofTwo = searchVectors(db, index, target, { limit: 120, sources: ["slack", "linear"] })
      expect(ofTwo).toHaveLength(120)
      expect(ofTwo.every((hit) => hit.chunkId.startsWith("chat-"))).toBe(true)
      expect(ofTwo.map((hit) => hit.score)).toEqual([...ofTwo.map((hit) => hit.score)].sort((a, b) => b - a))
    })
  })

  test("leaves out the chunks of a meeting it is given, and scores as many of the others as it would without them", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, { model: "hand-made", dimensions: 64 })
    const random = seededRandom(11)
    const target = unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1))
    const stretch = (meetingId: string, n: number) => ({ source: "meeting", unitKind: "meeting", unitKey: `meeting:${meetingId}:${n}` })
    // More stretches of the meeting than the first pass keeps lie nearer the query than anything else.
    db.transaction(() => {
      for (let n = 0; n < 150; n++) embedded(db, index, chunkOf(`said-${n} is close`, stretch("meeting-1", n)), near(target, 0.05, random))
      for (let n = 0; n < 3; n++)
        embedded(db, index, chunkOf(`earlier-${n} is further`, stretch("meeting-2", n)), near(target, 0.6, random))
      embedded(db, index, chunkOf("plan is further too"), near(target, 0.6, random))
    })

    expect(found(db, index, target, { limit: 5 }).every((id) => id.startsWith("said-"))).toBe(true)
    expect(found(db, index, target, { limit: 5, exceptMeeting: "meeting-1" }).sort()).toEqual([
      "earlier-0",
      "earlier-1",
      "earlier-2",
      "plan"
    ])
    expect(found(db, index, target, { limit: 5, exceptMeeting: "meeting-1", sources: ["meeting"] }).sort()).toEqual([
      "earlier-0",
      "earlier-1",
      "earlier-2"
    ])
    expect(found(db, index, target, { limit: 200, exceptMeeting: "meeting-2" })).toHaveLength(151)
  })

  test("keeps as many candidates for several sources as for all: a search of every source finds what a search of everything does", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, EIGHT)
    // 150 chunks share every sign with the query and lie at 41 degrees: more than the first pass keeps. One lies at 21
    // degrees with a sign against it, so the first pass ranks it behind them all.
    const skewed = Float32Array.of(5, 1, 1, 1, 1, 1, 1, 1)
    db.transaction(() => {
      for (let n = 0; n < 100; n++) embedded(db, index, chunkOf(`chat-${String(n).padStart(3, "0")}`, { source: "slack" }), skewed)
      for (let n = 0; n < 50; n++) embedded(db, index, chunkOf(`ticket-${n}`, { source: "linear" }), skewed)
      embedded(db, index, chunkOf("tilted", { source: "linear" }), Float32Array.of(1, 1, 1, 1, 1, 1, 1, -0.01))
    })

    const everything = found(db, index, ALONG)

    expect(everything).toEqual(Array.from({ length: 10 }, (_, n) => `chat-00${n}`))
    expect(found(db, index, ALONG, { sources: ["linear", "slack"] })).toEqual(everything)
    expect(found(db, index, ALONG, { sources: ["linear"] })[0]).toBe("tilted")
  })

  describe("what it never returns", () => {
    test("a chunk that was deleted, though it went without the vector extension and left its row in the index", () => {
      const bench = openVectorBench()
      const index = wordIndex(bench.db)
      for (const chunk of [KEYS, LUNCH]) embedded(bench.db, index, chunk)
      bench.db.close()
      const degraded = openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger })
      deleteChunksFrom(degraded, KEYS, 0)
      degraded.close()
      const db = closing(openDatabase({ file: bench.db.file, logger: bench.logger }))

      expect(db.all(`SELECT rowid FROM ${index.name}`)).toHaveLength(2)
      expect(found(db, index, wordVector("keys are rotated every quarter"))).toEqual(["lunch"])
    })

    test("a chunk that has no vector yet, though it lies in the row of a deleted chunk whose vector is still in the index", () => {
      const bench = openVectorBench()
      const index = wordIndex(bench.db)
      const left = embedded(bench.db, index, LUNCH)
      bench.db.close()
      const degraded = openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger })
      deleteChunksFrom(degraded, LUNCH, 0)
      degraded.close()
      const db = closing(openDatabase({ file: bench.db.file, logger: bench.logger }))

      writeChunk(db, KEYS)

      expect(rowidOf(db, "keys")).toBe(left)
      expect(found(db, index, wordVector("lunch is pizza on friday"))).toEqual([])
    })

    test("a chunk of an account whose removal was asked for, though its vectors are still in the index", () => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      embedded(db, index, KEYS)
      embedded(db, index, chunkOf("keys of the other team", { id: "theirs", accountId: OTHER_ACCOUNT }))
      const before = found(db, index, wordVector("keys")).sort()

      setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

      expect(before).toEqual(["keys", "theirs"])
      expect(found(db, index, wordVector("keys"))).toEqual(["keys"])
      expect(db.get<{ account: string }>("SELECT account_id AS account FROM chunk WHERE id = 'keys'")?.account).toBe(ACCOUNT)
    })

    test("a chunk of either of two accounts whose removal was asked for, though the vectors of both are still in the index", () => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      embedded(db, index, KEYS)
      embedded(db, index, chunkOf("keys of the other team", { id: "theirs", accountId: OTHER_ACCOUNT }))
      const before = found(db, index, wordVector("keys")).sort()

      setAccountStatus(db, OTHER_ACCOUNT, "disconnected")
      setAccountStatus(db, ACCOUNT, "disconnected")

      expect(before).toEqual(["keys", "theirs"])
      expect(found(db, index, wordVector("keys"))).toEqual([])
      expect(db.all(`SELECT rowid FROM ${index.name}`)).toHaveLength(2)
    })

    test("anything from an index that holds no vector", () => {
      const { db } = openVectorBench()

      expect(found(db, wordIndex(db), wordVector("keys"))).toEqual([])
    })

    test("anything without the vector extension", () => {
      const bench = openVectorBench()
      const index = wordIndex(bench.db)
      embedded(bench.db, index, KEYS)
      bench.db.close()

      const db = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))

      expect(db.vectorSearch).toBe(false)
      expect(found(db, index, wordVector("keys are rotated every quarter"))).toEqual([])
    })
  })

  test("refuses a query vector of another size than the index's", () => {
    const { db, index } = threeNotes()

    expect(() => searchVectors(db, index, wordVector("keys", 64), { limit: 5 })).toThrow(/dimension/i)
  })
})
