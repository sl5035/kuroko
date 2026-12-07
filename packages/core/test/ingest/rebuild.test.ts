import { describe, expect, test } from "vitest"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { deriveUnit } from "../../src/ingest/derive"
import { REBUILD_PAGE_SIZE, rebuildChunks } from "../../src/ingest/rebuild"
import { syncStream } from "../../src/ingest/sync"
import { hasUnit, unitKeyOf } from "../../src/ingest/units"
import { searchKeyword } from "../../src/index/keyword"
import { seededRandom } from "../../src/platform/random"
import { readPlacement, writeChunk, type ChunkRow, type UnitRef } from "../../src/store"
import { createTestPlatform, FakeClock } from "../../src/testing/index"
import { clockAfter, eventLoopTurn, SMALL_WORKSPACE } from "../server/support"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  at,
  connect,
  deriveQueued,
  issue,
  message,
  NEVER,
  openBench,
  OTHER_ACCOUNT,
  person,
  rows,
  search,
  TurnHoldingClock,
  type Bench
} from "./support"

// Everything of a chunk but the row it lies in, which follows the order the units were derived in.
const CHUNK = `id, account_id, source, unit_key, ordinal, unit_kind, title, text, spans_json, text_hash, meta_hash, url, ts, visibility,
  derivation_id`

/** Loads what the small workspace holds by the bench's clock into the bench's account, and derives what that leaves stale. */
async function load(bench: Bench): Promise<void> {
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream, signal: NEVER })
  await deriveQueued(bench)
}

function chunks({ db }: Bench, columns = CHUNK): unknown[] {
  return db.all(`SELECT ${columns} FROM chunk ORDER BY id`)
}

function chunkIds({ db }: Bench): string[] {
  return db.all<{ id: string }>("SELECT id FROM chunk ORDER BY id").map((row) => row.id)
}

/** The unit of every live object, as the heads alone tell them: no chunk and no queued job is asked. */
function unitsOfTheLiveObjects({ db }: Bench): UnitRef[] {
  const heads = db.all<{ source: string; kind: string; objectId: string }>(
    "SELECT source, kind, object_id AS objectId FROM object_head WHERE account_id = ? AND op = 'upsert' ORDER BY source, object_id",
    ACCOUNT
  )
  // A person is stored and belongs to no unit.
  const placed = heads.filter(({ kind }) => hasUnit(kind))
  return placed.map(({ source, objectId }) => {
    const placement = readPlacement(db, { accountId: ACCOUNT, source, objectId })
    if (placement === undefined) throw new Error(`the live object ${objectId} has no placement`)
    return { accountId: ACCOUNT, source, unitKey: unitKeyOf(placement) }
  })
}

// A chunk no event accounts for: its unit is a document the log has never held.
const STRAY: ChunkRow = {
  id: "stray",
  accountId: ACCOUNT,
  source: "gdrive",
  unitKey: "doc:document:never-written",
  ordinal: 0,
  unitKind: "document",
  title: "Okapi notes",
  text: "Nobody wrote this down.",
  spans: [],
  textHash: "made-up-text-hash",
  metaHash: "made-up-meta-hash",
  url: null,
  ts: at(0),
  visibility: "public",
  derivationId: "made-up-derivation",
  titleObjectId: null
}

interface ChunkWrite {
  kind: "insert" | "update" | "delete"
  unit: string
  chunk: string
}

/** Notes every write to a chunk from now on, and returns what reads the notes: the kind of write, its unit and the chunk's id. */
function noteChunkWrites({ db }: Bench): () => ChunkWrite[] {
  const note = (kind: string, row: string): string =>
    `CREATE TRIGGER note_chunk_${kind} AFTER ${kind.toUpperCase()} ON chunk BEGIN
       INSERT INTO chunk_write (kind, unit, chunk) VALUES ('${kind}', ${row}.source || ' ' || ${row}.unit_key, ${row}.id);
     END;`
  db.exec(`CREATE TABLE chunk_write (rowid INTEGER PRIMARY KEY, kind TEXT NOT NULL, unit TEXT NOT NULL, chunk TEXT NOT NULL) STRICT;
    ${note("insert", "NEW")} ${note("update", "NEW")} ${note("delete", "OLD")}`)
  return () => db.all<ChunkWrite>("SELECT kind, unit, chunk FROM chunk_write ORDER BY rowid")
}

function shuffled<T>(items: T[], seed: number): T[] {
  const random = seededRandom(seed)
  return items
    .map((item) => ({ item, place: random.next() }))
    .sort((a, b) => a.place - b.place)
    .map(({ item }) => item)
}

describe("the chunks of a store", () => {
  const ORDERS: [string, (units: UnitRef[]) => UnitRef[]][] = [
    ["the order of their objects' ids", (units) => units],
    ["the reverse of it", (units) => units.toReversed()],
    ["an order drawn by lot", (units) => shuffled(units, 7)]
  ]

  test.each(ORDERS)("can be thrown away and derived again from the log, the units taken in %s", async (_order, order) => {
    const bench = openBench(clockAfter(SMALL_WORKSPACE))
    await load(bench)
    const before = chunks(bench)
    const units = unitsOfTheLiveObjects(bench)

    bench.db.run("DELETE FROM chunk")
    for (const unit of order(units)) deriveUnit(bench, unit)

    expect(before).toHaveLength(34)
    expect(new Set(units.map((unit) => unit.unitKey)).size).toBeGreaterThan(20)
    expect(chunks(bench)).toEqual(before)
    assertIndexInStep(bench.db)
  })

  test("derived as the log grew say what chunks derived from the whole log say, down to the versions they were cut from", async () => {
    // First what had happened by the middle of the workspace's five weeks, then the rest.
    const grown = openBench(new FakeClock(Date.parse("2026-10-21T13:03:00.000Z")))
    await load(grown)
    const midway = chunks(grown).length
    grown.clock.advance(clockAfter(SMALL_WORKSPACE).now() - grown.clock.now())
    await load(grown)
    // A derivation's id names the events its unit held when a chunk was last written, which differs for a chunk left as it was.
    const told = CHUNK.replace("derivation_id", "'left out' AS derivation_id")
    const asItGrew = chunks(grown, told)

    grown.db.run("DELETE FROM chunk")
    for (const unit of unitsOfTheLiveObjects(grown)) deriveUnit(grown, unit)

    expect(midway).toBeGreaterThan(5)
    expect(midway).toBeLessThan(34)
    expect(chunks(grown, told)).toEqual(asItGrew)
  })
})

describe("rebuildChunks", () => {
  /** A bench that has loaded the small workspace, after all of it happened. */
  async function loaded(): Promise<Bench> {
    const bench = openBench(clockAfter(SMALL_WORKSPACE))
    await load(bench)
    return bench
  }

  test("writes every chunk of an account once more, in the row it has: each is as it was, and the full-text index in step", async () => {
    const bench = await loaded()
    const before = rows(bench.db, "chunk")
    const writes = noteChunkWrites(bench)

    const rebuilt = await rebuildChunks(bench, ACCOUNT)

    expect(rebuilt).toEqual({ units: 29, chunks: 34, failed: 0 })
    expect(rows(bench.db, "chunk")).toEqual(before)
    expect(writes().map((write) => write.kind)).toEqual(before.map(() => "update"))
    expect(
      writes()
        .map((write) => write.chunk)
        .sort()
    ).toEqual(chunkIds(bench))
    expect(new Set(writes().map((write) => write.unit)).size).toBe(29)
    assertIndexInStep(bench.db)
  })

  test("leaves the full-text index's own rows as they are where a chunk's title and text are what the log gives", async () => {
    const bench = await loaded()
    const index = (): unknown[] =>
      ["chunk_fts_data", "chunk_fts_idx", "chunk_fts_docsize"].map((table) => bench.db.all(`SELECT * FROM ${table}`))
    const before = index()

    await rebuildChunks(bench, ACCOUNT)
    const afterOne = index()
    await rebuildChunks(bench, ACCOUNT)

    expect(afterOne).toEqual(before)
    expect(index()).toEqual(before)
  })

  test("takes no stored chunk at its word: a row that says something else than the log does is put right, in every column", async () => {
    const bench = await loaded()
    const before = rows(bench.db, "chunk")
    bench.db.run("UPDATE chunk SET title = 'Okapi notes', text = 'Nobody wrote this down.' WHERE unit_kind = 'document' AND ordinal = 0")
    bench.db.run(
      `UPDATE chunk SET id = 'stale ' || id, spans_json = '[]', derivation_id = 'stale', text_hash = 'stale', meta_hash = 'stale',
         url = NULL, ts = '2020-01-01T00:00:00.000Z', visibility = 'dm', unit_kind = 'window' WHERE unit_kind = 'issue'`
    )

    await rebuildChunks(bench, ACCOUNT)

    expect(rows(bench.db, "chunk")).toEqual(before)
    expect(search(bench.db, "okapi")).toEqual([])
    assertIndexInStep(bench.db)
  })

  test("deletes the chunks of a unit no live object belongs to, and cuts those of a unit that had lost them", async () => {
    const bench = await loaded()
    const before = chunks(bench)
    writeChunk(bench.db, STRAY)
    writeChunk(bench.db, { ...STRAY, id: "stray-thread", source: "slack", unitKey: "thread:message:C01/never-posted" })
    const lost = bench.db.run("DELETE FROM chunk WHERE unit_kind = 'meeting'").changes
    const found = search(bench.db, "okapi")

    const rebuilt = await rebuildChunks(bench, ACCOUNT)

    expect([lost, found]).toEqual([2, [STRAY.text, STRAY.text]])
    expect(rebuilt).toEqual({ units: 29, chunks: 34, failed: 0 })
    expect(chunks(bench)).toEqual(before)
    expect(search(bench.db, "okapi")).toEqual([])
    assertIndexInStep(bench.db)
  })

  test("touches the chunks of the account it is given and of no other", async () => {
    const bench = await loaded()
    connect(bench.db, OTHER_ACCOUNT)
    writeChunk(bench.db, { ...STRAY, accountId: OTHER_ACCOUNT })
    const writes = noteChunkWrites(bench)

    const rebuilt = await rebuildChunks(bench, ACCOUNT)
    const kept = search(bench.db, "okapi")
    const other = await rebuildChunks(bench, OTHER_ACCOUNT)

    expect(rebuilt).toMatchObject({ units: 29, chunks: 34 })
    expect(kept).toEqual([STRAY.text])
    expect(other).toEqual({ units: 0, chunks: 0, failed: 0 })
    expect(writes().filter((write) => write.chunk === STRAY.id)).toEqual([
      { kind: "delete", unit: "gdrive doc:document:never-written", chunk: "stray" }
    ])
    expect(await rebuildChunks(bench, "acct-nobody")).toEqual({ units: 0, chunks: 0, failed: 0 })
  })

  test("replaces the chunks in place, a unit at a time, and gives way after each: a search finds the same hits all the while", async () => {
    const bench = await loaded()
    const hits = (): string[] => searchKeyword(bench.db, { query: "billing migration webhook", limit: 50 }).map((hit) => hit.chunkId)
    const before = hits()
    const writes = noteChunkWrites(bench)
    const clock = new TurnHoldingClock(bench.clock.now())
    const state = { over: false }
    const steps: { units: number; hits: string[] }[] = []

    const rebuilding = rebuildChunks({ ...bench, clock }, ACCOUNT).finally(() => (state.over = true))
    let seen = 0
    while (!state.over) {
      await eventLoopTurn()
      // Whatever was written since the turn before this one was written without the event loop getting a turn.
      steps.push({
        units: new Set(
          writes()
            .slice(seen)
            .map((write) => write.unit)
        ).size,
        hits: hits()
      })
      seen = writes().length
      clock.release()
    }

    expect(await rebuilding).toMatchObject({ units: 29 })
    expect(before.length).toBeGreaterThan(20)
    expect(steps.filter((step) => step.units === 1)).toHaveLength(29)
    expect(steps.filter((step) => step.units > 1)).toEqual([])
    expect(steps.filter((step) => JSON.stringify(step.hits) !== JSON.stringify(before))).toEqual([])
  })

  test("reads an account larger than a page of its listings page by page, and still writes each chunk once", async () => {
    const bench = openBench()
    const tickets = REBUILD_PAGE_SIZE * 2 + 30
    const replies = REBUILD_PAGE_SIZE + 5
    const name = (number: number): string => String(number).padStart(4, "0")
    append(
      bench,
      Array.from({ length: tickets }, (_, n) => issue(`issue-${name(n)}`, { key: `ENG-${n}`, title: `Ticket ${n}` }))
    )
    // One unit whose members fill more than a page: the thread is met again on every page, and is to be cut once.
    append(bench, [
      message("m-root", { text: "Who is in?" }),
      ...Array.from({ length: replies }, (_, n) =>
        message(`m-${name(n)}`, { parentId: "m-root", createdAt: at(1, n % 60), text: `In, ${n}.` })
      )
    ])
    await deriveQueued(bench)
    const before = chunks(bench)
    // One stray before every unit of the account, as the listing of units goes, and one after them all.
    writeChunk(bench.db, { ...STRAY, id: "stray-first", source: "aardvark" })
    writeChunk(bench.db, { ...STRAY, id: "stray-last", source: "zebra" })
    const writes = noteChunkWrites(bench)

    const rebuilt = await rebuildChunks(bench, ACCOUNT)

    const updated = writes()
      .filter((write) => write.kind === "update")
      .map((write) => write.chunk)
    expect(rebuilt).toEqual({ units: tickets + 1, chunks: before.length, failed: 0 })
    expect(chunks(bench)).toEqual(before)
    expect(updated.toSorted()).toEqual(chunkIds(bench))
    expect(writes().filter((write) => write.kind !== "update")).toEqual([
      { kind: "delete", unit: "aardvark doc:document:never-written", chunk: "stray-first" },
      { kind: "delete", unit: "zebra doc:document:never-written", chunk: "stray-last" }
    ])
    assertIndexInStep(bench.db)
  })

  test("passes over a person, which is no unit and no chunk: its row of the log and its head stay what they were", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), person("u-maya")])
    await deriveQueued(bench)
    const stored = () => (["source_event", "object_head", "chunk"] as const).map((table) => rows(bench.db, table))
    const before = stored()

    const rebuilt = await rebuildChunks(bench, ACCOUNT)

    expect(rebuilt).toEqual({ units: 1, chunks: 1, failed: 0 })
    expect(before.map((table) => table.length)).toEqual([2, 2, 1])
    expect(stored()).toEqual(before)
  })

  test("a unit that cannot be derived fails alone: the rest is rebuilt, and the result and the log count it by its error's name", async () => {
    const bench = openBench()
    // The second message's time is no real instant, so the key of its unit cannot be read back.
    append(bench, [message("m1"), message("m2", { createdAt: "2026-13-45T25:61:61.000Z" }), issue("issue-1")])
    await deriveQueued(bench)
    const before = rows(bench.db, "chunk")
    bench.db.run("UPDATE chunk SET text = 'Nobody wrote this down.'")
    const logged = bench.logger.records.length

    const rebuilt = await rebuildChunks(bench, ACCOUNT)

    expect(rebuilt).toEqual({ units: 2, chunks: 2, failed: 1 })
    expect(rows(bench.db, "chunk")).toEqual(before)
    expect(bench.logger.records.slice(logged)).toEqual([
      { level: "warn", scope: "ingest", event: "rebuild_unit_failed", fields: { accountId: ACCOUNT, error: "KurokoError" } },
      {
        level: "info",
        scope: "ingest",
        event: "index_rebuilt",
        fields: { accountId: ACCOUNT, units: 2, chunks: 2, failed: 1, durationMs: 0 }
      }
    ])
  })

  test("logs what it rebuilt in counts and how long it took, never in content", async () => {
    const bench = await loaded()
    const logged = bench.logger.records.length
    const clock = new (class extends FakeClock {
      // Each turn of the event loop a rebuild waits for takes a millisecond here.
      override turn(): Promise<void> {
        this.advance(1)
        return super.turn()
      }
    })(bench.clock.now())

    await rebuildChunks({ ...bench, clock }, ACCOUNT)

    expect(bench.logger.records.slice(logged)).toEqual([
      {
        level: "info",
        scope: "ingest",
        event: "index_rebuilt",
        fields: { accountId: ACCOUNT, units: 29, chunks: 34, failed: 0, durationMs: 31 }
      }
    ])
    bench.logger.assertNoContent(["billing", "migration", "Okafor", "webhook", "ENG-101", "C01"])
  })

  test("gives the chunks that were left as they were while their unit grew the derivation one cut of the whole log gives them", async () => {
    const thread = [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday. ".repeat(140) }),
      message("m4", { parentId: "m1", createdAt: at(9), text: "Agreed." })
    ]
    // Written before the newest reply, so the thread's time stays what it was and its first chunks are left alone.
    const late = message("m3", { parentId: "m1", createdAt: at(5), text: "Tuesday works better." })
    const grown = openBench()
    append(grown, thread)
    await deriveQueued(grown)
    append(grown, [late])
    await deriveQueued(grown)
    const whole = openBench()
    append(whole, [...thread, late])
    await deriveQueued(whole)
    const asItGrew = rows(grown.db, "chunk")

    await rebuildChunks(grown, ACCOUNT)

    expect(asItGrew).toHaveLength(3)
    expect(asItGrew).not.toEqual(rows(whole.db, "chunk"))
    expect(rows(grown.db, "chunk")).toEqual(rows(whole.db, "chunk"))
  })
})
