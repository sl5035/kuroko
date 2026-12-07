import { describe, expect, test } from "vitest"
import {
  chunkedUnits,
  deleteAccount,
  deleteAccountRows,
  deleteChunksFrom,
  meetingChunkRowids,
  readChunk,
  setAccountStatus,
  unitChunkHashes,
  writeChunk,
  writeChunkSpans,
  type ChunkRow,
  type Db
} from "../../src/store/index"
import { ACCOUNT, assertIndexInStep, at, connect, openBench, OTHER_ACCOUNT, search } from "../ingest/support"

const CHUNK: ChunkRow = {
  id: "c0ffee",
  accountId: ACCOUNT,
  source: "slack",
  unitKey: "thread:m1",
  ordinal: 2,
  unitKind: "thread",
  title: "#launch: The rollout starts on Monday.",
  text: "Maya Okafor: The rollout starts on Monday.\nTheo Brandt: Monday works.",
  spans: [
    { objectId: "m1", eventSeq: 4, start: 0, end: 42 },
    { objectId: "m2", eventSeq: 9, start: 43, end: 68 }
  ],
  textHash: "made-up-text-hash",
  metaHash: "made-up-meta-hash",
  url: null,
  ts: at(3),
  visibility: "private",
  derivationId: "made-up-derivation",
  titleObjectId: null
}

/** The rows the full-text index keeps for itself: its segments, their directory and the length of each indexed row. */
function indexRows(db: Db): unknown[] {
  return ["chunk_fts_data", "chunk_fts_idx", "chunk_fts_docsize"].map((table) => db.all(`SELECT * FROM ${table}`))
}

/** Every row the store keeps of the objects chunks name, by the row of the chunk. */
function names(db: Db): unknown[] {
  return db.all(
    "SELECT chunk_rowid AS chunk, account_id AS accountId, source, object_id AS objectId FROM chunk_object ORDER BY chunk_rowid, object_id"
  )
}

/** The rows that say a chunk names these objects: the chunk in that row, of the bench's account and cut from the chat. */
function named(chunk: number, ...objectIds: string[]): unknown[] {
  return objectIds.map((objectId) => ({ chunk, accountId: ACCOUNT, source: "slack", objectId }))
}

describe("meetingChunkRowids", () => {
  test("gives the rows of every chunk cut from that meeting's lines, under any account, and of no unit of another meeting or kind", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const units: [id: string, accountId: string, source: string, unitKey: string][] = [
      ["first", ACCOUNT, "meeting", "meeting:m-1:0"],
      ["tenth", ACCOUNT, "meeting", "meeting:m-1:10"],
      ["elsewhere", OTHER_ACCOUNT, "meeting", "meeting:m-1:3"],
      ["longer id", ACCOUNT, "meeting", "meeting:m-12:0"],
      ["id with a colon", ACCOUNT, "meeting", "meeting:m-1:0:4"],
      ["id with a letter", ACCOUNT, "meeting", "meeting:m-1:x:4"],
      ["pattern", ACCOUNT, "meeting", "meeting:m-%:0"],
      ["a thread", ACCOUNT, "slack", "thread:meeting:m-1:0"],
      ["a document", ACCOUNT, "gdrive", "doc:m-1"]
    ]
    for (const [id, accountId, source, unitKey] of units) writeChunk(db, { ...CHUNK, id, accountId, source, unitKey, ordinal: 0 })
    writeChunk(db, { ...CHUNK, id: "first, second part", source: "meeting", unitKey: "meeting:m-1:0", ordinal: 1 })
    const found = (meetingId: string): unknown[] =>
      db.all(`SELECT id FROM chunk WHERE rowid IN (${meetingChunkRowids(db, meetingId).join(", ") || "NULL"}) ORDER BY id`)

    expect(found("m-1")).toEqual([{ id: "elsewhere" }, { id: "first" }, { id: "first, second part" }, { id: "tenth" }])
    expect(found("m-1:0")).toEqual([{ id: "id with a colon" }])
    expect(found("m-%")).toEqual([{ id: "pattern" }])
    expect(found("m-_")).toEqual([])
    expect(found("m-")).toEqual([])
    expect(found("made-up")).toEqual([])
  })
})

describe("readChunk", () => {
  test("gives back a stored chunk whole, its spans and the object its title was taken from as they were written", () => {
    const { db } = openBench()
    const other = { ...CHUNK, id: "decaf", ordinal: 3, url: "https://chat.example.test/launch/m1", spans: [], titleObjectId: "m0" }
    writeChunk(db, CHUNK)
    writeChunk(db, other)

    expect(readChunk(db, "c0ffee")).toEqual(CHUNK)
    expect(readChunk(db, "decaf")).toEqual(other)
  })

  test("gives undefined for an id no chunk has", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)

    expect(readChunk(db, "c0ffe")).toBeUndefined()
    expect(readChunk(db, "")).toBeUndefined()
  })

  test("gives undefined for a chunk of an account whose removal was asked for, though the chunk is still there", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", accountId: OTHER_ACCOUNT })
    const before = readChunk(db, "c0ffee")

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toEqual(CHUNK)
    expect(readChunk(db, "c0ffee")).toBeUndefined()
    expect(db.all("SELECT id FROM chunk ORDER BY id")).toEqual([{ id: "c0ffee" }, { id: "decaf" }])
    expect(readChunk(db, "decaf")).toMatchObject({ id: "decaf", accountId: OTHER_ACCOUNT })
  })

  test("refuses spans that are not what a chunk's spans are, instead of handing them on", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    db.run("UPDATE chunk SET spans_json = ? WHERE id = ?", JSON.stringify([{ objectId: "m1", start: 0, end: 42 }]), "c0ffee")

    expect(() => readChunk(db, "c0ffee")).toThrow(/eventSeq/)
  })
})

describe("writeChunk", () => {
  test("puts a chunk in the row its unit already has for that ordinal, and replaces all the row held, its id too", () => {
    const { db } = openBench()
    writeChunk(db, {
      ...CHUNK,
      id: "another-id",
      title: "Another title",
      text: "Something else.",
      spans: [],
      url: "https://elsewhere.example.test"
    })
    const row = db.get<{ rowid: number }>("SELECT rowid FROM chunk")

    writeChunk(db, CHUNK)

    expect(db.all("SELECT rowid FROM chunk")).toEqual([row])
    expect(readChunk(db, CHUNK.id)).toEqual(CHUNK)
    expect(readChunk(db, "another-id")).toBeUndefined()
    assertIndexInStep(db)
  })

  test("written again with the title and the text it has, replaces the rest of the row and leaves the full-text index's own rows alone", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3 })
    const index = indexRows(db)
    const rewritten: ChunkRow = {
      ...CHUNK,
      id: "another-id",
      unitKind: "window",
      spans: [],
      textHash: "another-text-hash",
      metaHash: "another-meta-hash",
      url: "https://elsewhere.example.test",
      ts: at(9),
      visibility: "dm",
      derivationId: "a-later-derivation"
    }

    writeChunk(db, rewritten)

    expect(readChunk(db, "another-id")).toEqual(rewritten)
    expect(readChunk(db, CHUNK.id)).toBeUndefined()
    expect(readChunk(db, "decaf")).toEqual({ ...CHUNK, id: "decaf", ordinal: 3 })
    expect(indexRows(db)).toEqual(index)
    assertIndexInStep(db)
  })

  // The word each loses is in its title alone, or in its text alone.
  test.each([
    ["title", { title: "#random: The okapi census" }, "launch"],
    ["text", { text: "Maya Okafor: The okapi census is done." }, "works"]
  ])("written again with another %s, is found by its new words and no longer by the ones it lost", (_what, change, lost) => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    const before = { gained: search(db, "okapi"), lost: search(db, lost) }
    const changed = { ...CHUNK, ...change }

    writeChunk(db, changed)

    expect(before).toEqual({ gained: [], lost: [CHUNK.text] })
    expect(readChunk(db, CHUNK.id)).toEqual(changed)
    expect({ gained: search(db, "okapi"), lost: search(db, lost) }).toEqual({ gained: [changed.text], lost: [] })
    assertIndexInStep(db)
  })
})

describe("writeChunkSpans", () => {
  const UNIT = { accountId: ACCOUNT, source: "slack", unitKey: "thread:m1" }

  test("renews a chunk's spans, the object its title was taken from and its derivation id, and leaves the rest of the row and the full-text index as they were", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3 })
    const index = db.all("SELECT * FROM chunk_fts_data")
    const spans = [
      { objectId: "m1", eventSeq: 12, start: 0, end: 42 },
      { objectId: "m2", eventSeq: 9, start: 43, end: 68 }
    ]

    writeChunkSpans(db, UNIT, 2, { spans, titleObjectId: "m0", derivationId: "a-later-derivation" })

    expect(readChunk(db, "c0ffee")).toEqual({ ...CHUNK, spans, titleObjectId: "m0", derivationId: "a-later-derivation" })
    expect(readChunk(db, "decaf")).toEqual({ ...CHUNK, id: "decaf", ordinal: 3 })
    expect(db.all("SELECT * FROM chunk_fts_data")).toEqual(index)
    assertIndexInStep(db)
  })

  test("the spans a unit's chunks are stored with, and the object each title was taken from, come back beside their hashes, as they were written", () => {
    const { db } = openBench()
    const hashes = { textHash: "made-up-text-hash", metaHash: "made-up-meta-hash" }
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3, spans: [] })

    expect(unitChunkHashes(db, UNIT)).toEqual([
      { ordinal: 2, ...hashes, spansJson: JSON.stringify(CHUNK.spans), titleObjectId: "m0" },
      { ordinal: 3, ...hashes, spansJson: "[]", titleObjectId: null }
    ])
  })
})

describe("the objects a chunk names", () => {
  const UNIT = { accountId: ACCOUNT, source: "slack", unitKey: "thread:m1" }
  // A chunk of another unit: nothing that is done to the first may touch what this one names.
  const BESIDE: ChunkRow = {
    ...CHUNK,
    id: "decaf",
    unitKey: "thread:m7",
    spans: [{ objectId: "m8", eventSeq: 11, start: 0, end: 42 }],
    titleObjectId: "m7"
  }
  const OTHER_SPANS = [
    { objectId: "m2", eventSeq: 9, start: 0, end: 25 },
    { objectId: "m3", eventSeq: 12, start: 26, end: 68 }
  ]

  test("are those of its spans and the one its title was taken from, each under the chunk's own account and source", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const comment = { accountId: OTHER_ACCOUNT, source: "linear", unitKey: "object:c1", unitKind: "comment" }

    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, {
      ...CHUNK,
      ...comment,
      id: "decaf",
      spans: [{ objectId: "c1", eventSeq: 3, start: 0, end: 68 }],
      titleObjectId: "issue-1"
    })

    expect(names(db)).toEqual([
      ...named(1, "m0", "m1", "m2"),
      { chunk: 2, accountId: OTHER_ACCOUNT, source: "linear", objectId: "c1" },
      { chunk: 2, accountId: OTHER_ACCOUNT, source: "linear", objectId: "issue-1" }
    ])
  })

  test("an object that a span names and the title was taken from is named once, and a chunk that has neither names nothing", () => {
    const { db } = openBench()

    writeChunk(db, { ...CHUNK, titleObjectId: "m1" })
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3, spans: [] })

    expect(names(db)).toEqual(named(1, "m1", "m2"))
  })

  test.each<[how: string, write: (db: Db) => void]>([
    ["with the title and the text it has", (db) => writeChunk(db, { ...CHUNK, spans: OTHER_SPANS, titleObjectId: "m4" })],
    [
      "with another text",
      (db) => writeChunk(db, { ...CHUNK, text: "Theo Brandt: Monday works.", spans: OTHER_SPANS, titleObjectId: "m4" })
    ],
    [
      "by the renewal of its spans alone",
      (db) => writeChunkSpans(db, UNIT, 2, { spans: OTHER_SPANS, titleObjectId: "m4", derivationId: "a-later-derivation" })
    ]
  ])("a chunk written again %s names exactly what it names now, in the row it had", (_how, write) => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, BESIDE)
    const before = names(db)

    write(db)

    expect(before).toEqual([...named(1, "m0", "m1", "m2"), ...named(2, "m7", "m8")])
    expect(names(db)).toEqual([...named(1, "m2", "m3", "m4"), ...named(2, "m7", "m8")])
    expect(db.all("SELECT rowid, id FROM chunk ORDER BY rowid")).toEqual([
      { rowid: 1, id: "c0ffee" },
      { rowid: 2, id: "decaf" }
    ])
  })

  test("a chunk whose title is taken from another object, or from none, names that in place of the first, its spans being what they were", () => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, BESIDE)

    writeChunk(db, { ...CHUNK, titleObjectId: "m9" })
    const fromAnother = names(db)
    writeChunkSpans(db, UNIT, 2, { spans: CHUNK.spans, titleObjectId: null, derivationId: CHUNK.derivationId })

    expect(fromAnother).toEqual([...named(1, "m1", "m2", "m9"), ...named(2, "m7", "m8")])
    expect(names(db)).toEqual([...named(1, "m1", "m2"), ...named(2, "m7", "m8")])
  })

  test("a chunk that is deleted names nothing more, and the chunks that stay name what they did", () => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, { ...CHUNK, id: "c0c0a", ordinal: 3, titleObjectId: "m0" })
    writeChunk(db, BESIDE)
    const before = names(db)

    const shortened = deleteChunksFrom(db, UNIT, 3)
    const shorter = names(db)
    const emptied = deleteChunksFrom(db, UNIT, 0)

    expect(before).toEqual([...named(1, "m0", "m1", "m2"), ...named(2, "m0", "m1", "m2"), ...named(3, "m7", "m8")])
    expect([shortened, emptied]).toEqual([1, 1])
    expect(shorter).toEqual([...named(1, "m0", "m1", "m2"), ...named(3, "m7", "m8")])
    expect(names(db)).toEqual(named(3, "m7", "m8"))
  })

  test.each<[how: string, remove: (db: Db) => unknown]>([
    ["in a step of its account's removal", (db) => deleteAccountRows(db, OTHER_ACCOUNT, "chunk", { rows: 8, bytes: 1_600 })],
    ["with its account's own row", (db) => deleteAccount(db, OTHER_ACCOUNT)]
  ])("a chunk that goes %s names nothing more, and the chunks of another account name what they did", (_how, remove) => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, { ...CHUNK, id: "decaf", accountId: OTHER_ACCOUNT, titleObjectId: "m0" })
    const before = names(db)

    remove(db)

    expect(before).toHaveLength(6)
    expect(db.all("SELECT id FROM chunk")).toEqual([{ id: "c0ffee" }])
    expect(names(db)).toEqual(named(1, "m0", "m1", "m2"))
  })
})

describe("chunkedUnits", () => {
  test("gives the units of an account that hold chunks, each once, a page at a time in the order of source and key", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const held = (source: string, unitKey: string, ordinal: number, accountId = ACCOUNT): void =>
      writeChunk(db, { ...CHUNK, id: `${accountId} ${source} ${unitKey} ${ordinal}`, accountId, source, unitKey, ordinal })
    held("slack", "thread:m1", 0)
    held("slack", "thread:m1", 1)
    held("slack", "thread:m1", 2)
    held("slack", "window:C-launch:2026-10-10T09:00:00.000Z", 0)
    held("linear", "object:issue-1", 0)
    held("linear", "thread:m1", 0)
    held("slack", "doc:elsewhere", 0, OTHER_ACCOUNT)
    const page = (after?: { source: string; unitKey: string }, limit = 2) => chunkedUnits(db, { accountId: ACCOUNT, after, limit })
    const unit = (source: string, unitKey: string) => ({ accountId: ACCOUNT, source, unitKey })

    const first = page()
    const second = page(first.at(-1))

    expect(first).toEqual([unit("linear", "object:issue-1"), unit("linear", "thread:m1")])
    expect(second).toEqual([unit("slack", "thread:m1"), unit("slack", "window:C-launch:2026-10-10T09:00:00.000Z")])
    expect(page(second.at(-1))).toEqual([])
    expect(page(undefined, 50)).toEqual([...first, ...second])
    expect(chunkedUnits(db, { accountId: "acct-nobody", limit: 50 })).toEqual([])
  })
})
