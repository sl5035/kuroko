import { describe, expect, test } from "vitest"
import {
  chunkedUnits,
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
  derivationId: "made-up-derivation"
}

/** The rows the full-text index keeps for itself: its segments, their directory and the length of each indexed row. */
function indexRows(db: Db): unknown[] {
  return ["chunk_fts_data", "chunk_fts_idx", "chunk_fts_docsize"].map((table) => db.all(`SELECT * FROM ${table}`))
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
  test("gives back a stored chunk whole, its spans as they were written", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3, url: "https://chat.example.test/launch/m1", spans: [] })

    expect(readChunk(db, "c0ffee")).toEqual(CHUNK)
    expect(readChunk(db, "decaf")).toEqual({ ...CHUNK, id: "decaf", ordinal: 3, url: "https://chat.example.test/launch/m1", spans: [] })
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

  test("renews a chunk's spans and its derivation id, and leaves the rest of the row and the full-text index as they were", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3 })
    const index = db.all("SELECT * FROM chunk_fts_data")
    const spans = [
      { objectId: "m1", eventSeq: 12, start: 0, end: 42 },
      { objectId: "m2", eventSeq: 9, start: 43, end: 68 }
    ]

    writeChunkSpans(db, UNIT, 2, { spans, derivationId: "a-later-derivation" })

    expect(readChunk(db, "c0ffee")).toEqual({ ...CHUNK, spans, derivationId: "a-later-derivation" })
    expect(readChunk(db, "decaf")).toEqual({ ...CHUNK, id: "decaf", ordinal: 3 })
    expect(db.all("SELECT * FROM chunk_fts_data")).toEqual(index)
    assertIndexInStep(db)
  })

  test("the spans a unit's chunks are stored with come back beside their hashes, as they were written", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)

    expect(unitChunkHashes(db, UNIT)).toEqual([
      { ordinal: 2, textHash: "made-up-text-hash", metaHash: "made-up-meta-hash", spansJson: JSON.stringify(CHUNK.spans) }
    ])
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
