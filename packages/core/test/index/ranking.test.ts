import { describe, expect, test } from "vitest"
import {
  createRanker,
  MEANING_CANDIDATES,
  MEANING_PLACES,
  RESERVED,
  SETTLING_CANDIDATES,
  WORD_DEPTH,
  type Ranked
} from "../../src/index/ranking"
import type { RetrievalFilters } from "../../src/index/types"
import { derivationHandlers } from "../../src/ingest/derive"
import { embedBatch } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { readChunk } from "../../src/store/chunks"
import { setAccountStatus, writeChunk, type ChunkRow, type Db, type EmbeddingModel, type VectorIndex } from "../../src/store"
import { seededRandom, type Random } from "../../src/platform/random"
import { MemoryLogger, referenceRanking } from "../../src/testing/index"
import { append, at, connect, document, issue, OTHER_ACCOUNT, type Bench } from "../ingest/support"
import { chunkOf, embedded, openVectorBench, readWith, unit, wordIndex, WordModels } from "./support"

type Events = Parameters<typeof append>[1]

const KEYS = document("doc-keys", { title: "Signing keys", text: "We rotate the signing keys every quarter." }, { occurredAt: at(0) })
const LAUNCH = document("doc-launch", { title: "Launch plan", text: "The rollout starts on Monday." }, { occurredAt: at(0) })
const LUNCH = document("doc-lunch", { title: "Team lunch", text: "Pizza on Friday." }, { occurredAt: at(0) })
const TICKET = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon." })
const SECRET = issue("issue-143", { key: "ENG-143", title: "Rotate the webhook secret", text: "It leaked in a log." })
// A made-up index of few dimensions, whose vectors the tests write by hand so that their sign bits and their cosines disagree.
const HAND_MADE: EmbeddingModel = { model: "hand-made", dimensions: 64 }
const QUERY = unit(new Float32Array(HAND_MADE.dimensions).fill(1))

/** A store holding the chunks of these events, each with its vector, and the ranking over it. */
async function ranking(events: Events) {
  const bench = openVectorBench()
  const models = new WordModels()
  append(bench, events)
  await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
  while ((await embedBatch({ ...bench, models })).more);
  models.calls.length = 0
  return { bench, models, index: wordIndex(bench.db), rank: createRanker({ ...bench, models, logger: new MemoryLogger() }) }
}

/** A store of chunks written by hand into the hand-made index, and the ranking over it, asked with the query's vector. */
function rankingByHand() {
  const bench = openVectorBench()
  const models = new WordModels(HAND_MADE)
  const index = wordIndex(bench.db, HAND_MADE)
  const rank = createRanker({ ...bench, models, logger: new MemoryLogger() })
  const ranked = (limit = 100): Promise<Ranked> => rank({ query: "unmatched", limit, vector: QUERY, budget: "asked" })
  return { bench, index, ranked }
}

/** The chunk titled so, as the store holds it. */
function chunkTitled(db: Db, title: string): ChunkRow {
  const row = db.get<{ id: string }>("SELECT id FROM chunk WHERE title = ?", title)
  const chunk = row === undefined ? undefined : readChunk(db, row.id)
  if (chunk === undefined) throw new Error(`no chunk is titled ${title}`)
  return chunk
}

/** Gives the chunk titled so a reading whose notes are these sentences, each with the vector of its words. */
function read(bench: Bench, index: VectorIndex, title: string, sentences: string[]): void {
  readWith(bench.db, index, chunkTitled(bench.db, title), sentences)
}

/** The titles of the ranked chunks, in their order. */
function titles(bench: Bench, { hits }: Ranked): string[] {
  return hits.map((hit) => readChunk(bench.db, hit.chunkId)?.title ?? "(no chunk)")
}

/**
 * A vector of the hand-made index whose first `flipped` signs differ from the query's, every other one agreeing: `near` points it
 * nearly the query's way, and otherwise nearly along the one axis whose sign it keeps first, far from the query by its whole vector.
 */
function signed(flipped: number, near: boolean): Float32Array {
  return unit(
    Float32Array.from({ length: HAND_MADE.dimensions }, (_, at) => {
      if (at < flipped) return -0.001
      return near || at === flipped ? 1 : 0.001
    })
  )
}

/** Stores the chunk by hand, with this vector of its own in the index. */
function vectored(db: Db, index: VectorIndex, id: string, vector: Float32Array, rest: Partial<ChunkRow> = {}): void {
  embedded(db, index, chunkOf(`${id} is stored`, { id, ...rest }), vector)
}

/** Stores the chunk by hand, with this vector of its own and this text, read with no note: it settles nothing. */
function talk(db: Db, index: VectorIndex, id: string, vector: Float32Array, text = `${id} is stored`): void {
  const chunk = chunkOf(text, { id })
  embedded(db, index, chunk, vector)
  readWith(db, undefined, chunk, [])
}

/** Stores the chunk by hand, settled by a reading of one note whose vector waits; with `noteVector`, the note has that vector. */
function settledChunk(db: Db, index: VectorIndex, id: string, own: Float32Array | null, noteVector?: Float32Array): void {
  const chunk = chunkOf(`${id} is stored`, { id })
  if (own === null) writeChunk(db, chunk)
  else embedded(db, index, chunk, own)
  readWith(db, noteVector === undefined ? undefined : index, chunk, [`${id} settles it.`], noteVector === undefined ? [] : [noteVector])
}

describe("the ranking answers rest on", () => {
  test("puts the chunks of what the question names by key first, then the rest, and in each those a reading found settling nothing last", async () => {
    // Three chunks that hold the question's words take the places right after the named item's, which a hybrid search would give them.
    const quarterly = [1, 2, 3].map((n) =>
      document(`doc-quarterly-${n}`, {
        title: `Who rotates the signing keys every quarter ${n}`,
        text: "Who rotates the signing keys every quarter?"
      })
    )
    const { bench, index, rank } = await ranking([KEYS, LAUNCH, LUNCH, TICKET, ...quarterly])
    read(bench, index, "Launch plan", ["The rollout starts on Monday."])
    read(bench, index, "Team lunch", ["Lunch on Friday is pizza."])
    read(bench, index, "Signing keys", [])

    const ranked = await rank({ query: "ENG-142: who rotates the signing keys every quarter?", limit: 100, budget: "asked" })

    const [named, , , , first, second, rest] = ranked.hits
    const order = titles(bench, ranked)
    expect([order[0], order.slice(1, 4).sort(), order.slice(4, 6).sort(), order[6], order.length]).toEqual([
      "ENG-142 Rotate the signing keys",
      [1, 2, 3].map((n) => `Who rotates the signing keys every quarter ${n}`),
      ["Launch plan", "Team lunch"],
      "Signing keys",
      7
    ])
    expect(ranked.hits.map((hit) => hit.reserved)).toEqual([false, true, true, true, false, false, false])
    expect(named).toMatchObject({ named: true, settled: true, found: ["exact", "keyword", "chunk"] })
    expect([first?.named, first?.settled, second?.named, second?.settled]).toEqual([false, true, false, true])
    expect(rest).toMatchObject({ named: false, settled: false, note: null, found: ["keyword", "chunk"] })
    // The chunk that settles nothing lies nearer the question than the two before it, and comes last all the same.
    expect(rest?.score).toBeGreaterThan(Math.max(first?.score ?? 1, second?.score ?? 1))
    expect(first?.score).toBeGreaterThanOrEqual(second?.score ?? 1)
    expect(ranked.legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
  })

  test("puts the chunks of both items a question names first, nearest by meaning first", async () => {
    const { bench, rank } = await ranking([KEYS, TICKET, SECRET])

    const ranked = await rank({ query: "which of ENG-142 and ENG-143 is about the webhook secret", limit: 100, budget: "asked" })

    expect(titles(bench, ranked)).toEqual(["ENG-143 Rotate the webhook secret", "ENG-142 Rotate the signing keys", "Signing keys"])
    expect(ranked.hits.map((hit) => hit.named)).toEqual([true, true, false])
  })

  test("places a chunk by meaning by the nearer of its own vector and its nearest note's", async () => {
    const { bench, index, rank } = await ranking([
      document("doc-choice", { title: "Checkout thread", text: "ok, going with the second one then" }),
      document("doc-shortlist", { title: "Vendor shortlist", text: "The payments vendor is still open." })
    ])
    read(bench, index, "Checkout thread", ["The vendor chosen for payments is Quillpay."])
    read(bench, index, "Vendor shortlist", ["The shortlist has five names."])

    const ranked = await rank({ query: "which vendor is chosen for payments", limit: 100, budget: "asked" })

    const [shortlist, choice] = ranked.hits
    // The first chunk's note lies nearest the question, and its own words farther than the other chunk's.
    expect(choice?.note).toBeGreaterThan(Math.max(choice?.own ?? 1, shortlist?.own ?? 1, shortlist?.note ?? 1))
    expect(shortlist?.own).toBeGreaterThan(choice?.own ?? 1)
    // So it is first by meaning; the other is second, and first of what the keyword leg found, which notes are no part of.
    expect(titles(bench, ranked)).toEqual(["Vendor shortlist", "Checkout thread"])
    expect(ranked.hits.map(({ score }) => score)).toEqual([1 / 62 + 1 / 61, 1 / 61])
    expect(ranked.hits.map(({ found }) => found)).toEqual([
      ["keyword", "chunk", "note"],
      ["chunk", "note"]
    ])
  })

  test("orders each part by the reciprocal ranks of a chunk's place by meaning and its place in the keyword leg's list", async () => {
    const { bench, index, ranked } = rankingByHand()
    vectored(bench.db, index, "nearest", signed(0, true))
    vectored(bench.db, index, "worded", signed(1, true), { text: "worded holds the unmatched word" })

    const { hits } = await ranked()

    // The chunk the keyword leg found lies a little farther by meaning, and comes first.
    expect(hits.map(({ chunkId, own, score }) => ({ chunkId, own, score }))).toEqual([
      { chunkId: "worded", own: expect.closeTo(0.992, 3), score: 1 / 62 + 1 / 61 },
      { chunkId: "nearest", own: expect.closeTo(1, 5), score: 1 / 61 }
    ])
  })

  test("puts the nearer by meaning first of two chunks of equal score", async () => {
    const { bench, index, ranked } = rankingByHand()
    // Three chunks nearer by meaning and by word than either take the places a hybrid search would give them.
    for (const id of ["first", "second", "third"]) vectored(bench.db, index, id, signed(0, true), { text: "unmatched" })
    vectored(bench.db, index, "farther", signed(2, true), { text: "the unmatched" })
    vectored(bench.db, index, "nearer", signed(1, true), { text: "nearer holds the unmatched word among a good many other words" })

    const { hits } = await ranked()

    // Fifth by meaning and fourth by word, and fourth by meaning and fifth by word.
    expect(hits.slice(3).map(({ chunkId, score, reserved }) => ({ chunkId, score, reserved }))).toEqual([
      { chunkId: "nearer", score: 1 / 64 + 1 / 65, reserved: false },
      { chunkId: "farther", score: 1 / 65 + 1 / 64, reserved: false }
    ])
  })

  test("ranks equals in the order of their rows", async () => {
    const { bench, index, ranked } = rankingByHand()
    vectored(bench.db, index, "zebra", signed(0, false))
    vectored(bench.db, index, "aardvark", signed(0, false))
    vectored(bench.db, index, "nearest", signed(0, true))

    expect((await ranked()).hits.map((hit) => hit.chunkId)).toEqual(["nearest", "zebra", "aardvark"])
  })

  test("keeps every leg to the sources, the times and the meeting asked for", async () => {
    const { bench, ranked } = await rankingOfRotations()
    const rotated = async (filters: RetrievalFilters): Promise<string[]> => (await ranked(filters)).sort()

    expect(await rotated({})).toEqual(["certs", "keys", "said-0", "tokens"])
    expect(await rotated({ sources: ["slack"] })).toEqual(["certs", "keys"])
    expect(await rotated({ since: at(2) })).toEqual(["certs", "said-0", "tokens"])
    expect(await rotated({ until: at(2) })).toEqual(["keys", "tokens"])
    expect(await rotated({ exceptMeeting: "meeting-1" })).toEqual(["certs", "keys", "tokens"])
    expect(bench.db.get("SELECT count(*) AS notes FROM chunk_note")).toEqual({ notes: 3 })
  })

  test("orders by group and then by the keyword leg's order the chunks it found, when search by meaning could not take part", async () => {
    const rotation = document("doc-rotation", { title: "Rotation", text: "They get rotated after the rollout." })
    // Three chunks that hold every word of the question take the places a hybrid search would give them.
    const rotated = [1, 2, 3].map((n) =>
      document(`doc-rotated-${n}`, { title: `Signing keys rotated ${n}`, text: "Signing keys rotated." })
    )
    const { bench, index, models, rank } = await ranking([KEYS, rotation, TICKET, ...rotated])
    read(bench, index, "Rotation", ["The signing keys are rotated after the rollout."])
    read(bench, index, "Signing keys", [])
    models.script.push(new ProviderError("openai", "unavailable", 503))

    const ranked = await rank({ query: "ENG-142 signing keys rotated", limit: 100, budget: "asked" })

    // The chunk that settles nothing is second in the keyword leg's list, and comes last all the same.
    // The chunk that settles nothing comes before the one before it in the keyword leg's list, and last all the same.
    expect(titles(bench, ranked)).toEqual([
      "ENG-142 Rotate the signing keys",
      ...[1, 2, 3].map((n) => `Signing keys rotated ${n}`),
      "Rotation",
      "Signing keys"
    ])
    expect(ranked.hits.map(({ own, note, score, reserved }) => [own, note, score, reserved])).toEqual([
      [null, null, 1 / 61, false],
      [null, null, 1 / 62, true],
      [null, null, 1 / 63, true],
      [null, null, 1 / 64, true],
      [null, null, 1 / 66, false],
      [null, null, 1 / 65, false]
    ])
    expect(ranked.legs).toEqual({ exact: "ok", keyword: "ok", vector: "failed" })
  })

  test("says how long it took without the wait for the question's vector", async () => {
    const { bench, models, rank } = await ranking([KEYS])
    let give = (): void => {}
    models.script.push(new Promise<void>((resolve) => (give = resolve)))

    const asked = rank({ query: "signing keys", limit: 100, budget: "asked" })
    await bench.clock.turn()
    await bench.clock.turn()
    bench.clock.advance(800)
    give()

    expect((await asked).rankMs).toBe(0)
  })

  describe("the chunks a hybrid search would put first", () => {
    test("are the first three of the ranking, though a reading found them settling nothing", async () => {
      const { bench, index, ranked } = rankingByHand()
      for (let n = 0; n < 4; n++) talk(bench.db, index, `talk-${n}`, signed(n, true))
      settledChunk(bench.db, index, "settled", signed(8, true))

      const { hits } = await ranked()

      expect(RESERVED).toBe(3)
      expect(hits.map(({ chunkId, named, settled, reserved }) => ({ chunkId, named, settled, reserved }))).toEqual([
        { chunkId: "talk-0", named: false, settled: false, reserved: true },
        { chunkId: "talk-1", named: false, settled: false, reserved: true },
        { chunkId: "talk-2", named: false, settled: false, reserved: true },
        { chunkId: "settled", named: false, settled: true, reserved: false },
        { chunkId: "talk-3", named: false, settled: false, reserved: false }
      ])
    })

    test("fuse the keyword leg's list with the places of the 100 chunks nearest by their own vectors, and of none farther", async () => {
      const placesOfWorded = async (nearer: number): Promise<string[]> => {
        const { bench, index, ranked } = rankingByHand()
        bench.db.transaction(() => {
          talk(bench.db, index, "alpha", signed(0, true), "unmatched")
          talk(bench.db, index, "bravo", signed(1, true), "the unmatched word")
          talk(bench.db, index, "charlie", signed(2, true))
          for (let n = 0; n < nearer; n++) talk(bench.db, index, `decoy-${n}`, signed(3, true))
          talk(bench.db, index, "worded", signed(4, true), "it holds the unmatched word among others")
          settledChunk(bench.db, index, "settled", signed(10, true))
        })
        return (await ranked()).hits.slice(0, 4).map((hit) => hit.chunkId)
      }

      // Third by word and 100th by its own vector, it outweighs the third by its own vector alone; 101st, it only ties it, and comes after.
      expect(await placesOfWorded(96)).toEqual(["alpha", "bravo", "worded", "settled"])
      expect(await placesOfWorded(97)).toEqual(["alpha", "bravo", "charlie", "settled"])
    })
  })

  describe("a chunk whose reading is not all there", () => {
    test("is not put behind until a reading found it settling nothing, and is scored by its own vector while its notes wait", async () => {
      const { bench, index, rank } = await ranking([KEYS, LAUNCH, LUNCH])
      readWith(bench.db, undefined, chunkTitled(bench.db, "Launch plan"), ["The rollout starts on Monday."])
      read(bench, index, "Team lunch", [])

      const ranked = await rank({ query: "who rotates the signing keys every quarter", limit: 100, budget: "asked" })

      // The chunk not read yet lies nearest the question, and the one that settles nothing comes last whatever its score.
      expect(titles(bench, ranked)).toEqual(["Signing keys", "Launch plan", "Team lunch"])
      expect(ranked.hits.map(({ settled, note }) => ({ settled, note }))).toEqual([
        { settled: null, note: null },
        { settled: true, note: null },
        { settled: false, note: null }
      ])
    })

    test("is not known to settle anything once its text changed since it was read, nor scored by its old notes or its old vector", async () => {
      const { bench, index, ranked } = rankingByHand()
      settledChunk(bench.db, index, "changed", signed(0, false), signed(0, true))
      vectored(bench.db, index, "other", signed(0, true))

      // Its new words are the question's, so the keyword leg still finds it.
      writeChunk(bench.db, chunkOf("changed now holds the unmatched word", { id: "changed" }))

      // Each is first of what one leg of a hybrid search found, so both come first, in the order of their rows.
      expect((await ranked()).hits.map(({ chunkId, settled, own, note }) => ({ chunkId, settled, own, note }))).toEqual([
        { chunkId: "changed", settled: null, own: null, note: null },
        { chunkId: "other", settled: null, own: expect.closeTo(1, 5), note: null }
      ])
    })
  })

  describe("what it never ranks", () => {
    test("anything, in an empty store", async () => {
      const { rank } = await ranking([])

      expect(await rank({ query: "who rotates the signing keys", limit: 100, budget: "asked" })).toEqual({
        hits: [],
        legs: { exact: "ok", keyword: "ok", vector: "off" },
        rankMs: 0
      })
    })

    test("a chunk of an account on its way out, by any leg", async () => {
      const { bench, index, ranked } = rankingByHand()
      connect(bench.db, OTHER_ACCOUNT)
      settledChunk(bench.db, index, "keys", signed(0, true), signed(0, true))
      embedded(bench.db, index, chunkOf("unmatched herons", { id: "herons", accountId: OTHER_ACCOUNT }), signed(0, true))
      readWith(bench.db, index, chunkOf("unmatched herons", { id: "herons", accountId: OTHER_ACCOUNT }), ["Herons."], [signed(0, true)])

      setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")

      expect((await ranked()).hits.map((hit) => hit.chunkId)).toEqual(["keys"])
    })
  })

  describe("its limits", () => {
    test("returns the first chunks of the ranking, as many as asked for", async () => {
      const { bench, index, ranked } = rankingByHand()
      for (const id of ["first", "second", "third"]) vectored(bench.db, index, id, signed(0, true))

      expect((await ranked(2)).hits.map((hit) => hit.chunkId)).toEqual(["first", "second"])
    })

    test("takes the first hundred chunks the words find", async () => {
      const bench = openVectorBench()
      const rank = createRanker({ ...bench, models: new WordModels(null), logger: new MemoryLogger() })
      const ask = async (): Promise<number> => (await rank({ query: "quoll", limit: 1_000, budget: "asked" })).hits.length
      bench.db.transaction(() => {
        for (let n = 0; n < 100; n++) writeChunk(bench.db, chunkOf(`quoll-${n} counted a quoll`))
      })

      expect(WORD_DEPTH).toBe(100)
      expect(await ask()).toBe(100)
      writeChunk(bench.db, chunkOf("quoll-100 counted a quoll"))
      expect(await ask()).toBe(100)
    })

    test("adds the place of the 100 chunks nearest by meaning to their score, and of none farther", async () => {
      const { bench, index, ranked } = rankingByHand()
      bench.db.transaction(() => {
        for (let n = 0; n < 101; n++) vectored(bench.db, index, `alike-${n}`, signed(0, true))
      })

      const { hits } = await ranked(1_000)

      expect(MEANING_PLACES).toBe(100)
      expect(hits.slice(98).map(({ chunkId, score }) => ({ chunkId, score }))).toEqual([
        { chunkId: "alike-98", score: 1 / 159 },
        { chunkId: "alike-99", score: 1 / 160 },
        { chunkId: "alike-100", score: 0 }
      ])
    })

    test("scores the 1,600 chunks nearest by sign bits by their whole vectors, and never the 1,601st, though it lies nearest", async () => {
      const { bench, index, ranked } = rankingByHand()
      bench.db.transaction(() => {
        for (let n = 0; n < 1_599; n++) vectored(bench.db, index, `decoy-${n}`, signed(0, false))
        vectored(bench.db, index, "target", signed(1, true))
      })

      expect(MEANING_CANDIDATES).toBe(1_600)
      expect((await ranked()).hits[0]?.chunkId).toBe("target")
      vectored(bench.db, index, "decoy-1599", signed(0, false))
      expect((await ranked()).hits.map((hit) => hit.chunkId)).not.toContain("target")
    })

    test("scores besides them the 400 nearest no reading found settling nothing, however far down the others they lie", async () => {
      const { bench, index, ranked } = rankingByHand()
      bench.db.transaction(() => {
        for (let n = 0; n < 1_600; n++) {
          const talk = chunkOf(`talk-${n} is stored`, { id: `talk-${n}` })
          embedded(bench.db, index, talk, signed(0, false))
          readWith(bench.db, undefined, talk, [])
        }
        for (let n = 0; n < 399; n++) settledChunk(bench.db, index, `settled-${n}`, signed(1, false))
        settledChunk(bench.db, index, "target", signed(2, true))
      })

      expect(SETTLING_CANDIDATES).toBe(400)
      expect((await ranked()).hits[0]).toMatchObject({ chunkId: "target", settled: true, found: ["chunk"] })
      settledChunk(bench.db, index, "settled-399", signed(1, false))
      expect((await ranked()).hits.map((hit) => hit.chunkId)).not.toContain("target")
    })

    test("looks down to the 4,096th chunk by sign bits for the 400 no reading found settling nothing, never to the 4,097th", async () => {
      const { bench, index, ranked } = rankingByHand()
      bench.db.transaction(() => {
        for (let n = 0; n < 4_095; n++) talk(bench.db, index, `talk-${n}`, signed(0, false))
        settledChunk(bench.db, index, "target", signed(1, true))
      })

      expect((await ranked()).hits[0]).toMatchObject({ chunkId: "target", settled: true, found: ["chunk"] })
      talk(bench.db, index, "talk-4095", signed(0, false))
      expect((await ranked()).hits.map((hit) => hit.chunkId)).not.toContain("target")
    })

    test("scores the 400 chunks whose notes lie nearest by sign bits, and never the 401st, though its note lies nearest", async () => {
      const { bench, index, ranked } = rankingByHand()
      bench.db.transaction(() => {
        vectored(bench.db, index, "far", signed(HAND_MADE.dimensions, false))
        for (let n = 0; n < 399; n++) settledChunk(bench.db, index, `noted-${n}`, null, signed(0, false))
        settledChunk(bench.db, index, "target", null, signed(1, true))
      })

      // The one chunk with a vector of its own is what a hybrid search would put first, and comes first.
      expect((await ranked()).hits.slice(0, 2)).toMatchObject([{ chunkId: "far" }, { chunkId: "target", own: null, found: ["note"] }])
      settledChunk(bench.db, index, "noted-399", null, signed(0, false))
      expect((await ranked()).hits.map((hit) => hit.chunkId)).not.toContain("target")
    })
  })
})

describe("the reference ranking, which scores every chunk", () => {
  test("ranks first a chunk the first pass leaves out, which lies nearest by its whole vector", async () => {
    const { bench, index, ranked } = rankingByHand()
    bench.db.transaction(() => {
      for (let n = 0; n < MEANING_CANDIDATES; n++) vectored(bench.db, index, `decoy-${n}`, signed(0, false))
      vectored(bench.db, index, "target", signed(1, true))
    })

    expect(referenceRanking(bench.db, index, "unmatched", QUERY)[0]).toEqual({
      chunkRowid: expect.any(Number),
      chunkId: "target",
      named: false,
      settled: null,
      own: expect.closeTo(0.992, 3),
      note: null
    })
    expect((await ranked()).hits.map((hit) => hit.chunkId)).not.toContain("target")
  })

  test("is what the ranking's first hundred equal, on 1,500 chunks near a few topics, a third read with two notes, a third with none", async () => {
    const bench = openVectorBench()
    const model = { model: "topics", dimensions: 128 }
    const index = wordIndex(bench.db, model)
    const random = seededRandom(7)
    const topics = Array.from({ length: 6 }, () => randomUnit(random, model.dimensions))
    const nearTopic = (): Float32Array => near(topics[Math.floor(random.next() * topics.length)] ?? QUERY, 0.08, random)
    bench.db.transaction(() => {
      for (let n = 0; n < 1_500; n++) {
        const chunk = chunkOf(`chunk-${n} is about a topic${n % 7 === 0 ? " quoll" : ""}`, { id: `chunk-${n}` })
        embedded(bench.db, index, chunk, nearTopic())
        if (n % 3 === 0) readWith(bench.db, index, chunk, [`chunk ${n} settles one`, `chunk ${n} settles two`], [nearTopic(), nearTopic()])
        if (n % 3 === 1) readWith(bench.db, index, chunk, [])
      }
    })
    const rank = createRanker({ ...bench, models: new WordModels(model), logger: new MemoryLogger() })

    for (let question = 0; question < 6; question++) {
      const vector = nearTopic()
      const { hits } = await rank({ query: "quoll", limit: 100, vector, budget: "asked" })
      const reference = referenceRanking(bench.db, index, "quoll", vector).slice(0, 100)
      expect(hits.map((hit) => hit.chunkId)).toEqual(reference.map((chunk) => chunk.chunkId))
    }
  })
})

/** A random vector of unit length. */
function randomUnit(random: Random, dimensions: number): Float32Array {
  return unit(Float32Array.from({ length: dimensions }, () => random.next() * 2 - 1))
}

/** A vector that points nearly the way `towards` does: the less the `spread`, the nearer. */
function near(towards: Float32Array, spread: number, random: Random): Float32Array {
  return unit(towards.map((value) => value + (random.next() * 2 - 1) * spread))
}

/**
 * A store of chunks on what is rotated every quarter, from two sources, at three times and in a meeting, settled by notes or not, and
 * the ids of what the ranking finds of them under the filters.
 */
async function rankingOfRotations() {
  const bench = openVectorBench()
  const models = new WordModels()
  const index = wordIndex(bench.db)
  const noted = (chunk: ChunkRow, sentences: string[]): void => {
    embedded(bench.db, index, chunk)
    readWith(bench.db, index, chunk, sentences)
  }
  noted(chunkOf("keys are rotated", { source: "slack", ts: at(1) }), ["Keys are rotated every quarter."])
  noted(chunkOf("tokens are rotated", { source: "linear", ts: at(2) }), ["Tokens are rotated every quarter."])
  embedded(bench.db, index, chunkOf("certs are rotated every quarter", { source: "slack", ts: at(9) }))
  const stretch = { id: "said-0", source: "meeting", unitKind: "meeting", unitKey: "meeting:meeting-1:0", ts: at(5) }
  noted(chunkOf("said rotated every quarter", stretch), ["The keys are rotated every quarter."])
  const rank = createRanker({ ...bench, models, logger: new MemoryLogger() })
  const ranked = async (filters: RetrievalFilters): Promise<string[]> => {
    const { hits } = await rank({ query: "what is rotated every quarter", limit: 100, filters, budget: "asked" })
    return hits.map((hit) => hit.chunkId)
  }
  return { bench, ranked }
}
