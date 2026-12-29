import { describe, expect, test } from "vitest"
import { searchVectors } from "../../src/index/vectors"
import { derivationHandlers, deriveUnit } from "../../src/ingest/derive"
import { EMBED_BATCH_SIZE, embedBatch, embeddingText, queueAllUnembedded, vectorIndexInUse } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { countNoteVectors, countVectors, findVectorIndex, writeChunk, type ChunkRow, type Db, type VectorIndex } from "../../src/store"
import { writeReading } from "../../src/store/notes"
import {
  chunkOf,
  embeddings,
  fullVectorRows,
  noteVectorRows,
  openVectorBench,
  queued,
  rowidOf,
  storedVectors,
  WORD_MODEL,
  wordIndex,
  WordModels,
  wordVector
} from "../index/support"
import { eventLoopTurn } from "../server/support"
import {
  ACCOUNT,
  append,
  at,
  comment,
  document,
  issue,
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
// An issue and a comment on it: the comment's chunk is cut from the comment alone, and titled after the issue.
const QUORUM = issue("issue-1", { key: "OPS-7", title: "Zebrafinch quorum", text: "The zebrafinch quorum meets in the vault on Friday." })
const NOTE = comment("comment-1", { parentId: "issue-1", text: "The staging keys are done.", createdAt: at(1) }, { occurredAt: at(1) })
const NOTE_TEXT = "Priya Raman (2026-10-10 09:01): The staging keys are done."
// An edit of the comment after a deletion of the issue at minute 5, which took the comment out of sight with it: it is live again.
const EDITED = comment(
  "comment-1",
  { parentId: "issue-1", text: "The staging keys are done and checked.", createdAt: at(1) },
  { occurredAt: at(6) }
)
const EDITED_TEXT = "Priya Raman (2026-10-10 09:01): The staging keys are done and checked."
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

  // A newer version is no removal: until its unit is cut again the chunk stays what a search finds, and what the worker sends.
  test("a chunk keeps its place in the queue while the comment it was cut from has a newer version", async () => {
    const { bench, models, deps } = await benchWith([QUORUM, NOTE])
    const titled = "Comment on OPS-7 Zebrafinch quorum"
    // The comment again, word for word and of the same moment, under a name that sorts after: its chunk is what it was, time and all.
    append(bench, [{ ...NOTE, sourceVersion: `${NOTE.sourceVersion}-seen-again` }])
    const whileNewer = await embedBatch(deps)

    await derive(bench, models)
    const afterTheCut = { queued: queued(bench.db), batch: await embedBatch(deps) }

    // Both chunks were due, and are sent in the one batch.
    expect(whileNewer).toEqual({ embedded: 2, more: false, retryAt: null })
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual([titled, "OPS-7 Zebrafinch quorum"])
    expect(afterTheCut).toEqual({ queued: [], batch: NOTHING_TO_DO })
    expect(models.calls.map((call) => call.texts)).toEqual([
      [expect.stringMatching(/^OPS-7 Zebrafinch quorum\n/), `${titled}\n${NOTE_TEXT}`]
    ])
    expect(embeddings(bench.db)).toHaveLength(2)
  })

  // A cut queues what it wrote. A chunk that has no vector for another reason is the job's that queues every such chunk.
  test("a cut that writes no chunk queues none and makes no index, though a chunk of its unit has no vector yet", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    append(bench, [PLAN])
    // Cut with no embedding model in use: the chunk waits for no vector.
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })

    expect(deriveUnit({ ...bench, models }, PLAN_UNIT)).toEqual({ written: 0, deleted: 0, unchanged: 1 })

    expect(queued(bench.db)).toEqual([])
    expect(findVectorIndex(bench.db, WORD_MODEL)).toBeUndefined()
    // The job that queues every chunk without a vector is what finds it.
    expect(await queueAllUnembedded({ ...bench, models })).toBe(1)
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Launch plan")])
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
        signal: undefined,
        budget: "unprompted"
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

  test("embeds every batch as work Kuroko does by itself, which nobody asked for", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    wordIndex(bench.db)
    for (let n = 0; n < EMBED_BATCH_SIZE + 6; n++) writeChunk(bench.db, chunkOf(`note-${n} is one of many`))
    await queueAllUnembedded({ ...bench, models })

    while ((await embedBatch({ ...bench, models })).more);

    expect(models.calls.map((call) => [call.texts.length, call.budget])).toEqual([
      [64, "unprompted"],
      [6, "unprompted"]
    ])
  })

  // The item's chunk went as its removal was stored, and its place in the queue with it: its unit is cut again in a job of its own.
  test.each(["tombstone", "absent"] as const)(
    "sends nothing of an item whose newest version is %s, whose unit is still to be cut again",
    async (op) => {
      const { bench, models, deps } = await benchWith([PLAN, KEYS])
      append(bench, [removal(op, KEYS, at(5))])
      const waiting = queued(bench.db).map((row) => row.chunkRowid)

      const result = await embedBatch(deps)

      expect(waiting).toEqual([rowOf(bench, "Launch plan")])
      expect(result).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(models.calls.map((call) => call.texts)).toEqual([["Launch plan\nWe launch in two steps."]])
      expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Launch plan"])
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

  // A title is its unit's: every chunk of a thread opens with its first message, also one cut from later messages alone.
  test("sends no chunk of a thread under the words of its first message once that is deleted, and the rest once the thread is cut again", async () => {
    const long = (word: string): string => Array.from({ length: 150 }, () => word).join(" ")
    const opening = message("m-opening", { text: "Zebrafinch quorum meets in the vault.", createdAt: at(1) }, { occurredAt: at(1) })
    const replies = [1, 2, 3].map((n) =>
      message(`m-reply-${n}`, { text: long(`reply${n}`), createdAt: at(1 + n), parentId: "m-opening" }, { occurredAt: at(1 + n) })
    )
    const { bench, models, deps } = await benchWith([opening, ...replies])
    const titles = storedChunks(bench.db).map((chunk) => chunk.title)
    append(bench, [removal("tombstone", opening, at(30))])

    const before = await embedBatch(deps)
    const waiting = queued(bench.db)
    await derive(bench, models)
    const after = await embedBatch(deps)

    expect(titles).toEqual(Array.from({ length: 3 }, () => "#launch: Zebrafinch quorum meets in the vault."))
    expect([before, waiting]).toEqual([NOTHING_TO_DO, []])
    expect(after).toEqual({ embedded: 3, more: false, retryAt: null })
    expect(models.calls.map((call) => call.texts.map((text) => text.slice(0, 22)))).toEqual([
      ["#launch: reply1 reply1", "#launch: reply1 reply1", "#launch: reply1 reply1"]
    ])
    expect(JSON.stringify(models.calls)).not.toMatch(/zebrafinch/i)
  })

  // A stretch of a channel is titled after the channel and a time: only the chunk a deleted message is in holds a word of it.
  test("sends the other chunk of a stretch of a channel while one of its messages is deleted, which holds no word of that message", async () => {
    const long = (word: string): string => Array.from({ length: 150 }, () => word).join(" ")
    const early = message("m-early", { text: `Zebrafinch ${long("early")}`, createdAt: at(1) }, { occurredAt: at(1) })
    const late = message("m-late", { text: long("late"), createdAt: at(2) }, { occurredAt: at(2) })
    const { bench, models, deps } = await benchWith([early, late])
    const titles = storedChunks(bench.db).map((chunk) => chunk.title)
    append(bench, [removal("tombstone", early, at(30))])

    const result = await embedBatch(deps)

    expect(titles).toEqual(["#launch, 2026-10-10 09:00", "#launch, 2026-10-10 09:00"])
    expect(models.calls.map((call) => call.texts)).toEqual([[`#launch, 2026-10-10 09:00\nMaya Okafor (2026-10-10 09:02): ${long("late")}`]])
    expect(result).toEqual({ embedded: 1, more: false, retryAt: null })
    expect(queued(bench.db)).toEqual([])
  })

  // A comment's title names what the comment was made on, and no span of its chunk does: the item's key and title are in it all the same.
  test("sends nothing under the key and title of an item whose newest version is absent, and a comment on it under no name once it is cut again", async () => {
    const { bench, models, deps } = await benchWith([QUORUM, NOTE])
    const titles = storedChunks(bench.db).map((chunk) => chunk.title)
    append(bench, [removal("absent", QUORUM, at(5))])

    const before = await embedBatch(deps)
    const waiting = queued(bench.db)
    await derive(bench, models)
    const after = await embedBatch(deps)

    expect(titles.toSorted()).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect([before, waiting]).toEqual([NOTHING_TO_DO, []])
    // The comment is live, and is embedded as soon as its title names nothing: what it was made on stays removed.
    expect(after).toEqual({ embedded: 1, more: false, retryAt: null })
    expect(models.calls.map((call) => call.texts)).toEqual([[`Comment\n${NOTE_TEXT}`]])
    expect(queued(bench.db)).toEqual([])
    bench.logger.assertNoContent(["Zebrafinch", "OPS-7", "staging"])
  })

  // A deletion takes the comment out of sight with the item: what is sent of the comment is a version from after the deletion.
  test("sends nothing of an item deleted since, nor of the comment that went with it, and a later version of the comment under no name once it is cut", async () => {
    const { bench, models, deps } = await benchWith([QUORUM, NOTE])
    const titles = storedChunks(bench.db).map((chunk) => chunk.title)
    append(bench, [removal("tombstone", QUORUM, at(5))])

    const before = await embedBatch(deps)
    const waiting = queued(bench.db)
    await derive(bench, models)
    const afterTheCut = await embedBatch(deps)
    append(bench, [EDITED])
    await derive(bench, models)
    const after = await embedBatch(deps)

    expect(titles.toSorted()).toEqual(["Comment on OPS-7 Zebrafinch quorum", "OPS-7 Zebrafinch quorum"])
    expect([before, waiting, afterTheCut]).toEqual([NOTHING_TO_DO, [], NOTHING_TO_DO])
    expect(after).toEqual({ embedded: 1, more: false, retryAt: null })
    expect(models.calls.map((call) => call.texts)).toEqual([[`Comment\n${EDITED_TEXT}`]])
    expect(queued(bench.db)).toEqual([])
    bench.logger.assertNoContent(["Zebrafinch", "OPS-7", "staging"])
  })

  // The comment's newest version says what it is made on now, and its chunk is titled after what an older version was made on.
  test("sends nothing under the key and title of an item deleted since, in the chunk of a comment moved to another item meanwhile", async () => {
    const other = issue("issue-2", { key: "OPS-8", title: "Staging keys" })
    const { bench, models, deps } = await benchWith([QUORUM, other, NOTE])
    const moved = comment("comment-1", { parentId: "issue-2", text: "The staging keys are done.", createdAt: at(1) }, { occurredAt: at(4) })
    append(bench, [moved, removal("tombstone", QUORUM, at(5))])

    const before = await embedBatch(deps)
    await derive(bench, models)
    const after = await embedBatch(deps)

    // The other item's own chunk, and then the comment under that item's name: never under the deleted one's.
    expect(models.calls.map((call) => call.texts)).toEqual([
      [expect.stringMatching(/^OPS-8 Staging keys\n/)],
      [`Comment on OPS-8 Staging keys\n${NOTE_TEXT}`]
    ])
    expect(JSON.stringify(models.calls)).not.toMatch(/zebrafinch|OPS-7/i)
    expect([before, after]).toEqual([
      { embedded: 1, more: false, retryAt: null },
      { embedded: 1, more: false, retryAt: null }
    ])
  })

  // The message's newest version places it in its thread, and the chunk that holds its words is the one of the stretch it left.
  test("sends nothing of a message deleted since it left its stretch of a channel for a thread, whose stretch is still to be cut again", async () => {
    const opening = message("m-opening", { text: "Zebrafinch quorum meets in the vault.", createdAt: at(1) }, { occurredAt: at(1) })
    const lunch = message("m-lunch", { text: "Lunch is at noon.", createdAt: at(2) }, { occurredAt: at(2) })
    const reply = message("m-agreed", { text: "Agreed.", createdAt: at(3), parentId: "m-opening" }, { occurredAt: at(3) })
    const { bench, models, deps } = await benchWith([opening, lunch])
    append(bench, [reply, removal("tombstone", opening, at(4))])
    const waiting = queued(bench.db)

    const before = await embedBatch(deps)
    await derive(bench, models)
    const after = await embedBatch(deps)

    // The stretch's chunk went as the deletion was stored, and its place in the queue with it.
    expect([waiting, before]).toEqual([[], NOTHING_TO_DO])
    expect(after).toEqual({ embedded: 2, more: false, retryAt: null })
    // Cut again, the stretch is the message that is left, and the reply a thread by itself.
    expect(models.calls.flatMap((call) => call.texts).toSorted()).toEqual([
      "#launch, 2026-10-10 09:00\nMaya Okafor (2026-10-10 09:02): Lunch is at noon.",
      "#launch: Agreed.\nMaya Okafor (2026-10-10 09:03): Agreed."
    ])
    bench.logger.assertNoContent(["Zebrafinch", "vault"])
  })

  // The newer version stays the newest, and its cut still waits: the chunk is the one cut from the version the deletion erases.
  test("sends nothing of a version that a deletion stored behind a newer one erased, and the newer version once its cut has run", async () => {
    const newer = issue(
      "issue-1",
      { key: "OPS-7", title: "Wombat quorum", text: "The wombat quorum meets on Monday." },
      { occurredAt: at(9) }
    )
    const { bench, models, deps } = await benchWith([QUORUM])
    append(bench, [newer])
    append(bench, [removal("tombstone", QUORUM, at(5))])

    const before = await embedBatch(deps)
    await derive(bench, models)
    const after = await embedBatch(deps)

    expect([before, after]).toEqual([NOTHING_TO_DO, { embedded: 1, more: false, retryAt: null }])
    expect(models.calls.map((call) => call.texts)).toEqual([[expect.stringMatching(/^OPS-7 Wombat quorum\n/)]])
    expect(JSON.stringify(models.calls)).not.toMatch(/zebrafinch/i)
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

  describe("when the provider refuses a text", () => {
    const NEVER = "9999-12-31T23:59:59.999Z"
    const LONG = document("doc-long", { title: "Long table", text: "The numbat table is too long." })
    const refusesNumbats = (text: string): boolean => text.includes("numbat")

    test("finds it in halves, embeds every other text of the batch in the same step, and sets that one aside", async () => {
      const others = Array.from({ length: EMBED_BATCH_SIZE - 1 }, (_, n) =>
        document(`doc-${n}`, { title: `Plan ${n}`, text: `The heron count stood at ${n}.` })
      )
      const { bench, models, deps, index } = await benchWith([...others.slice(0, 40), LONG, ...others.slice(40)])
      models.refuses = refusesNumbats

      const step = await embedBatch(deps)

      expect(step).toEqual({ embedded: 63, more: false, retryAt: null })
      expect(countVectors(bench.db, index)).toEqual({ embedded: 63, waiting: 0 })
      expect(queued(bench.db)).toMatchObject([
        { chunkRowid: rowOf(bench, "Long table"), attempts: 1, nextAt: NEVER, lastError: "bad_request" }
      ])
      // The batch, the plain text that tells a refused text from a refused request, and two halves at each of six cuts.
      expect(models.calls.map((call) => call.texts.length)).toEqual([64, 1, 32, 32, 16, 8, 8, 4, 2, 1, 1, 2, 4, 16])
      expect(models.calls.map((call) => call.budget)).toEqual(models.calls.map(() => "unprompted"))
      expect(bench.logger.records.filter((record) => record.level !== "info")).toEqual([
        {
          level: "warn",
          scope: "ingest",
          event: "embed_refused",
          fields: { model: "word-hash-1", chunks: 1, failure: "bad_request", status: 400 }
        }
      ])
      bench.logger.assertNoContent(["Long table", "numbat", "heron"])
    })

    test("asks for it no more, not even for the pass over everything with no vector, and holds up nothing that comes after it", async () => {
      const { bench, models, deps, index } = await benchWith([LONG])
      models.refuses = refusesNumbats
      const alone = await embedBatch(deps)
      const asked = models.calls.length

      const again = await queueAllUnembedded(deps)
      append(bench, [KEYS])
      await derive(bench, models)
      const next = await embedBatch(deps)

      expect(alone).toEqual(NOTHING_TO_DO)
      expect(again).toBe(0)
      expect(next).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(asked).toBe(2)
      expect(models.calls.slice(asked).map((call) => call.texts)).toEqual([["Signing keys\nThe keys are rotated every quarter."]])
      expect(nearest(bench, index, "keys")).toEqual(["Signing keys"])
    })

    test("embeds its chunk once that says something else", async () => {
      const { bench, models, deps, index } = await benchWith([LONG])
      models.refuses = refusesNumbats
      await embedBatch(deps)

      append(bench, [document("doc-long", { title: "Short table", text: "The table was cut." }, { occurredAt: at(5) })])
      await derive(bench, models)

      expect(await embedBatch(deps)).toEqual({ embedded: 1, more: false, retryAt: null })
      expect(nearest(bench, index, "table")).toEqual(["Short table"])
    })

    test("sets aside no chunk that came to say something else while its old text was at the provider", async () => {
      const { bench, models, deps } = await benchWith([LONG])
      models.refuses = refusesNumbats
      const embedAsBefore = models.embed.bind(models)
      models.embed = async (texts, purpose, options) => {
        if (models.calls.length === 0) {
          append(bench, [document("doc-long", { title: "Short table", text: "The table was cut." }, { occurredAt: at(5) })])
          await derive(bench, models)
        }
        return embedAsBefore(texts, purpose, options)
      }

      const refused = await embedBatch(deps)
      const anew = await embedBatch(deps)

      expect(refused).toEqual({ embedded: 0, more: true, retryAt: null })
      expect(anew).toEqual({ embedded: 1, more: false, retryAt: null })
    })

    test("puts the whole batch off when it refuses any text at all: the request is at fault then, such as for a model it does not know", async () => {
      const { bench, models, deps } = await benchWith([PLAN, KEYS])
      models.refuses = () => true

      expect(await embedBatch(deps)).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })

      expect(models.calls.map((call) => call.texts.length)).toEqual([2, 1])
      expect(queued(bench.db)).toMatchObject([
        { attempts: 1, nextAt: at(0, 30), lastError: "bad_request" },
        { attempts: 1, nextAt: at(0, 30), lastError: "bad_request" }
      ])
      expect(bench.logger.records.map((record) => record.event)).toEqual(["embed_failed"])
    })

    test("asks for nothing more of the batch once a half fails for another reason: that half is put off, and what was not sent is not counted", async () => {
      const { bench, models, deps } = await benchWith([PLAN, KEYS, LONG, QUORUM])
      models.refuses = refusesNumbats
      const plain = Promise.resolve()
      models.script.push(plain, plain, new ProviderError("openai", "unavailable", 503))

      expect(await embedBatch(deps)).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })

      expect(models.calls.map((call) => call.texts.length)).toEqual([4, 1, 2])
      expect(queued(bench.db).map((row) => row.attempts)).toEqual([1, 1, 0, 0])
    })

    test("leaves what it had not found out when whoever runs it calls it off among the halves", async () => {
      const { bench, models, deps } = await benchWith([PLAN, KEYS, LONG, QUORUM])
      models.refuses = refusesNumbats
      const { opened } = gate()
      const plain = Promise.resolve()
      // The batch, the plain text, the first half, the second, its first text, which is refused alone, and the one held back.
      models.script.push(plain, plain, plain, plain, plain, opened)
      const stopping = new AbortController()

      const step = embedBatch(deps, stopping.signal)
      await eventLoopTurn()
      stopping.abort()

      expect(await step).toEqual({ embedded: 2, more: true, retryAt: null })
      expect(models.calls.map((call) => call.texts.length)).toEqual([4, 1, 2, 2, 1, 1])
      expect(queued(bench.db).map(({ attempts, lastError }) => ({ attempts, lastError }))).toEqual([
        { attempts: 1, lastError: "bad_request" },
        { attempts: 0, lastError: null }
      ])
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

describe("the vectors of chunks' notes", () => {
  /** Stores a chunk and a reading of it whose notes are these sentences; with an index, they are queued for it. */
  function readAs(db: Db, chunk: ChunkRow, sentences: string[], index?: VectorIndex): void {
    writeChunk(db, chunk)
    const notes = sentences.map((text, place) => ({ place, side: "says" as const, text, textHash: `hash of ${text}` }))
    const reading = { chunkRowid: rowidOf(db, chunk.id), textHash: chunk.textHash, version: "find-1", model: "made-up-quoll-mini" }
    writeReading(db, { ...reading, outcome: "read", notes, readAt: at(0) }, index)
  }

  test("are embedded once no chunk is due, each note as its sentence alone, at most 64 to a step", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const index = wordIndex(bench.db)
    const sentences = Array.from({ length: EMBED_BATCH_SIZE + 6 }, (_, n) => `Limit ${n} is ${n} requests.`)
    readAs(bench.db, chunkOf("limits are set for each tier"), sentences, index)
    await queueAllUnembedded({ ...bench, models })

    const steps = []
    for (let step = 0; step < 4; step++) steps.push(await embedBatch({ ...bench, models }))

    expect(steps).toEqual([
      { embedded: 1, more: true, retryAt: null },
      { embedded: 64, more: true, retryAt: null },
      { embedded: 6, more: false, retryAt: null },
      NOTHING_TO_DO
    ])
    expect(models.calls.map((call) => call.texts.length)).toEqual([1, 64, 6])
    expect(models.calls[1]?.texts.slice(0, 2)).toEqual(["Limit 0 is 0 requests.", "Limit 1 is 1 requests."])
    expect(models.calls.map((call) => call.budget)).toEqual(["unprompted", "unprompted", "unprompted"])
    expect(countNoteVectors(bench.db, index)).toEqual({ embedded: 70, waiting: 0 })
    expect(noteVectorRows(bench.db, index).scanned).toHaveLength(70)
    expect(bench.logger.records.map((record) => record.fields)).toEqual([
      { model: "word-hash-1", chunks: 1, embedded: 1, durationMs: 0 },
      { model: "word-hash-1", notes: 64, embedded: 64, durationMs: 0 },
      { model: "word-hash-1", notes: 6, embedded: 6, durationMs: 0 }
    ])
    bench.logger.assertNoContent(["requests", "limits are set"])
  })

  test("are put off after a failure, and the chunks' queue rests with them: nothing is asked of the provider till then", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const index = wordIndex(bench.db)
    readAs(bench.db, chunkOf("keys are rotated every quarter"), ["Keys rotate quarterly."], index)
    models.script.push(new ProviderError("openai", "unavailable", 503))

    const failed = await embedBatch({ ...bench, models })
    writeChunk(bench.db, chunkOf("lunch is pizza on friday"))
    await queueAllUnembedded({ ...bench, models })
    bench.clock.advance(29 * SECOND)
    const resting = await embedBatch({ ...bench, models })
    bench.clock.advance(SECOND)
    const chunks = await embedBatch({ ...bench, models })
    const notes = await embedBatch({ ...bench, models })

    expect(failed).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })
    expect(bench.logger.records.find((record) => record.event === "embed_failed")?.fields).toEqual({
      model: "word-hash-1",
      notes: 1,
      failure: "unavailable",
      status: 503,
      waitMs: 30_000
    })
    expect(resting).toEqual({ embedded: 0, more: false, retryAt: at(0, 30) })
    expect([chunks, notes]).toEqual([
      { embedded: 2, more: true, retryAt: null },
      { embedded: 1, more: false, retryAt: null }
    ])
    expect(models.calls.map((call) => call.texts)).toEqual([
      ["Keys rotate quarterly."],
      ["keys\nkeys are rotated every quarter", "lunch\nlunch is pizza on friday"],
      ["Keys rotate quarterly."]
    ])
  })

  test("are embedded but for one the provider refuses, which is set aside and holds up neither queue", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const index = wordIndex(bench.db)
    readAs(bench.db, chunkOf("limits are set for each tier"), ["Limit 1 is 10.", "The numbat limit is 20.", "Limit 3 is 30."], index)
    models.refuses = (text) => text.includes("numbat")

    const notes = await embedBatch({ ...bench, models })
    await queueAllUnembedded({ ...bench, models })
    const chunks = await embedBatch({ ...bench, models })
    const last = await embedBatch({ ...bench, models })

    expect(notes).toEqual({ embedded: 2, more: false, retryAt: null })
    expect(chunks).toEqual({ embedded: 1, more: false, retryAt: null })
    expect(last).toEqual(NOTHING_TO_DO)
    expect(countNoteVectors(bench.db, index)).toEqual({ embedded: 2, waiting: 0 })
    expect(bench.logger.records.find((record) => record.event === "embed_refused")?.fields).toEqual({
      model: "word-hash-1",
      notes: 1,
      failure: "bad_request",
      status: 400
    })
  })

  test("of a reading stored while no index was in use are queued by the pass over everything with no vector", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    readAs(bench.db, chunkOf("keys are rotated every quarter"), ["Keys rotate quarterly.", "Ines rotates them."])

    const queuedNow = await queueAllUnembedded({ ...bench, models })

    expect(queuedNow).toBe(3)
    expect(countNoteVectors(bench.db, wordIndex(bench.db))).toEqual({ embedded: 0, waiting: 2 })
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

  test("queues nothing of an item deleted since, whose chunk went with the deletion and whose unit is still to be cut again", async () => {
    const bench = openVectorBench()
    append(bench, [PLAN, KEYS])
    // Cut with no embedding model in use: neither chunk waits for a vector yet.
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    append(bench, [removal("tombstone", KEYS, at(5))])

    expect(await queueAllUnembedded({ ...bench, models: new WordModels() })).toBe(1)
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Launch plan"])
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Launch plan")])
  })

  test("queues no comment's chunk that is titled after an item deleted since, nor the comment that went with it, and queues a later version once it is cut and names nothing", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    append(bench, [QUORUM, NOTE])
    // Cut with no embedding model in use, before the deletion and after it: no cut queues a chunk here.
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    append(bench, [removal("tombstone", QUORUM, at(5))])

    const titledAfterIt = await queueAllUnembedded({ ...bench, models })
    const waiting = queued(bench.db)
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    const wentWithIt = { queued: await queueAllUnembedded({ ...bench, models }), chunks: storedChunks(bench.db).length }
    append(bench, [EDITED])
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    const namingNothing = await queueAllUnembedded({ ...bench, models })

    expect([titledAfterIt, waiting]).toEqual([0, []])
    expect(wentWithIt).toEqual({ queued: 0, chunks: 0 })
    expect(namingNothing).toBe(1)
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["Comment"])
    expect(queued(bench.db).map((row) => row.chunkRowid)).toEqual([rowOf(bench, "Comment")])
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
