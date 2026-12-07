import { describe, expect, test } from "vitest"
import { searchVectors } from "../../src/index/vectors"
import { derivationHandlers, deriveUnit } from "../../src/ingest/derive"
import { EMBED_BATCH_SIZE, embedBatch, embeddingText, queueAllUnembedded, vectorIndexInUse } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { countVectors, findVectorIndex, writeChunk, type VectorIndex } from "../../src/store"
import {
  chunkOf,
  embeddings,
  fullVectorRows,
  openVectorBench,
  queued,
  rowidOf,
  storedVectors,
  WORD_MODEL,
  wordIndex,
  WordModels,
  wordVector
} from "../index/support"
import {
  ACCOUNT,
  append,
  at,
  document,
  message,
  MINUTE,
  removal,
  SECOND,
  START,
  storedChunks,
  TurnCountingClock,
  type Bench
} from "./support"

const PLAN = document("doc-plan", { title: "Launch plan", text: "We launch in two steps." })
const KEYS = document("doc-keys", { title: "Signing keys", text: "The keys are rotated every quarter." })
const PLAN_UNIT = { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:doc-plan" }
// A thread of two messages, whose one chunk is titled after its channel and its first message.
const KICKOFF = message("m-kickoff", { text: "The rollout starts on Monday.", createdAt: at(1) }, { occurredAt: at(1) })
const REPLY = message("m-reply", { text: "Monday works.", createdAt: at(2), parentId: "m-kickoff" }, { occurredAt: at(20) })
const THREAD = "#launch: The rollout starts on Monday."
const THREE_SECTIONS = "# Goals\n\nWe launch in two steps.\n\n# Steps\n\nRotate the keys, then tell everyone.\n\n# Risks\n\nNone yet.\n"
const NOTHING_TO_DO = { embedded: 0, more: false, retryAt: null }

/** Derives every unit that is queued, with the models that say which embedding model is in use. */
async function derive(bench: Bench, models: WordModels): Promise<void> {
  await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
}

/** A bench with the vector extension whose store holds the chunks of these events, each queued for the stand-in's model. */
async function benchWith(events: Parameters<typeof append>[1], clock?: TurnCountingClock) {
  const bench = openVectorBench({ clock })
  const models = new WordModels()
  append(bench, events)
  await derive(bench, models)
  return { bench, models, deps: { ...bench, models }, index: wordIndex(bench.db) }
}

/** The titles of the chunks whose vectors lie nearest the text's, nearest first. */
function nearest(bench: Bench, index: VectorIndex, text: string): string[] {
  const titles = new Map(storedChunks(bench.db).map((chunk) => [chunk.rowid, chunk.title]))
  return searchVectors(bench.db, index, wordVector(text), { limit: 10 }).map((hit) => titles.get(hit.chunkRowid) ?? "(no chunk)")
}

function rowOf(bench: Bench, title: string): number {
  const chunk = storedChunks(bench.db).find((stored) => stored.title === title)
  if (chunk === undefined) throw new Error(`no chunk is titled ${title}`)
  return chunk.rowid
}

/** A promise and the function that settles it, for a provider the test holds back. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

describe("deriving with an embedding model in use", () => {
  test("queues each chunk it writes for that model's index, which it makes, due at once", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    append(bench, [PLAN, KEYS])
    bench.clock.advance(MINUTE)

    await derive(bench, models)

    const index = findVectorIndex(bench.db, WORD_MODEL)
    expect(index).toEqual({ name: "vec_word_hash_1_256", ...WORD_MODEL })
    expect(queued(bench.db).map(({ chunkRowid, indexName, attempts, nextAt }) => ({ chunkRowid, indexName, attempts, nextAt }))).toEqual([
      { chunkRowid: rowOf(bench, "Launch plan"), indexName: "vec_word_hash_1_256", attempts: 0, nextAt: at(1) },
      { chunkRowid: rowOf(bench, "Signing keys"), indexName: "vec_word_hash_1_256", attempts: 0, nextAt: at(1) }
    ])
    expect(models.calls).toEqual([])
  })

  test("a chunk whose text changed loses its vector at once and is queued for one of its new text", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    const before = nearest(bench, index, "launch in two steps")

    append(bench, [document("doc-plan", { title: "Launch plan", text: "We launch in one go." }, { occurredAt: at(5) })])
    await derive(bench, models)

    const keys = rowOf(bench, "Signing keys")
    expect(before[0]).toBe("Launch plan")
    expect(storedVectors(bench.db, index).map((row) => row.rowid)).toEqual([keys])
    expect(fullVectorRows(bench.db, index)).toEqual([keys])
    expect(embeddings(bench.db).map((row) => row.chunkRowid)).toEqual([keys])
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Launch plan")])
    expect(nearest(bench, index, "launch in two steps")).toEqual(["Signing keys"])
  })

  test("a chunk whose title and text stayed the same keeps its vector and is not queued, though its time and its link changed", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    const noted = embeddings(bench.db)

    const moved = { title: "Launch plan", text: "We launch in two steps.", url: "https://docs.example.test/moved/doc-plan" }
    append(bench, [document("doc-plan", moved, { occurredAt: at(30) })])
    await derive(bench, models)

    expect(queued(bench.db)).toEqual([])
    expect(embeddings(bench.db)).toEqual(noted)
    expect(storedVectors(bench.db, index).map((row) => row.ts)).toEqual(["20261010093000000", "20261010090000000"])
    expect(nearest(bench, index, "launch in two steps")[0]).toBe("Launch plan")
  })

  test("a chunk whose title changed loses its vector, though its text stayed, and gets one of its new title and its text", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    models.calls.length = 0

    append(bench, [document("doc-plan", { title: "Hiring freeze", text: "We launch in two steps." }, { occurredAt: at(30) })])
    await derive(bench, models)
    const renamed = rowOf(bench, "Hiring freeze")
    const afterTheRename = {
      embedded: embeddings(bench.db).map((row) => row.chunkRowid),
      queued: queued(bench.db).map((row) => row.chunkRowid)
    }
    await embedBatch(deps)

    expect(afterTheRename).toEqual({ embedded: [rowOf(bench, "Signing keys")], queued: [renamed] })
    expect(models.calls.map((call) => call.texts)).toEqual([["Hiring freeze\nWe launch in two steps."]])
    // The vector the index now holds is that of what the chunk says now, title and text: the two lie at no angle to each other.
    const [itself] = searchVectors(bench.db, index, wordVector("Hiring freeze\nWe launch in two steps."), { limit: 1 })
    expect(itself).toMatchObject({ chunkRowid: renamed, score: expect.closeTo(1, 5) })
    expect(nearest(bench, index, "hiring freeze")[0]).toBe("Hiring freeze")
  })

  test("queues the one chunk of a unit that changed, and leaves the vectors of the others", async () => {
    const { bench, models, deps, index } = await benchWith([document("doc-plan", { title: "Launch plan", text: THREE_SECTIONS })])
    await embedBatch(deps)
    const before = embeddings(bench.db)

    append(bench, [
      document(
        "doc-plan",
        { title: "Launch plan", text: THREE_SECTIONS.replace("None yet.", "The keys may expire.") },
        { occurredAt: at(5) }
      )
    ])
    await derive(bench, models)

    const risks = rowOf(bench, "Launch plan › Risks")
    expect(before).toHaveLength(3)
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([risks])
    expect(embeddings(bench.db)).toEqual(before.filter((row) => row.chunkRowid !== risks))
    expect(storedVectors(bench.db, index)).toHaveLength(2)
  })

  test("a chunk that is deleted loses its vector and its place in the queue", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    append(bench, [document("doc-keys", { title: "Signing keys", text: "The keys are rotated every month." }, { occurredAt: at(5) })])
    await derive(bench, models)
    const before = { vectors: storedVectors(bench.db, index).length, waiting: queued(bench.db).length }

    append(bench, [removal("tombstone", KEYS, at(6)), removal("tombstone", PLAN, at(6))])
    await derive(bench, models)

    expect(before).toEqual({ vectors: 1, waiting: 1 })
    expect(storedChunks(bench.db)).toEqual([])
    expect([storedVectors(bench.db, index), fullVectorRows(bench.db, index), embeddings(bench.db), queued(bench.db)]).toEqual([
      [],
      [],
      [],
      []
    ])
  })

  // The worker takes such a chunk off the queue while the message is away: only the cut can tell that it stays after all.
  test("queues a chunk that stays as it is and lost its place in the queue while an object it was cut from was out of sight", async () => {
    const { bench, models, deps } = await benchWith([KICKOFF, REPLY])
    append(bench, [removal("absent", KICKOFF, at(5))])
    const whileAway = await embedBatch(deps)
    const afterTheWorker = queued(bench.db)

    // The first message is shown again, word for word, in a version older than the reply: the thread's chunk is what it was.
    append(bench, [{ ...KICKOFF, occurredAt: at(6), sourceVersion: at(6) }])
    await derive(bench, models)
    const afterTheCut = queued(bench.db).map((row) => row.chunkRowid)
    await embedBatch(deps)

    expect(whileAway).toEqual(NOTHING_TO_DO)
    expect(afterTheWorker).toEqual([])
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual([THREAD])
    expect(afterTheCut).toEqual([rowOf(bench, THREAD)])
    expect(models.calls.map((call) => call.texts.length)).toEqual([1])
    expect(embeddings(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, THREAD)])
  })

  test("asked to rewrite every chunk, queues none that has the vector of its text", async () => {
    const { bench, models, deps } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    const noted = embeddings(bench.db)

    expect(deriveUnit({ ...bench, models }, PLAN_UNIT, { rewrite: true })).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    expect(queued(bench.db)).toEqual([])
    expect(embeddings(bench.db)).toEqual(noted)
  })

  test("queues nothing when no embedding model is in use, or when it is handed no models at all", async () => {
    const bench = openVectorBench()
    append(bench, [PLAN])
    await derive(bench, new WordModels(null))
    append(bench, [KEYS])
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })

    expect(storedChunks(bench.db)).toHaveLength(2)
    expect(queued(bench.db)).toEqual([])
    expect(bench.db.all("SELECT * FROM vector_index")).toEqual([])
  })

  test("queues nothing without the vector extension, and cuts its chunks all the same", async () => {
    const bench = openVectorBench({ vecExtensionPath: null })
    append(bench, [PLAN, KEYS])

    await derive(bench, new WordModels())

    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Signing keys", "Launch plan"])
    expect(queued(bench.db)).toEqual([])
    expect(bench.db.all("SELECT * FROM vector_index")).toEqual([])
  })
})

describe("vectorIndexInUse", () => {
  test("is the index of the embedding model in use, made when missing, and undefined when there is no model or no extension", () => {
    const bench = openVectorBench()
    bench.clock.advance(2 * MINUTE)

    expect(vectorIndexInUse({ ...bench, models: new WordModels(null) })).toBeUndefined()
    expect(vectorIndexInUse({ ...bench, models: new WordModels() })).toEqual({ name: "vec_word_hash_1_256", ...WORD_MODEL })
    expect(bench.db.all("SELECT name, created_at FROM vector_index")).toEqual([{ name: "vec_word_hash_1_256", created_at: at(2) }])
    expect(vectorIndexInUse({ ...openVectorBench({ vecExtensionPath: null }), models: new WordModels() })).toBeUndefined()
  })
})

describe("embedBatch", () => {
  test("embeds the chunks that are due, each as its title, a line break and its text, and takes them off the queue", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    bench.clock.advance(3 * MINUTE)

    const result = await embedBatch(deps)

    expect(result).toEqual({ embedded: 2, more: false, retryAt: null })
    expect(models.calls).toEqual([
      {
        texts: ["Launch plan\nWe launch in two steps.", "Signing keys\nThe keys are rotated every quarter."],
        purpose: "document",
        signal: undefined
      }
    ])
    expect(queued(bench.db)).toEqual([])
    expect(embeddings(bench.db).map(({ chunkRowid, embeddedAt }) => ({ chunkRowid, embeddedAt }))).toEqual([
      { chunkRowid: rowOf(bench, "Launch plan"), embeddedAt: at(3) },
      { chunkRowid: rowOf(bench, "Signing keys"), embeddedAt: at(3) }
    ])
    expect(nearest(bench, index, "when are the keys rotated")).toEqual(["Signing keys", "Launch plan"])
    expect(nearest(bench, index, "how many steps to launch")).toEqual(["Launch plan", "Signing keys"])
  })

  test("says what it embedded in the log, by counts and the model's name and with nothing of the text", async () => {
    const { bench, deps } = await benchWith([PLAN, KEYS])

    await embedBatch(deps)

    expect(bench.logger.records).toEqual([
      { level: "info", scope: "ingest", event: "embedded", fields: { model: "word-hash-1", chunks: 2, embedded: 2, durationMs: 0 } }
    ])
    bench.logger.assertNoContent(["Launch plan", "two steps", "Signing keys", "rotated"])
  })

  test("takes at most 64 chunks at a step, and says while more are due", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const index = wordIndex(bench.db)
    for (let n = 0; n < EMBED_BATCH_SIZE + 6; n++) writeChunk(bench.db, chunkOf(`note-${n} is one of many`))
    await queueAllUnembedded({ ...bench, models })

    const first = await embedBatch({ ...bench, models })
    const second = await embedBatch({ ...bench, models })
    const third = await embedBatch({ ...bench, models })

    expect([first, second, third]).toEqual([
      { embedded: 64, more: true, retryAt: null },
      { embedded: 6, more: false, retryAt: null },
      NOTHING_TO_DO
    ])
    expect(models.calls.map((call) => call.texts.length)).toEqual([64, 6])
    expect(models.calls[0]?.texts[0]).toBe("note-0\nnote-0 is one of many")
    expect(countVectors(bench.db, index)).toEqual({ embedded: 70, waiting: 0 })
  })

  // The chunk holds the item's words until its unit is cut again, which is a job of its own: they leave the Mac no more.
  test.each(["tombstone", "absent"] as const)(
    "sends nothing of an item whose newest version is %s, though its chunk is still to be cut away",
    async (op) => {
      const { bench, models, deps } = await benchWith([PLAN, KEYS])
      append(bench, [removal(op, KEYS, at(5))])

      const result = await embedBatch(deps)

      expect(result).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(models.calls.map((call) => call.texts)).toEqual([["Launch plan\nWe launch in two steps."]])
      expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Signing keys", "Launch plan"])
      expect(queued(bench.db)).toEqual([])
      bench.logger.assertNoContent(["Signing keys", "rotated"])
    }
  )

  test("sends nothing of a thread while one of its messages is deleted, and what is left of it once it is cut again", async () => {
    const { bench, models, deps } = await benchWith([KICKOFF, REPLY])
    append(bench, [removal("tombstone", REPLY, at(30))])

    const before = await embedBatch(deps)
    await derive(bench, models)
    const after = await embedBatch(deps)

    expect([before, after]).toEqual([NOTHING_TO_DO, { embedded: 1, more: false, retryAt: null }])
    expect(models.calls.map((call) => call.texts)).toEqual([[expect.not.stringContaining("Monday works.")]])
    expect(models.calls[0]?.texts[0]).toContain("The rollout starts on Monday.")
  })

  test("does nothing, and asks the provider nothing, when no embedding model is in use or the vector extension is missing", async () => {
    const { bench, models } = await benchWith([PLAN])
    const without = openVectorBench({ vecExtensionPath: null })
    const unused = new WordModels()

    expect(await embedBatch({ ...bench, models: new WordModels(null) })).toEqual(NOTHING_TO_DO)
    expect(await embedBatch({ ...without, models: unused })).toEqual(NOTHING_TO_DO)
    expect(await embedBatch({ ...openVectorBench(), models: unused })).toEqual(NOTHING_TO_DO)

    expect(unused.calls).toEqual([])
    expect(queued(bench.db)).toHaveLength(1)
    expect(models.calls).toEqual([])
  })

  describe("when whoever runs it calls it off", () => {
    test("hands the embedding model the signal it was given", async () => {
      const { models, deps } = await benchWith([PLAN])
      const stopping = new AbortController()

      await embedBatch(deps, stopping.signal)

      expect(models.calls.map((call) => call.signal)).toEqual([stopping.signal])
    })

    test("leaves the chunks queued and due as they were: no failure is counted, and none is logged", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
      const before = queued(bench.db)
      bench.clock.advance(MINUTE)
      const stopping = new AbortController()
      stopping.abort()
      // What the model runner tells a caller whose signal aborted while the provider was working.
      models.script.push(new ProviderError("openai", "cancelled"))

      const result = await embedBatch(deps, stopping.signal)

      expect(result).toEqual({ embedded: 0, more: true, retryAt: null })
      expect(before.map(({ attempts, lastError }) => ({ attempts, lastError }))).toEqual([
        { attempts: 0, lastError: null },
        { attempts: 0, lastError: null }
      ])
      expect(queued(bench.db)).toEqual(before)
      expect([storedVectors(bench.db, index), embeddings(bench.db)]).toEqual([[], []])
      expect(bench.logger.records).toEqual([])
    })

    test("counts a cancellation that nobody asked for as a failure like any other: the step is not taken again at once", async () => {
      const { bench, models, deps } = await benchWith([PLAN])
      models.script.push(new ProviderError("openai", "cancelled"))

      const result = await embedBatch(deps, new AbortController().signal)

      expect(result).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })
      expect(queued(bench.db).map(({ attempts, lastError }) => ({ attempts, lastError }))).toEqual([
        { attempts: 1, lastError: "cancelled" }
      ])
    })
  })

  describe("when the provider fails", () => {
    test("leaves the chunks queued, counts the failure and puts them off for 30 seconds", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
      bench.clock.advance(MINUTE)
      models.script.push(new ProviderError("openai", "unavailable", 503))

      const result = await embedBatch(deps)

      expect(result).toEqual({ embedded: 0, more: false, retryAt: at(1, 30) })
      expect(queued(bench.db).map(({ attempts, nextAt, lastError }) => ({ attempts, nextAt, lastError }))).toEqual([
        { attempts: 1, nextAt: at(1, 30), lastError: "unavailable" },
        { attempts: 1, nextAt: at(1, 30), lastError: "unavailable" }
      ])
      expect([storedVectors(bench.db, index), embeddings(bench.db)]).toEqual([[], []])
      expect(bench.logger.records).toEqual([
        {
          level: "warn",
          scope: "ingest",
          event: "embed_failed",
          fields: { model: "word-hash-1", chunks: 2, failure: "unavailable", status: 503, waitMs: 30_000 }
        }
      ])
      bench.logger.assertNoContent(["Launch plan", "two steps", "Signing keys", "rotated"])
    })

    test("asks the provider nothing more until the chunks are due again, also for chunks queued since, then embeds them all", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN])
      models.script.push(new ProviderError("openai", "timeout"))
      await embedBatch(deps)
      append(bench, [KEYS])
      await derive(bench, models)
      bench.clock.advance(29 * SECOND)

      const resting = await embedBatch(deps)
      bench.clock.advance(SECOND)
      const rested = await embedBatch(deps)

      expect(resting).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })
      expect(rested).toEqual({ embedded: 2, more: false, retryAt: null })
      expect(models.calls.map((call) => call.texts.length)).toEqual([1, 2])
      expect(countVectors(bench.db, index)).toEqual({ embedded: 2, waiting: 0 })
    })

    test("waits twice as long after each further failure of the same chunks, and never over half an hour", async () => {
      const { bench, models, deps } = await benchWith([PLAN])
      const waits: number[] = []

      for (let failures = 1; failures <= 9; failures++) {
        models.script.push(new ProviderError("openai", "unavailable", 502))
        const { retryAt } = await embedBatch(deps)
        const wait = Date.parse(retryAt ?? "") - bench.clock.now()
        waits.push(wait / SECOND)
        bench.clock.advance(wait)
      }

      expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1800, 1800, 1800])
      expect(queued(bench.db)).toMatchObject([{ attempts: 9 }])
      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
    })

    test("at a rate limit waits as long as the provider asked, however often the chunks have failed", async () => {
      const { bench, models, deps } = await benchWith([PLAN])
      models.script.push(new ProviderError("openai", "unavailable", 503), new ProviderError("openai", "rate_limited", 429, 7_000))
      await embedBatch(deps)
      bench.clock.advance(30 * SECOND)

      const limited = await embedBatch(deps)

      expect(limited).toEqual({ embedded: 0, more: false, retryAt: at(0, 37) })
      expect(queued(bench.db)).toMatchObject([{ attempts: 2, nextAt: at(0, 37), lastError: "rate_limited" }])
      bench.clock.advance(7 * SECOND)
      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
    })

    test("waits a second at the least, so that a provider that asks for no wait is not asked again at once", async () => {
      const { models, deps } = await benchWith([PLAN])
      models.script.push(new ProviderError("openai", "rate_limited", 429, 0))

      expect(await embedBatch(deps)).toEqual({ embedded: 0, more: false, retryAt: at(0, 1) })
    })

    test.each([
      ["a year", 365 * 24 * 60 * MINUTE],
      ["longer than a date can tell", 1e23],
      ["a time without end", Number.POSITIVE_INFINITY]
    ])("waits half an hour at the most, though the provider asked for %s", async (_wait, askedMs) => {
      const { bench, models, deps } = await benchWith([PLAN])
      models.script.push(new ProviderError("openai", "rate_limited", 429, askedMs))

      expect(await embedBatch(deps)).toEqual({ embedded: 0, more: false, retryAt: at(30, 0) })
      expect(queued(bench.db)).toMatchObject([{ attempts: 1, nextAt: at(30, 0), lastError: "rate_limited" }])
      bench.clock.advance(30 * MINUTE)
      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
    })

    test("throws a failure that is not the provider's, and leaves the queue as it was", async () => {
      const { bench, models, deps } = await benchWith([PLAN])
      const before = queued(bench.db)
      models.script.push(new TypeError("the runner is broken"))

      await expect(embedBatch(deps)).rejects.toThrow(TypeError)

      expect(queued(bench.db)).toEqual(before)
    })

    test("refuses an answer with another number of vectors than texts, and stores none of them", async () => {
      const { bench, deps, index } = await benchWith([PLAN, KEYS])
      const short = new WordModels()
      short.embed = (texts) => Promise.resolve(texts.slice(1).map((text) => wordVector(text)))

      await expect(embedBatch({ ...deps, models: short })).rejects.toThrow(
        new KurokoError("the embedding model gave 1 vectors for 2 texts")
      )

      expect(storedVectors(bench.db, index)).toEqual([])
      expect(queued(bench.db)).toHaveLength(2)
    })
  })

  describe("while a batch is at the provider", () => {
    test("a chunk whose text changes is not given the vector of what it said before, and is embedded anew at the next step", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
      const provider = gate()
      models.script.push(provider.opened)
      const step = embedBatch(deps)

      append(bench, [document("doc-plan", { title: "Launch plan", text: "The okapi census comes first." }, { occurredAt: at(5) })])
      await derive(bench, models)
      provider.open()
      const result = await step

      const plan = rowOf(bench, "Launch plan")
      expect(result).toEqual({ embedded: 1, more: true, retryAt: null })
      expect(embeddings(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Signing keys")])
      expect(queued(bench.db)).toMatchObject([{ chunkRowid: plan, attempts: 0 }])
      expect(nearest(bench, index, "launch in two steps")).toEqual(["Signing keys"])

      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(models.calls[1]?.texts).toEqual(["Launch plan\nThe okapi census comes first."])
      expect(nearest(bench, index, "the okapi census")[0]).toBe("Launch plan")
    })

    test("a chunk whose title changes is not given the vector of its old title, and is embedded anew at the next step", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
      const provider = gate()
      models.script.push(provider.opened)
      const step = embedBatch(deps)

      append(bench, [document("doc-plan", { title: "Hiring freeze", text: "We launch in two steps." }, { occurredAt: at(5) })])
      await derive(bench, models)
      provider.open()
      const result = await step

      const renamed = rowOf(bench, "Hiring freeze")
      expect(result).toEqual({ embedded: 1, more: true, retryAt: null })
      expect(embeddings(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Signing keys")])
      expect(queued(bench.db)).toMatchObject([{ chunkRowid: renamed, attempts: 0 }])

      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(models.calls[1]?.texts).toEqual(["Hiring freeze\nWe launch in two steps."])
      expect(storedVectors(bench.db, index).map((row) => row.rowid)).toContain(renamed)
    })

    test("a chunk that is deleted gets no vector", async () => {
      const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
      const provider = gate()
      models.script.push(provider.opened)
      const step = embedBatch(deps)

      append(bench, [removal("tombstone", PLAN, at(5))])
      await derive(bench, models)
      provider.open()

      expect(await step).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(storedVectors(bench.db, index).map((row) => row.rowid)).toEqual([rowOf(bench, "Signing keys")])
      expect(fullVectorRows(bench.db, index)).toEqual([rowOf(bench, "Signing keys")])
    })

    test("a chunk whose batch then fails is put off like the rest, though it was queued again for another text meanwhile", async () => {
      const { bench, models, deps } = await benchWith([PLAN])
      const provider = gate()
      models.script.push(provider.opened.then(() => Promise.reject(new ProviderError("openai", "unavailable", 503))))
      const step = embedBatch(deps)

      append(bench, [document("doc-plan", { title: "Launch plan", text: "The okapi census comes first." }, { occurredAt: at(5) })])
      await derive(bench, models)
      provider.open()

      expect(await step).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })
      expect(queued(bench.db)).toMatchObject([{ attempts: 1, nextAt: at(0, 30) }])
    })
  })
})

describe("embeddingText", () => {
  test("is a chunk's title, a line break, and its text", () => {
    expect(embeddingText({ title: "Launch plan", text: "We launch in two steps." })).toBe("Launch plan\nWe launch in two steps.")
    expect(embeddingText({ title: "Empty note", text: "" })).toBe("Empty note\n")
  })
})

describe("queueAllUnembedded", () => {
  test("queues every chunk that has no vector, a page at a time with a turn of the event loop after each", async () => {
    const clock = new TurnCountingClock(START)
    const bench = openVectorBench({ clock })
    const models = new WordModels()
    // Written in one transaction: four thousand of their own would take long on a busy machine.
    bench.db.transaction(() => {
      for (let n = 0; n < 4_001; n++) writeChunk(bench.db, chunkOf(`note-${n} is one of many`))
    })
    const index = wordIndex(bench.db)
    const turnsBefore = clock.turns
    clock.advance(MINUTE)

    const queuedNow = await queueAllUnembedded({ ...bench, models })

    expect(queuedNow).toBe(4_001)
    expect(clock.turns - turnsBefore).toBe(3)
    expect(countVectors(bench.db, index)).toEqual({ embedded: 0, waiting: 4_001 })
    expect(queued(bench.db).at(-1)).toMatchObject({ chunkRowid: rowidOf(bench.db, "note-4000"), nextAt: at(1) })
  })

  test("queues none that was cut from an item deleted since, whose unit is still to be cut again", async () => {
    const bench = openVectorBench()
    append(bench, [PLAN, KEYS])
    // Cut with no embedding model in use: neither chunk waits for a vector yet.
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    append(bench, [removal("tombstone", KEYS, at(5))])

    expect(await queueAllUnembedded({ ...bench, models: new WordModels() })).toBe(1)
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Signing keys", "Launch plan"])
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Launch plan")])
  })

  test("queues none that has its vector or waits already, and nothing without a model or without the extension", async () => {
    const { bench, models, deps, index } = await benchWith([PLAN, KEYS])
    await embedBatch(deps)
    writeChunk(bench.db, chunkOf("lunch is pizza on friday"))

    expect(await queueAllUnembedded({ ...bench, models })).toBe(1)
    expect(await queueAllUnembedded({ ...bench, models })).toBe(0)
    expect(await queueAllUnembedded({ ...bench, models: new WordModels(null) })).toBe(0)
    expect(await queueAllUnembedded({ ...openVectorBench({ vecExtensionPath: null }), models })).toBe(0)

    expect(countVectors(bench.db, index)).toEqual({ embedded: 2, waiting: 1 })
  })
})
