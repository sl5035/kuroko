import { describe, expect, test } from "vitest"
import { searchNotes, type VectorQuery } from "../../src/index/vectors"
import { seededRandom } from "../../src/platform/random"
import { openDatabase, setAccountStatus, writeChunk, type ChunkRow, type Db, type VectorIndex } from "../../src/store"
import { writeReading } from "../../src/store/notes"
import { at, connect, OTHER_ACCOUNT } from "../ingest/support"
import { closing } from "../store/support"
import { chunkOf, embedded, openVectorBench, readWith, rowidOf, unit, wordIndex, wordVector } from "./support"

const KEYS = chunkOf("keys are rotated every quarter")
const LUNCH = chunkOf("lunch is pizza on friday")
const ROLLOUT = chunkOf("rollout starts on monday")

/** The ids of the chunks a search of notes finds, nearest first. */
function found(db: Db, index: VectorIndex, vector: Float32Array, query: Partial<VectorQuery> = {}): string[] {
  return searchNotes(db, index, vector, { limit: 10, ...query }).map((hit) => hit.chunkId)
}

/** Stores a chunk with its own vector, and a reading of it with these sentences as notes, each with the vector of its words. */
function noted(db: Db, index: VectorIndex, chunk: ChunkRow, sentences: string[], vectors: Float32Array[] = []): number[] {
  embedded(db, index, chunk)
  return readWith(db, index, chunk, sentences, vectors)
}

/** A vector that points nearly the way `towards` does: the less the `spread`, the nearer. */
function near(towards: Float32Array, spread: number, random: { next(): number }): Float32Array {
  return unit(towards.map((value) => value + (random.next() * 2 - 1) * spread))
}

describe("searchNotes", () => {
  test("finds the chunks whose notes point most nearly the way the query does, each once, scored by its nearest note", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    noted(db, index, KEYS, ["The signing keys are rotated every quarter.", "Ines owns the rotation of keys."])
    noted(db, index, LUNCH, ["Lunch on friday is pizza."])
    noted(db, index, ROLLOUT, ["The rollout starts on monday."])

    const hits = searchNotes(db, index, wordVector("Ines owns the rotation of keys."), { limit: 10 })

    expect(hits.map((hit) => hit.chunkId)).toEqual(["keys", "rollout", "lunch"])
    expect(hits[0]).toEqual({ chunkRowid: rowidOf(db, "keys"), chunkId: "keys", score: expect.closeTo(1, 5) })
    expect(hits.map((hit) => hit.score)).toEqual([...hits.map((hit) => hit.score)].sort((a, b) => b - a))
    expect(found(db, index, wordVector("Ines owns the rotation of keys."), { limit: 1 })).toEqual(["keys"])
  })

  test("finds a chunk by its notes alone: its own words need not be near the query", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    noted(db, index, chunkOf("ok, going with the second one then", { id: "choice" }), ["The vendor chosen for payments is Quillpay."])
    noted(db, index, LUNCH, ["Lunch on friday is pizza."])

    expect(found(db, index, wordVector("which vendor is chosen for payments"))[0]).toBe("choice")
  })

  test("keeps to the sources and times asked for, which are its chunk's", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    noted(db, index, chunkOf("keys are rotated", { source: "slack", ts: at(1) }), ["Keys are rotated every quarter."])
    noted(db, index, chunkOf("tokens are rotated", { source: "linear", ts: at(2) }), ["Tokens are rotated every quarter."])
    noted(db, index, chunkOf("certs are rotated", { source: "slack", ts: at(9) }), ["Certs are rotated every quarter."])
    const query = wordVector("what is rotated every quarter")

    expect(found(db, index, query).sort()).toEqual(["certs", "keys", "tokens"])
    expect(found(db, index, query, { sources: ["slack"] }).sort()).toEqual(["certs", "keys"])
    expect(found(db, index, query, { since: at(2) }).sort()).toEqual(["certs", "tokens"])
    expect(found(db, index, query, { until: at(2) }).sort()).toEqual(["keys", "tokens"])
  })

  test("leaves out the notes of a meeting it is given, and scores as many of the others as it would without them", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, { model: "hand-made", dimensions: 64 })
    const random = seededRandom(11)
    const target = unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1))
    const stretch = (meetingId: string, n: number) => ({ source: "meeting", unitKind: "meeting", unitKey: `meeting:${meetingId}:${n}` })
    // More notes of the meeting than the first pass keeps lie nearer the query than anything else.
    db.transaction(() => {
      for (let n = 0; n < 75; n++) {
        const sentences = [`said ${n} first`, `said ${n} second`]
        noted(db, index, chunkOf(`said-${n} is close`, stretch("meeting-1", n)), sentences, [
          near(target, 0.05, random),
          near(target, 0.05, random)
        ])
      }
      for (let n = 0; n < 3; n++) {
        noted(db, index, chunkOf(`earlier-${n} is further`, stretch("meeting-2", n)), [`earlier ${n}`], [near(target, 0.6, random)])
      }
      noted(db, index, chunkOf("plan is further too"), ["plan"], [near(target, 0.6, random)])
    })

    expect(found(db, index, target, { limit: 5 }).every((id) => id.startsWith("said-"))).toBe(true)
    expect(found(db, index, target, { limit: 5, exceptMeeting: "meeting-1" }).sort()).toEqual([
      "earlier-0",
      "earlier-1",
      "earlier-2",
      "plan"
    ])
    expect(found(db, index, target, { limit: 200, exceptMeeting: "meeting-2" })).toHaveLength(76)
  })

  test("returns as many chunks as asked for, each by its nearest note, when every chunk has many notes close together", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, { model: "hand-made", dimensions: 64 })
    const random = seededRandom(23)
    const target = unit(Float32Array.from({ length: 64 }, () => random.next() * 2 - 1))
    const best = new Map<string, number>()
    // Six notes a chunk, all close to the query: the hundred nearest notes are of fewer than thirty chunks.
    db.transaction(() => {
      for (let n = 0; n < 40; n++) {
        const vectors = Array.from({ length: 6 }, () => near(target, 0.05, random))
        noted(
          db,
          index,
          chunkOf(`grouped-${n} is close`),
          vectors.map((_, place) => `note ${n} ${place}`),
          vectors
        )
        best.set(
          `grouped-${n}`,
          Math.max(...vectors.map((vector) => vector.reduce((sum, value, at) => sum + value * (target[at] ?? 0), 0)))
        )
      }
    })
    const exhaustive = [...best.entries()].sort(([, a], [, b]) => b - a).map(([id]) => id)

    const hits = searchNotes(db, index, target, { limit: 30 })

    expect(hits.map((hit) => hit.chunkId)).toEqual(exhaustive.slice(0, 30))
    for (const hit of hits) expect(hit.score).toBeCloseTo(best.get(hit.chunkId) ?? -1, 5)
  })

  describe("what it never returns", () => {
    test("a chunk whose notes wait for their vectors, or that has none", () => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      embedded(db, index, KEYS)
      const reading = { chunkRowid: rowidOf(db, "keys"), textHash: KEYS.textHash, version: "find-1", model: "made-up-quoll-mini" }
      const note = { place: 0, side: "says" as const, text: "Keys rotate quarterly.", textHash: "made-up-hash" }
      writeReading(db, { ...reading, outcome: "read", notes: [note], readAt: at(0) }, index)
      embedded(db, index, LUNCH)

      expect(found(db, index, wordVector("Keys rotate quarterly."))).toEqual([])
    })

    test("a chunk of an account on its way out", () => {
      const { db } = openVectorBench()
      connect(db, OTHER_ACCOUNT)
      const index = wordIndex(db)
      noted(db, index, chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT }), ["Herons are counted in spring."])
      noted(db, index, LUNCH, ["Lunch on friday is pizza."])

      setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

      expect(found(db, index, wordVector("Herons are counted in spring."))).toEqual(["lunch"])
    })

    test("a chunk whose text changed since it was read", () => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      noted(db, index, KEYS, ["Keys are rotated every quarter."])

      writeChunk(db, chunkOf("keys are rotated every month", { id: "keys" }))

      expect(found(db, index, wordVector("Keys are rotated every quarter."))).toEqual([])
    })

    test("anything, without the vector extension", () => {
      const bench = openVectorBench()
      const index = wordIndex(bench.db)
      noted(bench.db, index, KEYS, ["Keys are rotated every quarter."])
      bench.db.close()
      const db = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))

      expect(found(db, index, wordVector("Keys are rotated every quarter."))).toEqual([])
    })
  })
})
