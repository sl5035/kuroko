import { describe, expect, test } from "vitest"
import { readChunk, unitChunkHashes, writeChunk, writeChunkSpans, type ChunkRow } from "../../src/store/index"
import { ACCOUNT, assertIndexInStep, at, openBench } from "../ingest/support"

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
