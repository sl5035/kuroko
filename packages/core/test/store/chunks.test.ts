import { describe, expect, test } from "vitest"
import { chunksHolding, unitWindow, versionChunks } from "../../src/store/chunks"
import {
  chunkedUnits,
  countChunksNaming,
  deleteAccount,
  deleteAccountRows,
  deleteChunksFrom,
  deleteChunksNaming,
  meetingChunkRowids,
  ownUnitChunks,
  queueUnit,
  readChunk,
  setAccountStatus,
  unitChunkHashes,
  writeChunk,
  writeChunkSpans,
  type ChunkRow,
  type ChunkSpan,
  type Db,
  type ObjectRef,
  type UnitRef
} from "../../src/store/index"
import { chunkOf, embedded, embeddings, fullVectorRows, openVectorBench, queued, rowidOf, storedVectors, wordIndex } from "../index/support"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  openBench,
  OTHER_ACCOUNT,
  search,
  type Bench
} from "../ingest/support"
import { planOf } from "./support"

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

  test("gives undefined for a chunk of either of two accounts whose removal was asked for, though both chunks are still there", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    writeChunk(db, CHUNK)
    writeChunk(db, { ...CHUNK, id: "decaf", accountId: OTHER_ACCOUNT })
    const before = [readChunk(db, "c0ffee"), readChunk(db, "decaf")].map((chunk) => chunk?.accountId)

    setAccountStatus(db, ACCOUNT, "disconnected")
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    expect(before).toEqual([ACCOUNT, OTHER_ACCOUNT])
    expect([readChunk(db, "c0ffee"), readChunk(db, "decaf")]).toEqual([undefined, undefined])
    expect(db.all("SELECT id FROM chunk ORDER BY id")).toEqual([{ id: "c0ffee" }, { id: "decaf" }])
  })

  test("refuses spans that are not what a chunk's spans are, instead of handing them on", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)
    db.run("UPDATE chunk SET spans_json = ? WHERE id = ?", JSON.stringify([{ objectId: "m1", start: 0, end: 42 }]), "c0ffee")

    expect(() => readChunk(db, "c0ffee")).toThrow(/eventSeq/)
  })
})

describe("chunksHolding", () => {
  /** A question, and the two replies that make a thread of it. */
  function threadOfThree() {
    return [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday." }),
      message("m3", { parentId: "m1", createdAt: at(2), text: "Monday works." })
    ]
  }

  /** A bench with the chunks of that thread, of a message that stands alone in its channel, and of a document with two headings. */
  async function derivedBench(): Promise<Bench> {
    const bench = openBench()
    append(bench, [
      ...threadOfThree(),
      message("m10", { createdAt: at(40), text: "Lunch is at noon." }),
      document("doc-1", { text: "# Goals\n\nWe launch in two steps.\n\n# Steps\n\nRotate the keys, then tell everyone.\n" })
    ])
    await deriveQueued(bench)
    return bench
  }

  /** The chunks of a unit as the store reads each by its id, in their order. */
  function unitChunks(db: Db, unitKey: string): ChunkRow[] {
    const stored = db.all<{ id: string }>("SELECT id FROM chunk WHERE unit_key = ? ORDER BY ordinal", unitKey)
    return stored.flatMap(({ id }) => readChunk(db, id) ?? [])
  }

  test("gives the one chunk of a thread of three for each of its messages, whole", async () => {
    const { db } = await derivedBench()
    const thread = unitChunks(db, "thread:m1")

    expect(thread.map((chunk) => chunk.spans.map((span) => span.objectId))).toEqual([["m1", "m2", "m3"]])
    for (const objectId of ["m1", "m2", "m3"]) expect(chunksHolding(db, { source: "slack", objectId })).toEqual(thread)
  })

  test("gives both chunks of a document with two headings, in their order", async () => {
    const { db } = await derivedBench()

    const holding = chunksHolding(db, { source: "gdrive", objectId: "doc-1" })

    expect(holding.map((chunk) => [chunk.ordinal, chunk.title])).toEqual([
      [0, "Launch plan › Goals"],
      [1, "Launch plan › Steps"]
    ])
    expect(holding).toEqual(unitChunks(db, "doc:doc-1"))
  })

  test("gives nothing for an object no chunk holds, nor for one that is named under another source", async () => {
    const { db } = await derivedBench()

    expect(chunksHolding(db, { source: "slack", objectId: "m4" })).toEqual([])
    expect(chunksHolding(db, { source: "gdrive", objectId: "m2" })).toEqual([])
    expect(chunksHolding(db, { source: "slack", objectId: "doc-1" })).toEqual([])
  })

  test("finds an object by its whole id: the id that opens another's names the chunks of its own object alone", async () => {
    const { db } = await derivedBench()
    const kinds = (objectId: string): string[] => chunksHolding(db, { source: "slack", objectId }).map((chunk) => chunk.unitKind)

    expect(kinds("m1")).toEqual(["thread"])
    expect(kinds("m10")).toEqual(["window"])
    expect(kinds("m")).toEqual([])
  })

  test("gives the chunks of each account that holds the object, account by account, and none of an account whose removal was asked for", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, threadOfThree())
    append(bench, threadOfThree(), { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const accounts = (): string[] => chunksHolding(bench.db, { source: "slack", objectId: "m2" }).map((chunk) => chunk.accountId)
    const before = accounts()

    setAccountStatus(bench.db, ACCOUNT, "disconnected")

    expect(before).toEqual([OTHER_ACCOUNT, ACCOUNT])
    expect(accounts()).toEqual([OTHER_ACCOUNT])
    // Both chunks are still stored, and they were written in the other order.
    expect(bench.db.all("SELECT account_id AS accountId FROM chunk ORDER BY rowid")).toEqual([
      { accountId: ACCOUNT },
      { accountId: OTHER_ACCOUNT }
    ])
  })

  test("gives them in the order of their units, and of their places in a unit, in whatever order they were written", () => {
    const { db } = openBench()
    const written: [id: string, unitKey: string, ordinal: number][] = [
      ["third", "thread:m9", 0],
      ["second", "thread:m1", 1],
      ["first", "thread:m1", 0]
    ]
    for (const [id, unitKey, ordinal] of written) writeChunk(db, { ...CHUNK, id, unitKey, ordinal })

    expect(chunksHolding(db, { source: "slack", objectId: "m2" }).map((chunk) => chunk.id)).toEqual(["first", "second", "third"])
  })
})

describe("ownUnitChunks", () => {
  const TICKET: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-142" }
  const TICKET_TEXT = "Rotate the signing keys\nThe keys expire at the end of the quarter.\nStatus: In Progress · Assignee: Theo Brandt"
  // A chunk of the unit the ticket is by itself, keyed as ingest keys an issue's unit.
  const OWN_CHUNK: ChunkRow = {
    ...CHUNK,
    id: "ticket",
    source: "linear",
    unitKey: "object:issue-142",
    ordinal: 0,
    unitKind: "issue",
    title: "ENG-142 Rotate the signing keys",
    text: TICKET_TEXT,
    spans: [{ objectId: "issue-142", eventSeq: 3, start: 0, end: TICKET_TEXT.length }]
  }

  test("gives the chunks of the unit an object is by itself, whole, in their order", () => {
    const { db } = openBench()
    const part = (ordinal: number): ChunkRow => ({
      ...OWN_CHUNK,
      id: `part ${ordinal}`,
      ordinal,
      spans: [{ objectId: "issue-142", eventSeq: 3 + ordinal, start: 0, end: TICKET_TEXT.length }]
    })
    for (const ordinal of [1, 2, 0]) writeChunk(db, part(ordinal))

    expect(ownUnitChunks(db, TICKET)).toEqual([part(0), part(1), part(2)])
  })

  test("gives no chunk of another unit: a longer id's, the same id's under another source or account, or one the object is a part of", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    // Each still holds the ticket's spans: a unit is found by its key, never by what its spans name.
    const others: [id: string, change: Partial<ChunkRow>][] = [
      ["a longer id", { unitKey: "object:issue-1420" }],
      ["another source", { source: "github" }],
      ["another account", { accountId: OTHER_ACCOUNT }],
      ["a thread", { unitKey: "thread:issue-142", unitKind: "thread" }],
      ["a document", { unitKey: "doc:issue-142", unitKind: "document" }]
    ]
    for (const [id, change] of others) writeChunk(db, { ...OWN_CHUNK, id, ...change })
    const ids = (object: ObjectRef): string[] => ownUnitChunks(db, object).map((chunk) => chunk.id)

    expect(ownUnitChunks(db, TICKET)).toEqual([])
    expect(ids({ ...TICKET, objectId: "issue-1420" })).toEqual(["a longer id"])
    expect(ids({ ...TICKET, source: "github" })).toEqual(["another source"])
    expect(ids({ ...TICKET, accountId: OTHER_ACCOUNT })).toEqual(["another account"])
  })

  test("gives none for an account whose removal was asked for, though the chunks are still there", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const elsewhere: ChunkRow = { ...OWN_CHUNK, id: "elsewhere", accountId: OTHER_ACCOUNT }
    writeChunk(db, OWN_CHUNK)
    writeChunk(db, elsewhere)
    const before = ownUnitChunks(db, TICKET)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toEqual([OWN_CHUNK])
    expect(ownUnitChunks(db, TICKET)).toEqual([])
    expect(db.all("SELECT id FROM chunk ORDER BY id")).toEqual([{ id: "elsewhere" }, { id: "ticket" }])
    expect(ownUnitChunks(db, { ...TICKET, accountId: OTHER_ACCOUNT })).toEqual([elsewhere])
  })

  test("finds every chunk ingest cuts from an issue's own text, in their order, the last holding the issue's line of fields", async () => {
    const bench = openBench()
    // A sentence of 43 characters 60 times over, more than the 1,600 characters a chunk holds.
    append(bench, [issue("issue-142", { text: "The keys expire at the end of the quarter. ".repeat(60) })])
    await deriveQueued(bench)

    const chunks = ownUnitChunks(bench.db, TICKET)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.map(({ id }) => ({ id }))).toEqual(bench.db.all("SELECT id FROM chunk ORDER BY ordinal"))
    expect(chunks.map((chunk) => chunk.ordinal)).toEqual(chunks.map((_, index) => index))
    expect(new Set(chunks.flatMap((chunk) => chunk.spans.map((span) => span.objectId)))).toEqual(new Set(["issue-142"]))
    expect(chunks.at(-1)?.text).toContain("Status: In Progress · Assignee: Theo Brandt")
  })

  test("gives a comment's chunk the item it was made on as the object its title names, as the read of one chunk by its id does", async () => {
    const bench = openBench()
    append(bench, [issue("issue-142"), comment("c1", { parentId: "issue-142" })])
    await deriveQueued(bench)

    const chunks = ownUnitChunks(bench.db, { ...TICKET, objectId: "c1" })

    expect(chunks.map((chunk) => [chunk.title, chunk.titleObjectId])).toEqual([["Comment on ENG-142 Rotate the signing keys", "issue-142"]])
    expect(chunks.map((chunk) => readChunk(bench.db, chunk.id)?.titleObjectId)).toEqual(["issue-142"])
  })

  test("reads the unit through the index the table keeps of each unit's chunks in their order: it scans no chunk and sorts nothing", () => {
    const steps = planOf(openBench().db, (noting) => ownUnitChunks(noting, TICKET))

    expect(steps).toMatch(/^SEARCH chunk USING INDEX sqlite_autoindex_chunk_2 \(account_id=\? AND source=\? AND unit_key=\?\)/)
    expect(steps).not.toMatch(/\bSCAN chunk\b/)
    expect(steps).not.toContain("TEMP B-TREE")
  })
})

describe("versionChunks", () => {
  const PLAN: ObjectRef = { accountId: ACCOUNT, source: "gdrive", objectId: "doc-1" }
  const REPLY: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "m2" }

  /** The number in the log of each version of an object, oldest first. */
  function versionsOf(db: Db, { objectId }: ObjectRef): number[] {
    return db.all<{ seq: number }>("SELECT seq FROM source_event WHERE object_id = ? ORDER BY seq", objectId).map(({ seq }) => seq)
  }

  /** A bench with the chunks of a thread of two, and of a document with two headings, as its first version says it. */
  async function derivedBench(): Promise<Bench> {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday." }),
      document("doc-1", { text: "# Goals\n\nWe launch in two steps.\n\n# Steps\n\nRotate the keys, then tell everyone.\n" })
    ])
    await deriveQueued(bench)
    return bench
  }

  test("gives the chunks that hold words of a version, whole, in their order: both sections of a document, and the thread a reply is in", async () => {
    const { db } = await derivedBench()
    const [plan] = versionsOf(db, PLAN)
    const [reply] = versionsOf(db, REPLY)

    const sections = versionChunks(db, { ...PLAN, eventSeq: plan ?? 0 })

    expect(sections.map((chunk) => [chunk.ordinal, chunk.title])).toEqual([
      [0, "Launch plan › Goals"],
      [1, "Launch plan › Steps"]
    ])
    expect(sections).toEqual(chunksHolding(db, PLAN))
    expect(versionChunks(db, { ...REPLY, eventSeq: reply ?? 0 })).toEqual(chunksHolding(db, REPLY))
    expect(chunksHolding(db, REPLY).map((chunk) => chunk.unitKey)).toEqual(["thread:m1"])
  })

  test("gives none of another version of the object: once the document is cut again from an edit, only the edit has chunks", async () => {
    const bench = await derivedBench()
    append(bench, [
      document(
        "doc-1",
        { text: "# Goals\n\nWe launch in three steps.\n\n# Steps\n\nRotate the keys.\n" },
        { occurredAt: at(9), sourceVersion: "edited" }
      )
    ])
    await deriveQueued(bench)
    const [first, edit] = versionsOf(bench.db, PLAN)

    expect(versionChunks(bench.db, { ...PLAN, eventSeq: first ?? 0 })).toEqual([])
    expect(versionChunks(bench.db, { ...PLAN, eventSeq: edit ?? 0 })).toEqual(chunksHolding(bench.db, PLAN))
    expect(versionChunks(bench.db, { ...PLAN, eventSeq: edit ?? 0 }).map((chunk) => chunk.spans.map((span) => span.eventSeq))).toEqual([
      [edit],
      [edit]
    ])
  })

  test("gives no chunk whose title alone names the object: the item a comment was made on holds no words of that comment's chunk", async () => {
    const bench = openBench()
    append(bench, [issue("issue-142"), comment("c1", { parentId: "issue-142" })])
    await deriveQueued(bench)
    const ticket: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-142" }
    const [version] = versionsOf(bench.db, ticket)

    const chunks = versionChunks(bench.db, { ...ticket, eventSeq: version ?? 0 })

    expect(chunks.map((chunk) => chunk.unitKey)).toEqual(["object:issue-142"])
    expect(chunksHolding(bench.db, { source: "linear", objectId: "c1" }).map((chunk) => chunk.titleObjectId)).toEqual(["issue-142"])
  })

  test("gives them in the order of their units, and of their places in a unit, in whatever order they were written", () => {
    const { db } = openBench()
    const written: [id: string, unitKey: string, ordinal: number][] = [
      ["third", "thread:m9", 0],
      ["second", "thread:m1", 1],
      ["first", "thread:m1", 0]
    ]
    for (const [id, unitKey, ordinal] of written) writeChunk(db, { ...CHUNK, id, unitKey, ordinal })

    expect(versionChunks(db, { ...REPLY, eventSeq: 9 }).map((chunk) => chunk.id)).toEqual(["first", "second", "third"])
    expect(versionChunks(db, { ...REPLY, eventSeq: 8 })).toEqual([])
    expect(versionChunks(db, { ...REPLY, source: "github", eventSeq: 9 })).toEqual([])
  })

  test("gives none for an account whose removal was asked for, though the chunks are still there", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const elsewhere: ChunkRow = { ...CHUNK, id: "elsewhere", accountId: OTHER_ACCOUNT }
    writeChunk(db, CHUNK)
    writeChunk(db, elsewhere)
    const before = versionChunks(db, { ...REPLY, eventSeq: 9 })

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toEqual([CHUNK])
    expect(versionChunks(db, { ...REPLY, eventSeq: 9 })).toEqual([])
    expect(db.all("SELECT id FROM chunk ORDER BY id")).toEqual([{ id: "c0ffee" }, { id: "elsewhere" }])
    expect(versionChunks(db, { ...REPLY, accountId: OTHER_ACCOUNT, eventSeq: 9 })).toEqual([elsewhere])
  })

  test("finds the chunks through the index of the objects chunks name, and each chunk by its row: it scans no chunk", () => {
    const { db } = openBench()
    writeChunk(db, CHUNK)

    const steps = planOf(db, (noting) => versionChunks(noting, { ...REPLY, eventSeq: 9 }))

    expect(steps).toContain("SEARCH chunk_object USING COVERING INDEX chunk_object_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH chunk USING INTEGER PRIMARY KEY (rowid=?)")
    expect(steps).not.toMatch(/\bSCAN chunk(_object)?\b/)
  })
})

describe("unitWindow", () => {
  const UNIT: UnitRef = { accountId: ACCOUNT, source: CHUNK.source, unitKey: CHUNK.unitKey }
  /** The made-up chunk at a place of its unit, or of another unit the change names. */
  const placed = (ordinal: number, change: Partial<ChunkRow> = {}): ChunkRow => ({ ...CHUNK, id: `place ${ordinal}`, ordinal, ...change })
  const ordinalsOf = (chunks: readonly ChunkRow[]): number[] => chunks.map((chunk) => chunk.ordinal)

  test("gives the chunks of a unit whose places lie within the reach of a place, whole, in their order", () => {
    const { db } = openBench()
    for (const ordinal of [9, 4, 0, 7, 2, 5, 1, 8, 3, 6]) writeChunk(db, placed(ordinal))

    expect(unitWindow(db, UNIT, 5, 2)).toEqual([3, 4, 5, 6, 7].map((ordinal) => placed(ordinal)))
    expect(ordinalsOf(unitWindow(db, UNIT, 0, 2))).toEqual([0, 1, 2])
    expect(ordinalsOf(unitWindow(db, UNIT, 9, 2))).toEqual([7, 8, 9])
  })

  test("gives no chunk of another unit at those places: a longer key's, another key's, or one under another source or account", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const others: [id: string, change: Partial<ChunkRow>][] = [
      ["a longer key", { unitKey: `${CHUNK.unitKey}0` }],
      ["another source", { source: "github" }],
      ["another account", { accountId: OTHER_ACCOUNT }],
      ["another key", { unitKey: "thread:m2" }]
    ]
    for (const [id, change] of others) {
      for (const ordinal of [4, 5, 6]) writeChunk(db, placed(ordinal, { id: `${id} ${ordinal}`, ...change }))
    }
    writeChunk(db, placed(5))

    expect(unitWindow(db, UNIT, 5, 2)).toEqual([placed(5)])
  })

  test("gives none for an account whose removal was asked for, though the chunks are still there", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const elsewhere = placed(5, { id: "elsewhere", accountId: OTHER_ACCOUNT })
    for (const ordinal of [4, 5, 6]) writeChunk(db, placed(ordinal))
    writeChunk(db, elsewhere)
    const before = unitWindow(db, UNIT, 5, 2)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(ordinalsOf(before)).toEqual([4, 5, 6])
    expect(unitWindow(db, UNIT, 5, 2)).toEqual([])
    expect(db.get("SELECT count(*) AS chunks FROM chunk")).toEqual({ chunks: 4 })
    expect(unitWindow(db, { ...UNIT, accountId: OTHER_ACCOUNT }, 5, 2)).toEqual([elsewhere])
  })

  test("reads the places through the index the table keeps of each unit's chunks in order: it scans no chunk and sorts nothing", () => {
    const steps = planOf(openBench().db, (noting) => unitWindow(noting, UNIT, 5, 2))

    expect(steps).toMatch(
      /^SEARCH chunk USING INDEX sqlite_autoindex_chunk_2 \(account_id=\? AND source=\? AND unit_key=\? AND ordinal>\? AND ordinal<\?\)/
    )
    expect(steps).not.toMatch(/\bSCAN chunk\b/)
    expect(steps).not.toContain("TEMP B-TREE")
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

describe("countChunksNaming", () => {
  const ISSUE = { accountId: ACCOUNT, source: "linear", objectId: "issue-1" }
  const spanOf = (objectId: string): ChunkSpan => ({ objectId, eventSeq: 4, start: 0, end: 26 })

  test("counts each chunk that names an object once, by a span or by its title", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const tracked = { ...CHUNK, source: "linear", ordinal: 0 }
    writeChunk(db, { ...tracked, id: "the issue", unitKey: "object:issue-1", unitKind: "issue", spans: [spanOf("issue-1")] })
    for (const id of ["c1", "c2"]) {
      const titled = { title: "Comment on ENG-142 Rotate the signing keys", titleObjectId: "issue-1" }
      writeChunk(db, { ...tracked, ...titled, id, unitKey: `object:${id}`, unitKind: "comment", spans: [spanOf(id)] })
    }
    // A thread's first message, named by a span of the chunk and by its title.
    writeChunk(db, { ...CHUNK, titleObjectId: "m1" })

    expect([
      countChunksNaming(db, ISSUE),
      countChunksNaming(db, { ...ISSUE, objectId: "c1" }),
      countChunksNaming(db, { accountId: ACCOUNT, source: "slack", objectId: "m1" }),
      countChunksNaming(db, { ...ISSUE, objectId: "issue-9" }),
      countChunksNaming(db, { ...ISSUE, accountId: OTHER_ACCOUNT }),
      countChunksNaming(db, { ...ISSUE, source: "github" })
    ]).toEqual([3, 1, 1, 0, 0, 0])
  })

  test("counts by the index of the objects chunks name, and reads no chunk", () => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })

    const plan = planOf(db, (noting) => countChunksNaming(noting, { accountId: ACCOUNT, source: "slack", objectId: "m1" }))

    expect(plan).toBe("SEARCH chunk_object USING COVERING INDEX chunk_object_object (account_id=? AND source=? AND object_id=?)")
  })
})

describe("deleteChunksNaming", () => {
  const M1 = { accountId: ACCOUNT, source: "slack", objectId: "m1" }
  const STRETCH = "window:C-launch:2026-10-10T09:00:00.000Z"
  const spanOf = (objectId: string): ChunkSpan => ({ objectId, eventSeq: 4, start: 0, end: 42 })
  const ids = (db: Db): string[] => db.all<{ id: string }>("SELECT id FROM chunk ORDER BY rowid").map((chunk) => chunk.id)

  // The other thread's reply has an id that begins as the object's does.
  test("deletes each chunk that names the object in a span, and each whose title was taken from it, and no other", () => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, id: "opens the thread", ordinal: 0, spans: [spanOf("m1"), spanOf("m2")], titleObjectId: "m1" })
    writeChunk(db, { ...CHUNK, id: "later in the thread", ordinal: 1, spans: [spanOf("m3")], titleObjectId: "m1" })
    writeChunk(db, { ...CHUNK, id: "a stretch it had left", unitKey: STRETCH, ordinal: 0, spans: [spanOf("m4"), spanOf("m1")] })
    writeChunk(db, { ...CHUNK, id: "later in that stretch", unitKey: STRETCH, ordinal: 1, spans: [spanOf("m5")] })
    writeChunk(db, { ...CHUNK, id: "another thread", unitKey: "thread:m7", ordinal: 0, spans: [spanOf("m10")], titleObjectId: "m7" })

    deleteChunksNaming(db, M1)

    expect(ids(db)).toEqual(["later in that stretch", "another thread"])
    expect(names(db)).toEqual([...named(4, "m5"), ...named(5, "m10", "m7")])
    assertIndexInStep(db)
  })

  test("returns the key of each unit a chunk went from once, however many went from it, and none where no chunk names the object", () => {
    const { db } = openBench()
    for (const ordinal of [0, 1, 2]) writeChunk(db, { ...CHUNK, id: `part ${ordinal} of the thread`, ordinal, titleObjectId: "m1" })
    writeChunk(db, { ...CHUNK, id: "a stretch it had left", unitKey: STRETCH, ordinal: 0, spans: [spanOf("m1")] })

    const ofNone = deleteChunksNaming(db, { ...M1, objectId: "m9" })
    const held = ids(db).length
    const units = deleteChunksNaming(db, M1)

    expect([ofNone, held]).toEqual([[], 4])
    expect(units.toSorted()).toEqual(["thread:m1", STRETCH])
    expect(deleteChunksNaming(db, M1)).toEqual([])
  })

  test("deletes for the account and the source it is asked for alone: an object of that id elsewhere keeps the chunks that name it", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const byTitle = { ordinal: 3, spans: [], titleObjectId: "m1" }
    writeChunk(db, { ...CHUNK, id: "asked for" })
    writeChunk(db, { ...CHUNK, id: "of another source", source: "teams" })
    writeChunk(db, { ...CHUNK, ...byTitle, id: "of another source, by its title", source: "teams" })
    writeChunk(db, { ...CHUNK, id: "of another account", accountId: OTHER_ACCOUNT })
    writeChunk(db, { ...CHUNK, ...byTitle, id: "of another account, by its title", accountId: OTHER_ACCOUNT })

    expect(deleteChunksNaming(db, M1)).toEqual(["thread:m1"])

    expect(ids(db)).toEqual([
      "of another source",
      "of another source, by its title",
      "of another account",
      "of another account, by its title"
    ])
    expect(db.all("SELECT chunk_rowid AS chunk FROM chunk_object WHERE object_id = 'm1' ORDER BY chunk_rowid")).toEqual([
      { chunk: 2 },
      { chunk: 3 },
      { chunk: 4 },
      { chunk: 5 }
    ])
  })

  test("takes each chunk's vector and its place in the embedding queue with it, and leaves those of the chunks that stay", () => {
    const { db } = openVectorBench()
    const index = wordIndex(db)
    const item = embedded(db, index, chunkOf("keys are rotated every quarter", { spans: [spanOf("doc-keys")] }))
    const stays = embedded(db, index, chunkOf("lunch is pizza on friday", { spans: [spanOf("doc-lunch")] }))
    // Titled after the item, and with a vector as the item's own chunk has one: two chunks go, each with its vector.
    const titled = embedded(db, index, chunkOf("vault is booked for friday", { titleObjectId: "doc-keys" }))
    const waiting = [chunkOf("staging keys are done", { titleObjectId: "doc-keys" }), chunkOf("rollout starts on monday")]
    for (const chunk of waiting) {
      writeChunk(db, chunk)
      queueUnit(db, index, chunk, at(1))
    }
    const [note, rollout] = waiting.map((chunk) => rowidOf(db, chunk.id))
    const held = () => ({
      vectors: storedVectors(db, index).map((vector) => vector.rowid),
      whole: fullVectorRows(db, index),
      noted: embeddings(db).map((row) => row.chunkRowid),
      queued: queued(db).map((row) => row.chunkRowid)
    })
    const before = held()

    deleteChunksNaming(db, { accountId: ACCOUNT, source: "gdrive", objectId: "doc-keys" })

    expect(before).toEqual({
      vectors: [item, stays, titled],
      whole: [item, stays, titled],
      noted: [item, stays, titled],
      queued: [note, rollout]
    })
    expect(held()).toEqual({ vectors: [stays], whole: [stays], noted: [stays], queued: [rollout] })
    expect(ids(db)).toEqual(["lunch", "rollout"])
  })

  test("an object that 101 chunks name loses them all, and the full-text index is in step", () => {
    const { db } = openBench()
    const tracked = { ...CHUNK, source: "linear", ordinal: 0 }
    const comments = Array.from({ length: 100 }, (_, n) => `comment-${n}`)
    writeChunk(db, { ...tracked, id: "the item", unitKey: "object:issue-1", title: "OPS-7 Zebrafinch quorum", spans: [spanOf("issue-1")] })
    for (const id of comments) {
      const comment = { id, unitKey: `object:${id}`, title: "Comment on OPS-7 Zebrafinch quorum", spans: [spanOf(id)] }
      writeChunk(db, { ...tracked, ...comment, titleObjectId: "issue-1" })
    }
    writeChunk(db, {
      ...tracked,
      id: "another item",
      unitKey: "object:issue-2",
      title: "OPS-8 Order the badge printer",
      spans: [spanOf("issue-2")]
    })
    const before = search(db, "zebrafinch").length

    const units = deleteChunksNaming(db, { accountId: ACCOUNT, source: "linear", objectId: "issue-1" })

    expect(before).toBe(101)
    expect(units.toSorted()).toEqual(["issue-1", ...comments].map((id) => `object:${id}`).toSorted())
    expect(ids(db)).toEqual(["another item"])
    expect(search(db, "zebrafinch")).toEqual([])
    expect(names(db)).toEqual([{ chunk: 102, accountId: ACCOUNT, source: "linear", objectId: "issue-2" }])
    assertIndexInStep(db)
  })

  test("finds the names by the account, the source and the object, and each chunk by its row", () => {
    const { db } = openBench()
    writeChunk(db, { ...CHUNK, titleObjectId: "m0" })
    writeChunk(db, { ...CHUNK, id: "decaf", ordinal: 3, spans: [] })

    const plan = planOf(db, (noting) => deleteChunksNaming(noting, M1))
    const statements = plan.split(" || ")
    const [finding] = statements
    const deletion = statements.at(-1)

    expect(ids(db)).toEqual(["decaf"])
    expect(finding?.split(" | ")).toEqual([
      "SEARCH chunk USING INTEGER PRIMARY KEY (rowid=?)",
      "LIST SUBQUERY 1",
      "SEARCH chunk_object USING COVERING INDEX chunk_object_object (account_id=? AND source=? AND object_id=?)"
    ])
    // Each chunk found goes by its row. The last four steps are the engine's own: what refers to a deleted chunk goes with it, found
    // by the chunk's row.
    expect(deletion?.split(" | ")).toEqual([
      "SEARCH chunk USING INTEGER PRIMARY KEY (rowid=?)",
      "LIST SUBQUERY 1",
      "SCAN json_each VIRTUAL TABLE INDEX 1:",
      "SEARCH note_queue USING INTEGER PRIMARY KEY (rowid=?)",
      "SEARCH chunk_reading USING INTEGER PRIMARY KEY (rowid=?)",
      "SEARCH embed_queue USING COVERING INDEX sqlite_autoindex_embed_queue_1 (chunk_rowid=?)",
      "SEARCH chunk_embedding USING COVERING INDEX sqlite_autoindex_chunk_embedding_1 (chunk_rowid=?)"
    ])
    // Asked of the chunks themselves, the account and the source are answered by walking every chunk of the account's source.
    expect(plan).not.toMatch(/sqlite_autoindex_chunk_2|SCAN chunk(_object)?\b/)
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
