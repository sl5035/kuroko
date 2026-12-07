import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { searchVectors } from "../../src/index/vectors"
import { KurokoError } from "../../src/platform/errors"
import {
  BARE_COMMENT_TITLE,
  correctVectorTimes,
  countVectors,
  deleteAccountRows,
  deleteChunksFrom,
  dueEmbeddings,
  ensureVectorIndex,
  findVectorIndex,
  hasVectors,
  nextEmbeddingAt,
  openDatabase,
  otherIndexes,
  postponeEmbeddings,
  queueUnembedded,
  queueUnit,
  removeIndexPart,
  removeOrphanVectors,
  setAccountStatus,
  signBits,
  timeKey,
  vectorBytes,
  writeChunk,
  writeHead,
  writeVectors,
  type ChunkRow,
  type Db,
  type ObjectHead,
  type VectorIndex
} from "../../src/store"
import {
  chunkOf,
  embedded,
  embeddings,
  fullVectorRows,
  openVectorBench,
  queued,
  rowidOf,
  storedVectors,
  WORD_MODEL,
  wordIndex,
  wordVector
} from "../index/support"
import { ACCOUNT, at, connect, OTHER_ACCOUNT, type Bench } from "../ingest/support"
import { closing, planOf } from "./support"

const OTHER_MODEL = { model: "word-hash-2", dimensions: 64 }
const START_KEY = "20261010090000000"
const KEYS = chunkOf("keys are rotated every quarter")
const LUNCH = chunkOf("lunch is pizza on friday")
const ROLLOUT = chunkOf("rollout starts on monday")

/** The same database opened anew, with the vector extension or, given null, without it. */
function reopened(bench: Bench, vecExtensionPath?: null): Db {
  bench.db.close()
  return closing(openDatabase({ file: bench.db.file, vecExtensionPath, logger: bench.logger }))
}

/** The tables whose names begin as the index's does: its own two, and those the vector extension keeps for them. */
function tablesOf(db: Db, name: string): string[] {
  return db
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\' ORDER BY name",
      `${name.replaceAll("_", "\\_")}%`
    )
    .map((table) => table.name)
}

/** Stores chunks and queues each for the index, a minute apart, the first at the start. */
function queueAll(db: Db, index: VectorIndex, chunks: ReturnType<typeof chunkOf>[]): void {
  chunks.forEach((chunk, minute) => {
    writeChunk(db, chunk)
    queueUnit(db, index, chunk, at(minute))
  })
}

/** The chunk as cut from the newest version of each of these objects of its account and source. */
function cutFrom(chunk: ChunkRow, objectIds: string[]): ChunkRow {
  return { ...chunk, spans: objectIds.map((objectId, position) => ({ objectId, eventSeq: 1, start: position, end: position + 1 })) }
}

/**
 * Stores what the newest version of an object is: of the account and the source of the chunks `chunkOf` makes, made on nothing and
 * the first event of the log, unless told otherwise.
 */
function head(
  db: Db,
  objectId: string,
  op: "upsert" | "tombstone" | "absent",
  of: Partial<Pick<ObjectHead, "accountId" | "source" | "parentId" | "latestSeq">> = {}
): void {
  const placed = { createdAt: at(0), parentId: null, containerId: null, key: null, stream: null }
  const version = { kind: "document", latestSeq: 1, op, occurredAt: at(5), sourceVersion: at(5) }
  writeHead(db, { accountId: ACCOUNT, source: "gdrive", objectId, ...version, ...placed, ...of })
}

// How the engine finds the newest version of one object a chunk was cut from, and the indexes that only narrow to its account.
const HEAD_BY_ID = "SEARCH h USING INDEX sqlite_autoindex_object_head_1 (account_id=? AND source=? AND object_id=?)"
const HEADS_WALKED = /SCAN h|object_head_(container|parent|key)/
// Three chunks as cut from objects, the second of them from two.
const CUT = [cutFrom(KEYS, ["doc-keys"]), cutFrom(LUNCH, ["doc-lunch", "doc-menu"]), cutFrom(ROLLOUT, ["doc-rollout"])]

/** Stores a live newest version for each object those three chunks were cut from. */
function allLive(db: Db): void {
  for (const objectId of ["doc-keys", "doc-lunch", "doc-menu", "doc-rollout"]) head(db, objectId, "upsert")
}

// A thread of two chunks, each cut from a message of its own; another thread; and one of the first's key under another account and source.
const THREAD = { unitKey: "thread:m-1", unitKind: "thread" }
const OPENING = cutFrom(chunkOf("opening names the plan", { id: "opening", ...THREAD }), ["m-1"])
const REPLIES = cutFrom(chunkOf("replies agree with it", { id: "replies", ...THREAD, ordinal: 1 }), ["m-2"])
const ANOTHER = cutFrom(chunkOf("another thread entirely", { id: "another", ...THREAD, unitKey: "thread:m-5" }), ["m-5"])
const ELSEWHERE = cutFrom(chunkOf("elsewhere a thread goes on", { id: "elsewhere", ...THREAD, accountId: OTHER_ACCOUNT }), ["m-7"])
const ASIDE = cutFrom(chunkOf("aside in the tracker", { id: "aside", ...THREAD, source: "linear" }), ["m-8"])
// A stretch of a channel in two chunks, each cut from a message of its own: its title names the channel and a time, and no message.
const STRETCH = { unitKey: "window:C-launch:2026-10-10T09:00:00.000Z", unitKind: "window" }
const EARLY = cutFrom(chunkOf("early talk of lunch", { id: "early", ...STRETCH }), ["m-3"])
const LATE = cutFrom(chunkOf("late talk of dinner", { id: "late", ...STRETCH, ordinal: 1 }), ["m-4"])
const MESSAGE_CHUNKS = [OPENING, REPLIES, EARLY, LATE, ANOTHER, ELSEWHERE, ASIDE]
// Two comments on one issue: the title of the first's chunk names the issue, as no span of it does, and the second's names nothing.
const COMMENT = { unitKind: "comment", title: "Comment on OPS-7 Quorum" }
const NAMING = cutFrom(chunkOf("staging keys are done", { id: "naming", unitKey: "object:c-1", ...COMMENT }), ["c-1"])
const BARE = cutFrom(chunkOf("prod keys are next", { id: "bare", unitKey: "object:c-2", ...COMMENT, title: BARE_COMMENT_TITLE }), ["c-2"])
// A comment of the same id on an issue of the same id, under another account.
const NAMING_ELSEWHERE = { ...NAMING, id: "naming-elsewhere", accountId: OTHER_ACCOUNT }
const COMMENTS = [NAMING, BARE, NAMING_ELSEWHERE]
// How the engine finds a thread's other chunks and what a comment was made on, and what would show that it walked more than those.
const UNIT_BY_KEY = "SEARCH u USING INDEX sqlite_autoindex_chunk_2 (account_id=? AND source=? AND unit_key=?)"
const COMMENTED_ON_BY_ID = "SEARCH p USING INDEX sqlite_autoindex_object_head_1 (account_id=? AND source=? AND object_id=?)"
const UNITS_OR_PARENTS_WALKED = /SCAN [up]\b|chunk_source_ts/

/** Stores a live newest version for each message those threads and that stretch were cut from, under its chunk's account and source. */
function messagesLive(db: Db): void {
  for (const objectId of ["m-1", "m-2", "m-3", "m-4", "m-5"]) head(db, objectId, "upsert")
  head(db, "m-7", "upsert", { accountId: OTHER_ACCOUNT })
  head(db, "m-8", "upsert", { source: "linear" })
}

/** Stores a live newest version for the issue and for each comment on it, under both accounts. */
function commentsLive(db: Db): void {
  for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
    head(db, "i-1", "upsert", { accountId })
    for (const objectId of ["c-1", "c-2"]) head(db, objectId, "upsert", { accountId, parentId: "i-1" })
  }
}

/** The rows of the chunks with these ids, in their order. */
function rowsOf(db: Db, ...chunkIds: string[]): number[] {
  return chunkIds.map((chunkId) => rowidOf(db, chunkId))
}

/** Takes an index away, at most so many rows to a part, and returns how many parts that took. */
function removeIndex(db: Db, index: VectorIndex, rows: number): number {
  for (let parts = 1; parts <= 100; parts++) if (removeIndexPart(db, index, rows)) return parts
  throw new Error(`the index ${index.name} was not gone after a hundred parts`)
}

/** The ids of the chunks whose vectors lie nearest the text's, nearest first. */
function nearest(db: Db, index: VectorIndex, text: string): string[] {
  return searchVectors(db, index, wordVector(text, index.dimensions), { limit: 10 }).map((hit) => hit.chunkId)
}

describe("ensureVectorIndex", () => {
  test("makes an index's two tables and lists it under a name made of its model and size", () => {
    const { db } = openVectorBench()

    const index = ensureVectorIndex(db, WORD_MODEL, at(3))

    expect(index).toEqual({ name: "vec_word_hash_1_256", model: "word-hash-1", dimensions: 256 })
    expect(db.all("SELECT * FROM vector_index")).toEqual([
      { name: "vec_word_hash_1_256", model: "word-hash-1", dimensions: 256, created_at: at(3) }
    ])
    expect(tablesOf(db, "vec_word_hash_1_256")).toEqual(expect.arrayContaining(["vec_word_hash_1_256", "vec_word_hash_1_256_full"]))
  })

  test("gives the index it made when asked again, and makes another for another model or another size", () => {
    const { db } = openVectorBench()
    const first = ensureVectorIndex(db, WORD_MODEL, at(0))

    const again = ensureVectorIndex(db, WORD_MODEL, at(9))
    const otherSize = ensureVectorIndex(db, { ...WORD_MODEL, dimensions: 64 }, at(1))
    const otherModel = ensureVectorIndex(db, OTHER_MODEL, at(2))

    expect(again).toEqual(first)
    expect([otherSize?.name, otherModel?.name]).toEqual(["vec_word_hash_1_64", "vec_word_hash_2_64"])
    expect(db.all("SELECT name, created_at FROM vector_index ORDER BY created_at")).toEqual([
      { name: "vec_word_hash_1_256", created_at: at(0) },
      { name: "vec_word_hash_1_64", created_at: at(1) },
      { name: "vec_word_hash_2_64", created_at: at(2) }
    ])
  })

  test("names its tables by the letters and digits of the model's name alone", () => {
    const { db } = openVectorBench()

    const index = ensureVectorIndex(db, { model: "Text-Embedding.3:small/v2", dimensions: 64 }, at(0))

    expect(index).toEqual({ name: "vec_text_embedding_3_small_v2_64", model: "Text-Embedding.3:small/v2", dimensions: 64 })
    expect(findVectorIndex(db, { model: "Text-Embedding.3:small/v2", dimensions: 64 })).toEqual(index)
  })

  test("gives a model whose name reads in a table's name as another model's does an index of its own, under a name no index has", () => {
    const { db } = openVectorBench()
    const plain = ensureVectorIndex(db, { model: "text-embedding-3-small", dimensions: 64 }, at(0))

    const capitals = ensureVectorIndex(db, { model: "Text-Embedding-3-Small", dimensions: 64 }, at(1))
    const dots = ensureVectorIndex(db, { model: "text.embedding.3.small", dimensions: 64 }, at(2))

    expect(plain?.name).toBe("vec_text_embedding_3_small_64")
    expect([capitals, dots]).toEqual([
      { name: "vec_text_embedding_3_small_64_2", model: "Text-Embedding-3-Small", dimensions: 64 },
      { name: "vec_text_embedding_3_small_64_3", model: "text.embedding.3.small", dimensions: 64 }
    ])
    expect(ensureVectorIndex(db, { model: "Text-Embedding-3-Small", dimensions: 64 }, at(3))).toEqual(capitals)
    expect(findVectorIndex(db, { model: "text-embedding-3-small", dimensions: 64 })).toEqual(plain)
    expect(db.all("SELECT name FROM vector_index ORDER BY created_at")).toHaveLength(3)
  })

  test("keeps the vectors of two such models apart", () => {
    const { db } = openVectorBench()
    const plain = wordIndex(db, { model: "word-hash-1", dimensions: 64 })
    const capitals = wordIndex(db, { model: "Word-Hash-1", dimensions: 64 })

    embedded(db, plain, KEYS)
    embedded(db, capitals, LUNCH)

    expect([nearest(db, plain, "keys"), nearest(db, capitals, "keys")]).toEqual([["keys"], ["lunch"]])
  })

  test("passes over a numbered name that another model's own name already reads as", () => {
    const { db } = openVectorBench()
    const numbered = ensureVectorIndex(db, { model: "word-hash-64", dimensions: 2 }, at(0))
    const plain = ensureVectorIndex(db, { model: "word-hash", dimensions: 64 }, at(1))

    const capitals = ensureVectorIndex(db, { model: "Word-Hash", dimensions: 64 }, at(2))

    expect([numbered?.name, plain?.name, capitals?.name]).toEqual(["vec_word_hash_64_2", "vec_word_hash_64", "vec_word_hash_64_3"])
  })

  test("takes a size that is no multiple of eight", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db, { model: "word-hash-odd", dimensions: 12 })

    embedded(db, index, KEYS)
    embedded(db, index, LUNCH)

    expect(nearest(db, index, "which keys are rotated")).toEqual(["keys", "lunch"])
  })

  test.each([0, -8, 1.5, Number.NaN])("refuses the size %s, and makes nothing", (dimensions) => {
    const { db } = openVectorBench()

    expect(() => ensureVectorIndex(db, { model: "word-hash-1", dimensions }, at(0))).toThrow(KurokoError)
    expect(db.all("SELECT * FROM vector_index")).toEqual([])
  })

  test("without the vector extension gives undefined and makes nothing", () => {
    const { db } = openVectorBench({ vecExtensionPath: null })

    expect(ensureVectorIndex(db, WORD_MODEL, at(0))).toBeUndefined()
    expect(db.all("SELECT * FROM vector_index")).toEqual([])
    expect(tablesOf(db, "vec_word_hash_1_256")).toEqual([])
  })
})

describe("findVectorIndex", () => {
  test("gives the index of a model and size, or undefined when none was made for them", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)

    expect(findVectorIndex(db, WORD_MODEL)).toEqual(index)
    expect(findVectorIndex(db, { ...WORD_MODEL, dimensions: 64 })).toBeUndefined()
    expect(findVectorIndex(db, OTHER_MODEL)).toBeUndefined()
  })

  test("still names an index when the database is opened without the vector extension", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)

    expect(findVectorIndex(reopened(bench, null), WORD_MODEL)).toEqual(index)
  })
})

describe("queueUnit", () => {
  test("queues each chunk of the unit, due at once, under the hash of its text", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const first = chunkOf("the plan has two steps", { id: "plan-0", unitKey: "doc:plan" })
    const second = chunkOf("the second step is the rollout", { id: "plan-1", unitKey: "doc:plan", ordinal: 1 })
    for (const chunk of [first, second, LUNCH]) writeChunk(db, chunk)

    queueUnit(db, index, first, at(2))

    expect(queued(db)).toEqual([
      { chunkRowid: rowidOf(db, "plan-0"), indexName: index.name, textHash: first.textHash, attempts: 0, nextAt: at(2), lastError: null },
      { chunkRowid: rowidOf(db, "plan-1"), indexName: index.name, textHash: second.textHash, attempts: 0, nextAt: at(2), lastError: null }
    ])
  })

  test("leaves out a chunk whose vector the index holds, and queues it for an index that holds none", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    embedded(db, index, KEYS)

    queueUnit(db, index, KEYS, at(1))
    queueUnit(db, other, KEYS, at(1))

    expect(queued(db)).toMatchObject([{ chunkRowid: rowidOf(db, "keys"), indexName: other.name }])
  })

  test("leaves a chunk that already waits with this text in its place, with the failures it has had", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [KEYS])
    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "keys"), nextAt: at(30) }], "unavailable")
    const before = queued(db)

    queueUnit(db, index, KEYS, at(5))

    expect(before).toMatchObject([{ attempts: 1, nextAt: at(30), lastError: "unavailable" }])
    expect(queued(db)).toEqual(before)
  })

  test("has a chunk that waits with another text wait anew for this one, due at once and with no failure to its name", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [KEYS])
    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "keys"), nextAt: at(30) }], "unavailable")
    const edited = chunkOf("keys are rotated every month", { id: "keys" })
    writeChunk(db, edited)

    queueUnit(db, index, edited, at(5))

    expect(queued(db)).toEqual([
      { chunkRowid: rowidOf(db, "keys"), indexName: index.name, textHash: edited.textHash, attempts: 0, nextAt: at(5), lastError: null }
    ])
  })
})

describe("queueUnembedded", () => {
  test("queues the chunks without a vector a page at a time, and says where it stopped", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    embedded(db, index, KEYS)
    for (const chunk of [LUNCH, ROLLOUT, chunkOf("retro notes from the launch")]) writeChunk(db, chunk)

    const first = queueUnembedded(db, index, { afterRowid: 0, limit: 2 }, at(1))
    const second = queueUnembedded(db, index, { afterRowid: first?.lastRowid ?? -1, limit: 2 }, at(2))
    const third = queueUnembedded(db, index, { afterRowid: second?.lastRowid ?? -1, limit: 2 }, at(3))

    expect([first, second, third]).toEqual([
      { queued: 1, lastRowid: rowidOf(db, "lunch") },
      { queued: 2, lastRowid: rowidOf(db, "retro") },
      undefined
    ])
    expect(queued(db).map(({ chunkRowid, nextAt }) => ({ chunkRowid, nextAt }))).toEqual([
      { chunkRowid: rowidOf(db, "lunch"), nextAt: at(1) },
      { chunkRowid: rowidOf(db, "rollout"), nextAt: at(2) },
      { chunkRowid: rowidOf(db, "retro"), nextAt: at(2) }
    ])
  })

  test("leaves a chunk that already waits as it is, and queues none of an account that is being removed", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    queueAll(db, index, [KEYS])
    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "keys"), nextAt: at(30) }], "timeout")
    writeChunk(db, chunkOf("lunch is pizza on friday", { accountId: OTHER_ACCOUNT }))
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")
    const before = queued(db)

    expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(5))).toEqual({ queued: 0, lastRowid: rowidOf(db, "lunch") })
    expect(queued(db)).toEqual(before)
  })

  test.each(["tombstone", "absent"] as const)("queues none that was cut from an object whose newest version is now %s", (op) => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    for (const chunk of CUT) writeChunk(db, chunk)
    allLive(db)
    head(db, "doc-menu", op)
    // An object of the same id under another account, or under another source, is another object.
    head(db, "doc-keys", op, { accountId: OTHER_ACCOUNT })
    head(db, "doc-rollout", op, { source: "linear" })

    expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(5))).toEqual({ queued: 2, lastRowid: rowidOf(db, "rollout") })
    expect(queued(db).map((row) => row.chunkRowid)).toEqual([rowidOf(db, "keys"), rowidOf(db, "rollout")])
  })

  // The store is never analyzed: left to join, the engine walks every newest version of the account once for each chunk.
  test("finds the newest version of each object a chunk was cut from by its id, and walks no other", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    for (const chunk of CUT) writeChunk(db, chunk)
    allLive(db)

    const plan = planOf(db, (noting) => queueUnembedded(noting, index, { afterRowid: 0, limit: 10 }, at(5)))

    expect(plan).toContain(HEAD_BY_ID)
    expect(plan).not.toMatch(HEADS_WALKED)
  })

  // Every chunk of a thread opens with the thread's first message: its title can hold the words of an object another chunk was cut from.
  test.each(["tombstone", "absent"] as const)(
    "queues no chunk of a thread once the newest version of a message any of them was cut from is %s",
    (op) => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      for (const chunk of [cutFrom(KEYS, ["doc-keys"]), ...MESSAGE_CHUNKS]) writeChunk(db, chunk)
      head(db, "doc-keys", "upsert")
      messagesLive(db)
      for (const objectId of ["m-2", "m-3"]) head(db, objectId, op)
      // A thread of the same key under another account or source is another thread, and a message of the same id there another message.
      head(db, "m-2", op, { accountId: OTHER_ACCOUNT })
      head(db, "m-2", op, { source: "linear" })

      expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(5))).toEqual({ queued: 5, lastRowid: rowidOf(db, "aside") })
      // Of no other unit: the stretch of a channel loses only the chunk that was cut from the removed message.
      expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, "keys", "late", "another", "elsewhere", "aside"))
    }
  )

  test.each(["tombstone", "absent"] as const)(
    "queues no chunk of a comment once the newest version of what the comment was made on is %s, unless its title names nothing",
    (op) => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      for (const chunk of COMMENTS) writeChunk(db, chunk)
      commentsLive(db)
      head(db, "i-1", op)

      expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(5))).toEqual({
        queued: 2,
        lastRowid: rowidOf(db, "naming-elsewhere")
      })
      expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, "bare", "naming-elsewhere"))
    }
  )

  // The newest version of a comment says what the comment was made on now: of a title cut from an older one, nothing says what it names.
  test("queues no comment's chunk that names something once the comment has a newer version, and any other chunk of an older version", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    for (const chunk of [...COMMENTS, cutFrom(KEYS, ["doc-keys"])]) writeChunk(db, chunk)
    commentsLive(db)
    head(db, "i-2", "upsert")
    for (const objectId of ["c-1", "c-2"]) head(db, objectId, "upsert", { parentId: "i-2", latestSeq: 2 })
    head(db, "doc-keys", "upsert", { latestSeq: 2 })

    expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(5))).toEqual({ queued: 3, lastRowid: rowidOf(db, "keys") })
    expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, "bare", "naming-elsewhere", "keys"))
  })

  test("finds the other chunks of a thread by the thread's key and what a comment was made on by its id, and walks no other", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    for (const chunk of [...MESSAGE_CHUNKS, ...COMMENTS]) writeChunk(db, chunk)
    messagesLive(db)
    commentsLive(db)

    const plan = planOf(db, (noting) => queueUnembedded(noting, index, { afterRowid: 0, limit: 10 }, at(5)))

    expect(plan).toContain(UNIT_BY_KEY)
    expect(plan).toContain(COMMENTED_ON_BY_ID)
    expect(plan).not.toMatch(UNITS_OR_PARENTS_WALKED)
    expect(plan).not.toMatch(HEADS_WALKED)
  })

  test("queues a chunk again whose vector is of a text it no longer has", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    embedded(bench.db, index, KEYS)
    const db = reopened(bench, null)
    // Written straight into the row, as nothing in the store would: the note of the vector is left naming the old text.
    db.run("UPDATE chunk SET text_hash = 'another-text-hash' WHERE id = 'keys'")

    expect(queueUnembedded(db, index, { afterRowid: 0, limit: 10 }, at(1))).toMatchObject({ queued: 1 })
    expect(queued(db)).toMatchObject([{ textHash: "another-text-hash" }])
  })
})

describe("dueEmbeddings", () => {
  test("gives the chunks in the order they were queued, each with what it is embedded from, and no more than the limit", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [ROLLOUT, KEYS, LUNCH])

    expect(dueEmbeddings(db, index, { now: at(10), limit: 2 })).toEqual([
      { chunkRowid: rowidOf(db, "rollout"), textHash: ROLLOUT.textHash, attempts: 0, title: "rollout", text: ROLLOUT.text },
      { chunkRowid: rowidOf(db, "keys"), textHash: KEYS.textHash, attempts: 0, title: "keys", text: KEYS.text }
    ])
    expect(dueEmbeddings(db, index, { now: at(10), limit: 64 })).toHaveLength(3)
    expect(queued(db)).toHaveLength(3)
  })

  test("gives the chunks of its own index only", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    queueAll(db, index, [KEYS])
    queueAll(db, other, [LUNCH])

    expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)).toEqual(["keys"])
    expect(dueEmbeddings(db, other, { now: at(10), limit: 64 }).map((chunk) => chunk.title)).toEqual(["lunch"])
  })

  test("gives none while any chunk of the index is put off, and all of them once that time has come", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    queueAll(db, index, [KEYS, LUNCH, ROLLOUT])
    queueAll(db, other, [KEYS])
    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "lunch"), nextAt: at(30) }], "rate_limited")

    expect(dueEmbeddings(db, index, { now: at(29, 59), limit: 64 })).toEqual([])
    // The other index's provider has not failed: its queue is taken from as before.
    expect(dueEmbeddings(db, other, { now: at(29, 59), limit: 64 })).toHaveLength(1)
    expect(dueEmbeddings(db, index, { now: at(30), limit: 64 }).map(({ title, attempts }) => ({ title, attempts }))).toEqual([
      { title: "keys", attempts: 0 },
      { title: "rollout", attempts: 0 },
      { title: "lunch", attempts: 1 }
    ])
  })

  test("takes the chunks of an account that is being removed off the queue instead of giving them", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    queueAll(db, index, [KEYS, chunkOf("lunch is pizza on friday", { accountId: OTHER_ACCOUNT }), ROLLOUT])
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)).toEqual(["keys", "rollout"])
    expect(queued(db).map((row) => row.chunkRowid)).toEqual([rowidOf(db, "keys"), rowidOf(db, "rollout")])
  })

  // Such a chunk still holds the object's words until its unit is cut again: they are sent to no model meanwhile.
  test.each(["tombstone", "absent"] as const)(
    "takes a chunk off the queue instead of giving it once the newest version of an object it was cut from is %s",
    (op) => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      queueAll(db, index, CUT)
      allLive(db)
      const before = dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)
      head(db, "doc-menu", op)
      // An object of the same id under another account, or under another source, is another object.
      head(db, "doc-keys", op, { accountId: OTHER_ACCOUNT })
      head(db, "doc-rollout", op, { source: "linear" })

      expect(before).toEqual(["keys", "lunch", "rollout"])
      expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)).toEqual(["keys", "rollout"])
      expect(queued(db).map((row) => row.chunkRowid)).toEqual([rowidOf(db, "keys"), rowidOf(db, "rollout")])
    }
  )

  test("finds the newest version of each object a chunk was cut from by its id, and walks no other", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, CUT)
    allLive(db)

    const plan = planOf(db, (noting) => dueEmbeddings(noting, index, { now: at(10), limit: 64 }))

    expect(plan).toContain(HEAD_BY_ID)
    expect(plan).not.toMatch(HEADS_WALKED)
  })

  // Every chunk of a thread opens with the thread's first message: its title can hold the words of an object another chunk was cut from.
  test.each(["tombstone", "absent"] as const)(
    "takes every chunk of a thread off the queue once the newest version of a message any of them was cut from is %s",
    (op) => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      queueAll(db, index, [cutFrom(KEYS, ["doc-keys"]), ...MESSAGE_CHUNKS])
      head(db, "doc-keys", "upsert")
      messagesLive(db)
      const before = dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)
      for (const objectId of ["m-2", "m-3"]) head(db, objectId, op)
      // A thread of the same key under another account or source is another thread, and a message of the same id there another message.
      head(db, "m-2", op, { accountId: OTHER_ACCOUNT })
      head(db, "m-2", op, { source: "linear" })

      expect(before).toEqual(["keys", "opening", "replies", "early", "late", "another", "elsewhere", "aside"])
      // Of no other unit: the stretch of a channel loses only the chunk that was cut from the removed message.
      const left = ["keys", "late", "another", "elsewhere", "aside"]
      expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.title)).toEqual(left)
      expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, ...left))
    }
  )

  test.each(["tombstone", "absent"] as const)(
    "takes a comment's chunk off the queue once the newest version of what the comment was made on is %s, unless its title names nothing",
    (op) => {
      const { db } = openVectorBench()
      const index = wordIndex(db)
      connect(db, OTHER_ACCOUNT)
      queueAll(db, index, COMMENTS)
      commentsLive(db)
      const before = dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.chunkRowid)
      head(db, "i-1", op)

      expect(before).toEqual(rowsOf(db, "naming", "bare", "naming-elsewhere"))
      expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.chunkRowid)).toEqual(
        rowsOf(db, "bare", "naming-elsewhere")
      )
      expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, "bare", "naming-elsewhere"))
    }
  )

  // The newest version of a comment says what the comment was made on now: of a title cut from an older one, nothing says what it names.
  test("takes a comment's chunk that names something off the queue once the comment has a newer version, and no other chunk of an older one", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    queueAll(db, index, [...COMMENTS, cutFrom(KEYS, ["doc-keys"])])
    commentsLive(db)
    head(db, "i-2", "upsert")
    for (const objectId of ["c-1", "c-2"]) head(db, objectId, "upsert", { parentId: "i-2", latestSeq: 2 })
    head(db, "doc-keys", "upsert", { latestSeq: 2 })

    expect(dueEmbeddings(db, index, { now: at(10), limit: 64 }).map((chunk) => chunk.chunkRowid)).toEqual(
      rowsOf(db, "bare", "naming-elsewhere", "keys")
    )
    expect(queued(db).map((row) => row.chunkRowid)).toEqual(rowsOf(db, "bare", "naming-elsewhere", "keys"))
  })

  test("finds the other chunks of a thread by the thread's key and what a comment was made on by its id, and walks no other", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    queueAll(db, index, [...MESSAGE_CHUNKS, ...COMMENTS])
    messagesLive(db)
    commentsLive(db)

    const plan = planOf(db, (noting) => dueEmbeddings(noting, index, { now: at(10), limit: 64 }))

    expect(plan).toContain(UNIT_BY_KEY)
    expect(plan).toContain(COMMENTED_ON_BY_ID)
    expect(plan).not.toMatch(UNITS_OR_PARENTS_WALKED)
    expect(plan).not.toMatch(HEADS_WALKED)
  })

  test("gives the hash of the text a chunk has now, whatever its row in the queue still names", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [KEYS])
    const edited = chunkOf("keys are rotated every month", { id: "keys" })
    writeChunk(db, edited)

    expect(dueEmbeddings(db, index, { now: at(10), limit: 64 })).toMatchObject([{ textHash: edited.textHash, text: edited.text }])
    expect(queued(db)).toMatchObject([{ textHash: KEYS.textHash }])
  })
})

describe("nextEmbeddingAt", () => {
  test("is undefined for an empty queue, the time of the last chunk queued while all are due, and later while one is put off", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const empty = nextEmbeddingAt(db, index)
    queueAll(db, index, [KEYS, LUNCH])
    const due = nextEmbeddingAt(db, index)

    postponeEmbeddings(db, index, [{ chunkRowid: rowidOf(db, "keys"), nextAt: at(30) }], "unavailable")

    expect([empty, due, nextEmbeddingAt(db, index)]).toEqual([undefined, at(1), at(30)])
    expect(nextEmbeddingAt(db, wordIndex(db, OTHER_MODEL))).toBeUndefined()
  })
})

describe("postponeEmbeddings", () => {
  test("counts a failure for each chunk, puts it off until its own time and keeps a code for what went wrong", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [KEYS, LUNCH, ROLLOUT])
    const [keys, lunch] = [rowidOf(db, "keys"), rowidOf(db, "lunch")]

    postponeEmbeddings(
      db,
      index,
      [
        { chunkRowid: keys, nextAt: at(30) },
        { chunkRowid: lunch, nextAt: at(31) }
      ],
      "unavailable"
    )
    postponeEmbeddings(db, index, [{ chunkRowid: keys, nextAt: at(45) }], "rate_limited")

    expect(queued(db).map(({ attempts, nextAt, lastError }) => ({ attempts, nextAt, lastError }))).toEqual([
      { attempts: 2, nextAt: at(45), lastError: "rate_limited" },
      { attempts: 1, nextAt: at(31), lastError: "unavailable" },
      { attempts: 0, nextAt: at(2), lastError: null }
    ])
  })
})

describe("writeVectors", () => {
  test("stores each chunk's vector with its source and time, notes it, and takes the chunk off the queue", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const ticket = chunkOf("billing migration is due in november", { id: "ticket", source: "linear", ts: at(90) })
    queueAll(db, index, [KEYS, ticket, LUNCH])
    const [keys, ticketRow] = [rowidOf(db, "keys"), rowidOf(db, "ticket")]

    const written = writeVectors(
      db,
      index,
      [
        { chunkRowid: keys, textHash: KEYS.textHash, vector: wordVector(KEYS.text) },
        { chunkRowid: ticketRow, textHash: ticket.textHash, vector: wordVector(ticket.text) }
      ],
      at(7)
    )

    expect(written).toBe(2)
    expect(storedVectors(db, index)).toEqual([
      { rowid: keys, source: "gdrive", ts: START_KEY },
      { rowid: ticketRow, source: "linear", ts: "20261010103000000" }
    ])
    expect(fullVectorRows(db, index)).toEqual([keys, ticketRow])
    expect(embeddings(db)).toEqual([
      { chunkRowid: keys, indexName: index.name, textHash: KEYS.textHash, embeddedAt: at(7) },
      { chunkRowid: ticketRow, indexName: index.name, textHash: ticket.textHash, embeddedAt: at(7) }
    ])
    expect(queued(db).map((row) => row.chunkRowid)).toEqual([rowidOf(db, "lunch")])
    expect(nearest(db, index, "when is the billing migration due")).toEqual(["ticket", "keys"])
  })

  test("gives no vector to a chunk whose text changed since it was taken, that is gone, or whose account is being removed", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    connect(db, OTHER_ACCOUNT)
    const leaving = chunkOf("retro notes from the launch", { accountId: OTHER_ACCOUNT })
    queueAll(db, index, [KEYS, LUNCH, ROLLOUT, leaving])
    const taken = dueEmbeddings(db, index, { now: at(10), limit: 64 })
    const edited = chunkOf("keys are rotated every month", { id: "keys" })
    writeChunk(db, edited)
    queueUnit(db, index, edited, at(11))
    deleteChunksFrom(db, LUNCH, 0)
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    const written = writeVectors(
      db,
      index,
      taken.map(({ chunkRowid, textHash, text }) => ({ chunkRowid, textHash, vector: wordVector(text) })),
      at(12)
    )

    expect(written).toBe(1)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([rowidOf(db, "rollout")])
    expect(embeddings(db).map((row) => row.chunkRowid)).toEqual([rowidOf(db, "rollout")])
    // The changed chunk waits for a vector of its new text, and the one on its way out goes with its account.
    expect(queued(db).map(({ chunkRowid, textHash, nextAt }) => ({ chunkRowid, textHash, nextAt }))).toEqual([
      { chunkRowid: rowidOf(db, "keys"), textHash: edited.textHash, nextAt: at(11) },
      { chunkRowid: rowidOf(db, "retro"), textHash: leaving.textHash, nextAt: at(3) }
    ])
  })

  test("stores a batch whole or not at all: a vector of the wrong size leaves nothing of the ones before it", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    queueAll(db, index, [KEYS, LUNCH])
    const before = queued(db)
    const batch = [
      { chunkRowid: rowidOf(db, "keys"), textHash: KEYS.textHash, vector: wordVector(KEYS.text) },
      { chunkRowid: rowidOf(db, "lunch"), textHash: LUNCH.textHash, vector: wordVector(LUNCH.text, 64) }
    ]

    expect(() => writeVectors(db, index, batch, at(5))).toThrow(/dimension/i)

    expect(storedVectors(db, index)).toEqual([])
    expect(fullVectorRows(db, index)).toEqual([])
    expect(embeddings(db)).toEqual([])
    expect(queued(db)).toEqual(before)
  })

  test("replaces the row an earlier chunk left under the same row id when it went without the vector extension", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const left = embedded(bench.db, index, LUNCH)
    deleteChunksFrom(reopened(bench, null), LUNCH, 0)
    const db = reopened(bench)
    const before = storedVectors(db, index)

    const taken = embedded(db, index, chunkOf("keys are rotated every quarter", { source: "linear", ts: at(60) }))

    expect([before, taken]).toEqual([[{ rowid: left, source: "gdrive", ts: START_KEY }], left])
    expect(storedVectors(db, index)).toEqual([{ rowid: left, source: "linear", ts: "20261010100000000" }])
    expect(fullVectorRows(db, index)).toEqual([left])
    expect(nearest(db, index, "pizza for lunch on friday")).toEqual(["keys"])
  })

  test("without the vector extension stores nothing and leaves the queue as it is", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    queueAll(bench.db, index, [KEYS])
    const db = reopened(bench, null)
    const before = queued(db)

    const written = writeVectors(
      db,
      index,
      [{ chunkRowid: rowidOf(db, "keys"), textHash: KEYS.textHash, vector: wordVector(KEYS.text) }],
      at(5)
    )

    expect(written).toBe(0)
    expect(embeddings(db)).toEqual([])
    expect(queued(db)).toEqual(before)
  })
})

describe("a chunk that is written again", () => {
  test("with another text loses its vector in every index, and with it the note that it had one", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const kept = embedded(db, index, LUNCH)
    embedded(db, index, KEYS)
    embedded(db, other, KEYS)

    writeChunk(db, chunkOf("keys are rotated every month", { id: "keys" }))

    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([kept])
    expect(fullVectorRows(db, index)).toEqual([kept])
    expect([storedVectors(db, other), fullVectorRows(db, other)]).toEqual([[], []])
    expect(embeddings(db)).toMatchObject([{ chunkRowid: kept, indexName: index.name }])
    expect(nearest(db, index, "keys are rotated")).toEqual(["lunch"])
  })

  test("with the title and the text it had keeps its vector, which takes the chunk's new time", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const rowid = embedded(db, index, KEYS)
    const noted = embeddings(db)

    writeChunk(db, { ...KEYS, metaHash: "another-meta-hash", ts: at(45), url: "https://docs.example.test/keys" })

    expect(storedVectors(db, index)).toEqual([{ rowid, source: "gdrive", ts: "20261010094500000" }])
    expect(embeddings(db)).toEqual(noted)
    expect(searchVectors(db, index, wordVector(KEYS.text), { limit: 5, since: at(45) }).map((hit) => hit.chunkId)).toEqual(["keys"])
    expect(searchVectors(db, index, wordVector(KEYS.text), { limit: 5, until: at(44) })).toEqual([])
  })

  test("without the vector extension, loses the note of its vector when its text changed and keeps it when it did not", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const keys = embedded(bench.db, index, KEYS)
    const lunch = embedded(bench.db, index, LUNCH)
    const degraded = reopened(bench, null)

    writeChunk(degraded, chunkOf("keys are rotated every month", { id: "keys" }))
    writeChunk(degraded, { ...LUNCH, metaHash: "another-meta-hash", ts: at(45) })

    expect(embeddings(degraded).map((row) => row.chunkRowid)).toEqual([lunch])
    // The row the changed chunk leaves in the index is found by nothing, and goes once the extension is back.
    const db = reopened(bench)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([keys, lunch])
    expect(nearest(db, index, "keys are rotated every quarter")).toEqual(["lunch"])
    expect(removeOrphanVectors(db)).toBe(1)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([lunch])
  })
})

describe("a chunk that is deleted", () => {
  test("loses its vectors in every index", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const first = chunkOf("the plan has two steps", { id: "plan-0", unitKey: "doc:plan" })
    const second = chunkOf("the second step is the rollout", { id: "plan-1", unitKey: "doc:plan", ordinal: 1 })
    const kept = embedded(db, index, first)
    embedded(db, index, second)
    embedded(db, other, second)
    const lunch = embedded(db, index, LUNCH)

    expect(deleteChunksFrom(db, first, 1)).toBe(1)

    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([kept, lunch])
    expect(fullVectorRows(db, index)).toEqual([kept, lunch])
    expect([storedVectors(db, other), fullVectorRows(db, other)]).toEqual([[], []])
    expect(embeddings(db).map((row) => row.chunkRowid)).toEqual([kept, lunch])
  })

  test("keeps its vector when the transaction that deleted it is rolled back", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const rowid = embedded(db, index, KEYS)

    expect(() =>
      db.transaction(() => {
        deleteChunksFrom(db, KEYS, 0)
        throw new Error("the rest of the derivation failed")
      })
    ).toThrow("the rest of the derivation failed")

    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([rowid])
    expect(fullVectorRows(db, index)).toEqual([rowid])
    expect(nearest(db, index, "keys are rotated")).toEqual(["keys"])
  })

  test("is deleted without the vector extension too: what it leaves in the index is found by nothing, and can be removed later", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const keys = embedded(bench.db, index, KEYS)
    const lunch = embedded(bench.db, index, LUNCH)

    expect(deleteChunksFrom(reopened(bench, null), KEYS, 0)).toBe(1)

    const db = reopened(bench)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([keys, lunch])
    expect(nearest(db, index, "keys are rotated every quarter")).toEqual(["lunch"])
    expect(removeOrphanVectors(db)).toBe(1)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([lunch])
    expect(fullVectorRows(db, index)).toEqual([lunch])
  })
})

describe("the chunks a step of an account's removal deletes", () => {
  /** A bench in which three chunks of one account and one of another each have a vector in two indexes. */
  function twoAccounts() {
    const { db } = openVectorBench()
    connect(db, OTHER_ACCOUNT)
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const own = [KEYS, LUNCH, ROLLOUT].map((chunk) => embedded(db, index, chunk))
    const kept = embedded(db, index, chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT }))
    for (const chunk of [KEYS, chunkOf("herons are counted in spring", { accountId: OTHER_ACCOUNT })]) {
      queueUnit(db, other, chunk, at(0))
      writeVectors(db, other, [{ chunkRowid: rowidOf(db, chunk.id), textHash: chunk.textHash, vector: wordVector(chunk.text, 64) }], at(0))
    }
    return { db, index, other, own, kept }
  }

  test("lose their vectors in every index with them, and the chunks of every other account keep theirs", () => {
    const { db, index, other, own, kept } = twoAccounts()

    expect(deleteAccountRows(db, ACCOUNT, "chunk", { rows: 2 })).toBe(2)
    const afterAStep = { scanned: storedVectors(db, index).map((row) => row.rowid), whole: fullVectorRows(db, index) }
    expect(deleteAccountRows(db, ACCOUNT, "chunk", { rows: 8, bytes: 1_600 })).toBe(1)

    expect(afterAStep).toEqual({ scanned: [own[2], kept], whole: [own[2], kept] })
    expect([storedVectors(db, index).map((row) => row.rowid), fullVectorRows(db, index)]).toEqual([[kept], [kept]])
    expect([storedVectors(db, other).map((row) => row.rowid), fullVectorRows(db, other)]).toEqual([[kept], [kept]])
    expect(embeddings(db).map((row) => [row.indexName, row.chunkRowid])).toEqual([
      [index.name, kept],
      [other.name, kept]
    ])
    expect(nearest(db, index, "keys are rotated every quarter")).toEqual(["herons"])
    // Nothing is left for a later start to clear away.
    expect(removeOrphanVectors(db)).toBe(0)
  })

  test("keep their vectors when the step that deleted them is rolled back", () => {
    const { db, index, own, kept } = twoAccounts()

    expect(() =>
      db.transaction(() => {
        deleteAccountRows(db, ACCOUNT, "chunk", { rows: 8 })
        throw new Error("the rest of the step failed")
      })
    ).toThrow("the rest of the step failed")

    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([...own, kept])
    expect(fullVectorRows(db, index)).toEqual([...own, kept])
    expect(nearest(db, index, "keys are rotated every quarter")[0]).toBe("keys")
  })

  test("are deleted without the vector extension too, and what they leave in an index is cleared away at a later start", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const keys = embedded(bench.db, index, KEYS)

    expect(deleteAccountRows(reopened(bench, null), ACCOUNT, "chunk", { rows: 8 })).toBe(1)

    const db = reopened(bench)
    expect(storedVectors(db, index).map((row) => row.rowid)).toEqual([keys])
    expect(removeOrphanVectors(db)).toBe(1)
    expect([storedVectors(db, index), fullVectorRows(db, index)]).toEqual([[], []])
  })
})

describe("what a vector leaves on disk", () => {
  // No other vector here holds a run of these numbers, nor the bits of their signs.
  const TELLTALE = Float32Array.from({ length: WORD_MODEL.dimensions }, (_, n) => Math.sin(n * n + 1))
  const TRACES = [vectorBytes(TELLTALE).slice(0, 64), signBits(TELLTALE)]

  /** How many of the telltale vector's two traces, its numbers and its sign bits, the database file holds once all has reached it. */
  function tracesOnDisk(db: Db): number {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const file = fs.readFileSync(db.file)
    return TRACES.filter((trace) => file.includes(Buffer.from(trace))).length
  }

  /** A bench whose index holds a few vectors, one of them the telltale one, as the vector of the keys' chunk. */
  function withTelltale() {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    for (const chunk of [LUNCH, ROLLOUT, chunkOf("retro notes from the launch")]) embedded(bench.db, index, chunk)
    embedded(bench.db, index, KEYS, TELLTALE)
    return { ...bench, index }
  }

  test("nothing, once its chunk is deleted", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    deleteChunksFrom(db, KEYS, 0)

    expect(before).toBe(2)
    expect(tracesOnDisk(db)).toBe(0)
    expect(storedVectors(db, index)).toHaveLength(3)
  })

  test("nothing, once its chunk says something else", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    writeChunk(db, chunkOf("keys are rotated every month", { id: "keys" }))

    expect(before).toBe(2)
    expect(tracesOnDisk(db)).toBe(0)
    expect(storedVectors(db, index)).toHaveLength(3)
  })

  test("nothing, once its index is taken away", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)

    removeIndex(db, index, 3)

    expect(before).toBe(2)
    expect(tracesOnDisk(db)).toBe(0)
    expect(tablesOf(db, index.name)).toEqual([])
  })

  test("nothing, once another vector is stored for its chunk", () => {
    const { db, index } = withTelltale()
    const before = tracesOnDisk(db)
    const edited = chunkOf("keys are rotated every month", { id: "keys" })

    embedded(db, index, edited)

    expect(before).toBe(2)
    expect(tracesOnDisk(db)).toBe(0)
    expect(storedVectors(db, index)).toHaveLength(4)
  })
})

describe("removeOrphanVectors", () => {
  test("removes nothing where every vector has its chunk, and nothing without the vector extension", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const rowid = embedded(bench.db, index, KEYS)

    expect(removeOrphanVectors(bench.db)).toBe(0)
    expect(removeOrphanVectors(reopened(bench, null))).toBe(0)
    expect(storedVectors(reopened(bench), index).map((row) => row.rowid)).toEqual([rowid])
  })
})

describe("removeIndexPart", () => {
  test("takes the chunks that wait for the index, then its vectors with their notes, then its tables and its name, so many rows at a time", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const keys = embedded(db, index, KEYS)
    const lunch = embedded(db, index, LUNCH)
    const rollout = embedded(db, index, ROLLOUT)
    embedded(db, other, KEYS)
    queueAll(db, other, [LUNCH])
    queueAll(db, index, [chunkOf("retro notes from the launch"), chunkOf("plan the offsite"), chunkOf("budget for the quarter")])
    const others = [otherIndexes(db, index), otherIndexes(db, other)]
    const kept = { vectors: storedVectors(db, other), whole: fullVectorRows(db, other), counts: countVectors(db, other) }

    const afterEachPart = []
    while (afterEachPart.length < 10 && !removeIndexPart(db, index, 2)) {
      afterEachPart.push({
        ...countVectors(db, index),
        vectors: storedVectors(db, index).map((row) => row.rowid),
        whole: fullVectorRows(db, index)
      })
    }

    expect(others).toEqual([[other], [index]])
    expect(afterEachPart).toEqual([
      { embedded: 3, waiting: 1, vectors: [keys, lunch, rollout], whole: [keys, lunch, rollout] },
      { embedded: 3, waiting: 0, vectors: [keys, lunch, rollout], whole: [keys, lunch, rollout] },
      { embedded: 1, waiting: 0, vectors: [rollout], whole: [rollout] },
      { embedded: 0, waiting: 0, vectors: [], whole: [] }
    ])
    expect([findVectorIndex(db, WORD_MODEL), tablesOf(db, index.name), otherIndexes(db, other)]).toEqual([undefined, [], []])
    expect(embeddings(db).map((row) => row.indexName)).toEqual([other.name])
    expect(queued(db).map((row) => row.indexName)).toEqual([other.name])
    expect({ vectors: storedVectors(db, other), whole: fullVectorRows(db, other), counts: countVectors(db, other) }).toEqual(kept)
    expect(nearest(db, other, "keys are rotated")).toEqual(["keys"])
    expect(db.get("SELECT count(*) AS chunks FROM chunk")).toEqual({ chunks: 6 })
    expect(removeIndexPart(db, index, 2)).toBe(true)
  })

  test("leaves the model free to be given an index of the same name anew, which holds what is embedded from then on", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    embedded(db, index, KEYS)
    embedded(db, index, LUNCH)
    expect(nearest(db, index, "keys are rotated")).toEqual(["keys", "lunch"])
    removeIndex(db, index, 5)

    const again = wordIndex(db)
    const rollout = embedded(db, again, ROLLOUT)

    expect(again).toEqual(index)
    expect([storedVectors(db, again).map((row) => row.rowid), fullVectorRows(db, again)]).toEqual([[rollout], [rollout]])
    expect(nearest(db, again, "keys are rotated")).toEqual(["rollout"])
    expect(countVectors(db, again)).toEqual({ embedded: 1, waiting: 0 })
  })

  test("without the vector extension takes nothing, and says that the index is still there", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const rowid = embedded(bench.db, index, KEYS)
    queueAll(bench.db, index, [LUNCH])

    expect(removeIndexPart(reopened(bench, null), index, 5)).toBe(false)

    const db = reopened(bench)
    expect([storedVectors(db, index).map((row) => row.rowid), countVectors(db, index)]).toEqual([[rowid], { embedded: 1, waiting: 1 }])
  })
})

describe("correctVectorTimes", () => {
  test("gives a vector the time its chunk took while the vector extension was not loaded, in every index, and a search then goes by it", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    const other = wordIndex(bench.db, OTHER_MODEL)
    const keys = embedded(bench.db, index, KEYS)
    const lunch = embedded(bench.db, index, LUNCH)
    embedded(bench.db, other, KEYS)
    writeChunk(reopened(bench, null), { ...KEYS, metaHash: "another-meta-hash", ts: at(45) })
    const db = reopened(bench)
    const left = storedVectors(db, index)
    // Nothing else a start does touches the vector: its chunk is there, and holds the text it was made from.
    const orphans = removeOrphanVectors(db)

    const corrected = correctVectorTimes(db)

    expect(left).toEqual([
      { rowid: keys, source: "gdrive", ts: START_KEY },
      { rowid: lunch, source: "gdrive", ts: START_KEY }
    ])
    expect([orphans, corrected]).toEqual([0, 2])
    expect(storedVectors(db, index)).toEqual([
      { rowid: keys, source: "gdrive", ts: "20261010094500000" },
      { rowid: lunch, source: "gdrive", ts: START_KEY }
    ])
    expect(storedVectors(db, other)).toEqual([{ rowid: keys, source: "gdrive", ts: "20261010094500000" }])
    expect(searchVectors(db, index, wordVector(KEYS.text), { limit: 5, since: at(45) }).map((hit) => hit.chunkId)).toEqual(["keys"])
    expect(searchVectors(db, index, wordVector(KEYS.text), { limit: 5, until: at(44) }).map((hit) => hit.chunkId)).toEqual(["lunch"])
  })

  test("changes nothing where every vector has its chunk's time, whatever that time is, and nothing without the vector extension", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    embedded(bench.db, index, KEYS)
    embedded(bench.db, index, { ...LUNCH, ts: "2027-01-02T03:04:05.678Z" })
    embedded(bench.db, index, { ...ROLLOUT, ts: "1999-12-31T23:59:59.999Z" })
    const held = storedVectors(bench.db, index)

    expect(correctVectorTimes(bench.db)).toBe(0)
    writeChunk(reopened(bench, null), { ...KEYS, metaHash: "another-meta-hash", ts: at(45) })
    expect(correctVectorTimes(reopened(bench, null))).toBe(0)
    expect(storedVectors(reopened(bench), index)).toEqual(held)
  })
})

describe("countVectors and hasVectors", () => {
  test("count the chunks an index holds a vector of and those that wait for one", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const other = wordIndex(db, OTHER_MODEL)
    const nothing = { counts: countVectors(db, index), any: hasVectors(db, index) }
    embedded(db, index, KEYS)
    embedded(db, index, LUNCH)
    queueAll(db, index, [ROLLOUT])
    queueAll(db, other, [KEYS, LUNCH])

    expect(nothing).toEqual({ counts: { embedded: 0, waiting: 0 }, any: false })
    expect({ counts: countVectors(db, index), any: hasVectors(db, index) }).toEqual({ counts: { embedded: 2, waiting: 1 }, any: true })
    expect({ counts: countVectors(db, other), any: hasVectors(db, other) }).toEqual({ counts: { embedded: 0, waiting: 2 }, any: false })
  })
})

describe("what a vector is stored as", () => {
  test("signBits sets one bit for each number above zero, eight to a byte, the first number in the lowest bit", () => {
    expect([...signBits(Float32Array.of(1, -1, 0, 0.5, -0.5, 2, -2, 3))]).toEqual([0b10101001])
    expect([...signBits(Float32Array.of(-1, -1, -1, -1, -1, -1, -1, -1, 0.1, 0, -3))]).toEqual([0, 1])
    expect([...signBits(new Float32Array(0))]).toEqual([])
  })

  test("timeKey turns a stored time into its digits, which order as the times do", () => {
    const times = [at(0), at(0, 1), at(59), at(60), "2026-10-11T00:00:00.000Z", "2027-01-01T00:00:00.000Z"]

    expect(timeKey("2026-10-10T09:00:00.000Z")).toBe(20261010090000000n)
    expect(times.map(timeKey).map(String)).toEqual([...times.map(timeKey)].sort((a, b) => (a < b ? -1 : 1)).map(String))
  })

  test("vectorBytes gives the vector's own bytes, also for a vector that is part of a longer run of numbers", () => {
    const numbers = Float32Array.of(9, 1.5, -2, 9)

    expect(new Float32Array(vectorBytes(numbers.subarray(1, 3)).slice().buffer)).toEqual(Float32Array.of(1.5, -2))
    expect(vectorBytes(numbers.subarray(1, 3))).toHaveLength(8)
  })
})
