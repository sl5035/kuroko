import { describe, expect, test } from "vitest"
import { derivationHandlers } from "../../src/ingest/derive"
import { drain, runDue } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { createEmbeddingWork, DROP_INDEX_JOB, DROP_STEP_BYTES, EMBED_BACKLOG_JOB, EMBED_JOB, followedBy } from "../../src/server/embedding"
import { countVectors, findVectorIndex, insertJob, writeSetting } from "../../src/store/index"
import { openVectorBench, WordModels } from "../index/support"
import { append, at, document, SECOND, type Bench } from "../ingest/support"
import { modelsOver } from "./support"

const KEY = "made-up-openai-key"
const AT_512 = "vec_text_embedding_3_small_512"
const AT_256 = "vec_text_embedding_3_small_256"

interface JobRow {
  kind: string
  status: string
  runAt: string
}

function jobs(bench: Bench): JobRow[] {
  return bench.db.all<JobRow>("SELECT kind, status, run_at AS runAt FROM job ORDER BY kind")
}

/** The indexes the store lists, by name. */
function indexes(bench: Bench): string[] {
  return bench.db.all<{ name: string }>("SELECT name FROM vector_index ORDER BY name").map((index) => index.name)
}

/** The tables of the indexes, those the vector extension keeps for them too, each as the index it belongs to, without repeats. */
function indexesWithTables(bench: Bench): string[] {
  const tables = bench.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vec\\_%' ESCAPE '\\'")
  return [...new Set(tables.map((table) => /^vec_text_embedding_3_small_\d+/.exec(table.name)?.[0] ?? table.name))].sort()
}

/** How many chunks have a vector in the index of that name, and how many wait for one. */
function held(bench: Bench, name: string): { embedded: number; waiting: number } {
  const count = (table: string): number =>
    bench.db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table} WHERE index_name = ?`, name)?.rows ?? -1
  return { embedded: count("chunk_embedding"), waiting: count("embed_queue") }
}

/** Runs the background work a job at a time until it has asked for an index to be taken away, and no further. */
async function untilAnIndexIsToGo(bench: Bench, work: ReturnType<typeof createEmbeddingWork>): Promise<void> {
  for (let runs = 0; runs < 50; runs++) {
    if (jobs(bench).some((job) => job.kind === DROP_INDEX_JOB)) return
    await runDue(bench, work.handlers, { limit: 1 })
  }
  throw new Error("the background work did not ask for any index to be taken away")
}

/** Has the core embed with vectors of so many numbers from now on, as a change of the setting does. */
function useSize(bench: Bench, dimensions: number): void {
  writeSetting(bench.db, "models.embedding", { provider: "openai", model: "text-embedding-3-small", dimensions })
}

/** So many short notes, each a chunk of its own, numbered from `from`. */
function notes(count: number, from = 0) {
  return Array.from({ length: count }, (_, n) =>
    document(`note-${from + n}`, { title: `Note ${from + n}`, text: `The heron count stood at ${from + n}.` })
  )
}

/**
 * The embedding work of a core over a store with the vector extension, with the scripted stand-in as the embedding
 * model: the core holds its key unless told otherwise. `cut` stores events and cuts their chunks as a core does.
 */
function working(options: { key?: boolean } = {}) {
  const bench = openVectorBench()
  const { models, secrets, providers } = modelsOver(bench, options.key === false ? [] : ["openai"])
  const work = createEmbeddingWork({ ...bench, models })
  const cut = async (events: Parameters<typeof append>[1]): Promise<void> => {
    append(bench, events)
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
  }
  /** How many chunks have their vector, and how many wait for one; none of either while the model has no index. */
  const vectors = (): { embedded: number; waiting: number } => {
    const embedding = models.embedding()
    const index = embedding === null ? undefined : findVectorIndex(bench.db, embedding)
    return index === undefined ? { embedded: 0, waiting: 0 } : countVectors(bench.db, index)
  }
  return { bench, work, secrets, embedder: providers.openai, cut, vectors }
}

/** Has the provider refuse the next request of the embedding work and the plain text it then asks with: no text of the request is at fault. */
function refuseTheRequest(embedder: ReturnType<typeof working>["embedder"]): void {
  for (let request = 0; request < 2; request++) embedder.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])
}

describe("the embedding worker", () => {
  test("is asked for when chunks wait for their vectors, and embeds them a batch to a run, asking for itself again while more are due", async () => {
    const { bench, work, embedder, cut, vectors } = working()
    await cut(notes(150))
    const queued = vectors()

    work.chunksMayWait()
    const asked = jobs(bench)
    const afterEachRun = []
    while (jobs(bench).length > 0) {
      await runDue(bench, work.handlers, { limit: 1 })
      afterEachRun.push({ ...vectors(), jobs: jobs(bench).map((job) => job.status) })
    }

    expect(queued).toEqual({ embedded: 0, waiting: 150 })
    expect(asked).toEqual([{ kind: EMBED_JOB, status: "pending", runAt: at(0) }])
    expect(afterEachRun).toEqual([
      { embedded: 64, waiting: 86, jobs: ["pending"] },
      { embedded: 128, waiting: 22, jobs: ["pending"] },
      { embedded: 150, waiting: 0, jobs: [] }
    ])
    expect(embedder.embedRequests.map((request) => [request.purpose, request.texts.length])).toEqual([
      ["document", 64],
      ["document", 64],
      ["document", 22]
    ])
  })

  test("is asked for once, however often chunks are said to wait", async () => {
    const { bench, work, cut } = working()
    await cut(notes(3))

    work.chunksMayWait()
    work.chunksMayWait()

    expect(jobs(bench)).toHaveLength(1)
  })

  test("is not asked for when no chunk waits, nor while the core has no embedding model", async () => {
    const withModel = working()
    const withoutModel = working({ key: false })
    await withoutModel.cut(notes(3))

    withModel.work.chunksMayWait()
    withoutModel.work.chunksMayWait()
    withoutModel.work.modelMayHaveChanged()

    expect([jobs(withModel.bench), jobs(withoutModel.bench)]).toEqual([[], []])
    expect(withoutModel.embedder.embedRequests).toEqual([])
  })

  test("rests after the provider failed, and comes back when the queue can be taken from again", async () => {
    const { bench, work, embedder, cut, vectors } = working()
    await cut(notes(3))
    // The model runner does not try such a call a second time.
    refuseTheRequest(embedder)
    work.chunksMayWait()

    await runDue(bench, work.handlers, { limit: 1 })
    const resting = { jobs: jobs(bench), vectors: vectors() }
    bench.clock.advance(30 * SECOND - 1)
    const tooEarly = await runDue(bench, work.handlers, { limit: 1 })
    bench.clock.advance(1)
    const inTime = await runDue(bench, work.handlers, { limit: 1 })

    expect(resting).toEqual({ jobs: [{ kind: EMBED_JOB, status: "pending", runAt: at(0, 30) }], vectors: { embedded: 0, waiting: 3 } })
    expect([tooEarly, inTime]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect([vectors(), jobs(bench)]).toEqual([{ embedded: 3, waiting: 0 }, []])
    bench.logger.assertNoContent(["heron", "Note"])
  })
})

describe("the embedding backlog", () => {
  test("is taken up when the core gets an embedding model: every chunk cut without one is queued, and then embedded", async () => {
    const { bench, work, secrets, cut, vectors } = working({ key: false })
    await cut(notes(5))
    work.modelMayHaveChanged()
    const withoutModel = jobs(bench)

    secrets.set("openai.apiKey", KEY)
    work.modelMayHaveChanged()
    const asked = jobs(bench).map((job) => job.kind)
    await drain(bench, work.handlers)

    expect(withoutModel).toEqual([])
    expect(asked).toEqual([EMBED_BACKLOG_JOB])
    expect(vectors()).toEqual({ embedded: 5, waiting: 0 })
    expect(jobs(bench)).toEqual([])
  })

  test("is taken up once for a model, and not again while the model stays the same", async () => {
    const { bench, work, embedder, cut } = working()
    await cut(notes(2))

    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    work.modelMayHaveChanged()

    expect(jobs(bench)).toEqual([])
    expect(embedder.embedRequests).toHaveLength(1)
  })

  test("is taken up again for a model that went and came back: what was cut meanwhile has no vector", async () => {
    const { bench, work, secrets, cut, vectors } = working()
    await cut(notes(2))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)

    secrets.set("openai.apiKey", null)
    work.modelMayHaveChanged()
    await cut(notes(3, 2))
    const cutWithoutModel = jobs(bench)
    secrets.set("openai.apiKey", KEY)
    const before = vectors()
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)

    expect(cutWithoutModel).toEqual([])
    expect(before).toEqual({ embedded: 2, waiting: 0 })
    expect(vectors()).toEqual({ embedded: 5, waiting: 0 })
  })

  test("is told as pending from when it is asked for until it has queued every chunk without a vector, also while it waits to be tried again", async () => {
    const { bench, work, secrets, cut, vectors } = working({ key: false })
    await cut(notes(2))
    const withoutModel = work.backlogPending()
    secrets.set("openai.apiKey", KEY)
    work.modelMayHaveChanged()
    const asked = { pending: work.backlogPending(), vectors: vectors() }

    await runDue(bench, work.handlers, { limit: 1 })
    const queued = { pending: work.backlogPending(), vectors: vectors() }
    // As after a run that failed: the job is kept for a later try, and until then nothing has looked for such chunks again.
    insertJob(bench.db, { id: "a-later-try", kind: EMBED_BACKLOG_JOB, key: EMBED_BACKLOG_JOB, payload: {}, runAt: at(5), at: at(0) })

    expect(withoutModel).toBe(false)
    expect(asked).toEqual({ pending: true, vectors: { embedded: 0, waiting: 0 } })
    expect(queued).toEqual({ pending: false, vectors: { embedded: 0, waiting: 2 } })
    expect(work.backlogPending()).toBe(true)
  })

  test("asks for no worker when every chunk has its vector already", async () => {
    const { bench, work, embedder, cut } = working()
    await cut(notes(2))
    work.chunksMayWait()
    await drain(bench, work.handlers)

    work.modelMayHaveChanged()
    const summary = await drain(bench, work.handlers)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(embedder.embedRequests).toHaveLength(1)
  })
})

describe("the index of an embedding model that is no longer in use", () => {
  test("is kept while chunks still wait for the vectors of the model in use, and goes, tables and all, once that model's index lacks nothing", async () => {
    const { bench, work, embedder, cut, vectors } = working()
    await cut(notes(3))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    // The chunks wait for the other size's vectors, and its index holds none of them yet.
    refuseTheRequest(embedder)

    useSize(bench, 256)
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    const whileTheyWait = { indexes: indexes(bench), inUse: vectors(), before: held(bench, AT_512) }
    bench.clock.advance(30 * SECOND)
    await drain(bench, work.handlers)

    expect(whileTheyWait).toEqual({
      indexes: [AT_256, AT_512],
      inUse: { embedded: 0, waiting: 3 },
      before: { embedded: 3, waiting: 0 }
    })
    expect([indexes(bench), indexesWithTables(bench)]).toEqual([[AT_256], [AT_256]])
    expect([vectors(), held(bench, AT_512), jobs(bench)]).toEqual([{ embedded: 3, waiting: 0 }, { embedded: 0, waiting: 0 }, []])
  })

  test("goes though the model in use refuses a chunk's text, and the background work comes to an end", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const work = createEmbeddingWork({ ...bench, models })
    append(bench, notes(3))
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
    work.chunksMayWait()
    await drain(bench, work.handlers)
    const before = indexes(bench)

    models.model = { model: "word-hash-2", dimensions: 64 }
    models.refuses = (text) => text.includes("Note 1")
    work.modelMayHaveChanged()
    for (let runs = 0; runs < 50; runs++) await runDue(bench, work.handlers, { limit: 1 })

    expect(before).toEqual(["vec_word_hash_1_256"])
    expect(indexes(bench)).toEqual(["vec_word_hash_2_64"])
    expect(jobs(bench)).toEqual([])
    expect(held(bench, "vec_word_hash_2_64")).toEqual({ embedded: 2, waiting: 1 })
  })

  test("goes with the chunks that still waited for it", async () => {
    const { bench, work, embedder, cut, vectors } = working()
    refuseTheRequest(embedder)
    await cut(notes(3))
    work.chunksMayWait()
    await drain(bench, work.handlers)
    const refused = held(bench, AT_512)

    useSize(bench, 256)
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)

    expect(refused).toEqual({ embedded: 0, waiting: 3 })
    expect([indexes(bench), indexesWithTables(bench)]).toEqual([[AT_256], [AT_256]])
    expect([vectors(), held(bench, AT_512), jobs(bench)]).toEqual([{ embedded: 3, waiting: 0 }, { embedded: 0, waiting: 0 }, []])
  })

  test("goes a part to a run, and each run leaves the index of the model in use whole", async () => {
    const { bench, work, cut, vectors } = working()
    const part = Math.floor(DROP_STEP_BYTES / (4 * 512))
    await cut(notes(part + 20))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    useSize(bench, 256)
    work.modelMayHaveChanged()
    await untilAnIndexIsToGo(bench, work)

    const afterEachRun = []
    while (jobs(bench).length > 0) {
      await runDue(bench, work.handlers, { limit: 1 })
      afterEachRun.push({ left: indexes(bench).includes(AT_512) ? held(bench, AT_512).embedded : "gone", inUse: vectors() })
    }

    const whole = { embedded: part + 20, waiting: 0 }
    expect(afterEachRun).toEqual([
      { left: 20, inUse: whole },
      { left: 0, inUse: whole },
      { left: "gone", inUse: whole }
    ])
  })

  test("keeps what is left of it once its model is in use again, and gets the vectors it gave up anew", async () => {
    const { bench, work, embedder, cut, vectors } = working()
    const part = Math.floor(DROP_STEP_BYTES / (4 * 512))
    await cut(notes(part + 20))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    useSize(bench, 256)
    work.modelMayHaveChanged()
    await untilAnIndexIsToGo(bench, work)
    await runDue(bench, work.handlers, { limit: 1 })
    const embeddedBefore = embedder.embedRequests.flatMap((request) => request.texts).length

    useSize(bench, 512)
    work.modelMayHaveChanged()
    const inUseAgain = vectors()
    await drain(bench, work.handlers)

    expect(inUseAgain).toEqual({ embedded: 20, waiting: 0 })
    expect(embedder.embedRequests.flatMap((request) => request.texts).length - embeddedBefore).toBe(part)
    expect([indexes(bench), indexesWithTables(bench)]).toEqual([[AT_512], [AT_512]])
    expect([vectors(), jobs(bench)]).toEqual([{ embedded: part + 20, waiting: 0 }, []])
  })

  test("is not taken for unused by a worker that was asked for before the model changed, while the index in use is still empty", async () => {
    const { bench, work, cut, vectors } = working()
    await cut(notes(3))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    await cut(notes(1, 3))
    work.chunksMayWait()
    useSize(bench, 256)
    work.modelMayHaveChanged()
    const asked = jobs(bench).map((job) => job.kind)

    // The worker runs first, for an index nothing was queued for yet: its queue is empty, and it holds no vector.
    await runDue(bench, work.handlers, { limit: 1 })

    expect(asked).toEqual([EMBED_JOB, EMBED_BACKLOG_JOB])
    expect([indexes(bench), vectors(), held(bench, AT_512)]).toEqual([
      [AT_256, AT_512],
      { embedded: 0, waiting: 0 },
      { embedded: 3, waiting: 1 }
    ])
    expect(jobs(bench).map((job) => job.kind)).toEqual([EMBED_BACKLOG_JOB])
  })

  test("stays while the core has no embedding model: nothing then says which index the next model will use", async () => {
    const { bench, work, secrets, cut } = working()
    await cut(notes(3))
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)
    useSize(bench, 256)
    work.modelMayHaveChanged()
    await untilAnIndexIsToGo(bench, work)

    secrets.set("openai.apiKey", null)
    work.modelMayHaveChanged()
    await drain(bench, work.handlers)

    expect([indexes(bench), held(bench, AT_512), jobs(bench)]).toEqual([[AT_256, AT_512], { embedded: 3, waiting: 0 }, []])
  })
})

describe("followedBy", () => {
  test("runs what follows once a handler has done its work, and not after one that failed", async () => {
    const order: string[] = []
    const handlers = followedBy(
      {
        tidy: async (payload) => {
          await Promise.resolve()
          order.push(`tidied ${String(payload)}`)
        },
        break: () => {
          throw new Error("made to fail")
        }
      },
      () => void order.push("followed")
    )

    await handlers.tidy?.("the attic")
    const failure = await Promise.resolve(handlers.break?.("the shed")).catch((err: unknown) => err)

    expect(order).toEqual(["tidied the attic", "followed"])
    expect(failure).toEqual(new Error("made to fail"))
  })
})
