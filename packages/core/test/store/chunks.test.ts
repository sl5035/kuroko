import { describe, expect, test } from "vitest"
import { chunkedUnits, readChunk, unitChunkHashes, writeChunk, writeChunkSpans, type ChunkRow } from "../../src/store/index"
import { ACCOUNT, assertIndexInStep, at, connect, openBench, OTHER_ACCOUNT } from "../ingest/support"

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
