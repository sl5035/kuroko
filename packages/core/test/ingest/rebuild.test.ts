import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { deriveUnit } from "../../src/ingest/derive"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { isoTime } from "../../src/ingest/encoding"
import { factDerivationHandlers, FACTS_JOB } from "../../src/ingest/facts"
import { drain, type RunSummary } from "../../src/ingest/jobs"
import { REBUILD_PAGE_SIZE, rebuildChunks, rebuildTimeline, type TimelineRebuild } from "../../src/ingest/rebuild"
import { syncStream } from "../../src/ingest/sync"
import { hasUnit, unitKeyOf } from "../../src/ingest/units"
import { searchKeyword } from "../../src/index/keyword"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { seededRandom } from "../../src/platform/random"
import { insertClaim, readPlacement, writeChunk, type ChunkRow, type FactKey, type ObjectRef, type UnitRef } from "../../src/store"
import { createTestPlatform, FakeClock, MemoryLogger } from "../../src/testing/index"
import { said } from "../ledger/support"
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
  MINUTE,
  NEVER,
  openBench,
  OTHER_ACCOUNT,
  person,
  removal,
  rows,
  search,
  TurnCountingClock,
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

/** A clock on which each turn of the event loop takes a millisecond, so that a rebuild's logged duration counts the turns it gave. */
class MillisecondTurnClock extends FakeClock {
  override turn(): Promise<void> {
    this.advance(1)
    return super.turn()
  }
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
    const clock = new MillisecondTurnClock(bench.clock.now())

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

describe("rebuildTimeline", () => {
  /** Two people of the made-up tracker, by the ids its events name them by. */
  const MAYA = personRef("linear", "u-maya")
  const THEO = personRef("linear", "u-theo")
  /** Maya hands an issue to Theo at minute 1. */
  const HAND_OVER: PayloadOf<"issue">["changes"][number] = {
    field: "assignee",
    from: "Maya Okafor",
    to: "Theo Brandt",
    at: at(1),
    actorRef: MAYA,
    fromRef: MAYA,
    toRef: THEO
  }
  /** The issues of a bench of six, by their numbers, and the keys of their facts: each one's owner and state. */
  const SIX = [1, 2, 3, 4, 5, 6]
  const KEYS_OF_SIX = 12
  /** What no log record may hold of the six: their keys, their title's words, the names of their people, their ids and their subjects'. */
  const WORDS_OF_SIX = [
    ...SIX.map((n) => `ENG-20${n}`),
    "Rotate",
    "signing",
    "Maya",
    "Okafor",
    "Theo",
    "Brandt",
    "Whitlock",
    ...SIX.map((n) => itemOf(n).objectId),
    ...SIX.map(subjectOf)
  ]

  /** Issue `n` of the six as its tracker had it at a minute: Maya's and to do, and Theo's from minute 1, when she handed it to him. */
  function ticket(n: number, minute: number, more: Partial<PayloadOf<"issue">> = {}): SourceEvent {
    const handedOver = minute >= 1
    const payload: Partial<PayloadOf<"issue">> = {
      key: `ENG-20${n}`,
      fields: { status: "Todo", assignee: handedOver ? "Theo Brandt" : "Maya Okafor" },
      refs: { assignee: [handedOver ? THEO : MAYA], status: "s-todo" },
      statusCategory: "todo",
      changes: handedOver ? [HAND_OVER] : []
    }
    return issue(itemOf(n).objectId, { ...payload, ...more }, { occurredAt: at(minute) })
  }

  function itemOf(n: number): ObjectRef {
    return { accountId: ACCOUNT, source: "linear", objectId: `issue-${n}` }
  }

  function subjectOf(n: number): string {
    return entityIdOf(itemOf(n))
  }

  /** Reads the facts of every item whose reading waits in the queue. */
  function readQueuedFacts(bench: Bench): Promise<RunSummary> {
    return drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })
  }

  /** A bench whose six issues were each appended in two versions a minute apart, and read by their jobs at the minute of each. */
  async function sixIssues(): Promise<Bench> {
    const bench = openBench()
    for (const minute of [0, 1]) {
      bench.clock.advance(Date.parse(at(minute)) - bench.clock.now())
      const versions = SIX.map((n) => ticket(n, minute))
      append(bench, versions)
      await readQueuedFacts(bench)
    }
    return bench
  }

  /** Loads what the small workspace holds by the bench's clock, cuts its units, and reads the facts of its items. */
  async function loadAndRead(bench: Bench): Promise<void> {
    await load(bench)
    await readQueuedFacts(bench)
  }

  /** A bench that loaded the small workspace three times as it happened: by the fifth of October, by the eleventh, and after it all. */
  async function grownWorkspace(): Promise<Bench> {
    const bench = openBench(new FakeClock(Date.parse("2026-10-05T00:00:00.000Z")))
    await loadAndRead(bench)
    for (const until of [Date.parse("2026-10-11T00:00:00.000Z"), clockAfter(SMALL_WORKSPACE).now()]) {
      bench.clock.advance(until - bench.clock.now())
      await loadAndRead(bench)
    }
    return bench
  }

  /** Every row, each column of it, of what the timeline is made of: the claims, the versions of facts, and the links between them. */
  function timelineRows({ db }: Bench): { claims: unknown[]; facts: unknown[]; links: unknown[] } {
    return {
      claims: db.all("SELECT * FROM claim ORDER BY id"),
      facts: db.all("SELECT * FROM fact ORDER BY id"),
      links: db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role")
    }
  }

  /** Every believed version, each column of it, in the order of key and start. */
  function believedRows({ db }: Bench): Record<string, unknown>[] {
    return db.all("SELECT * FROM fact WHERE retracted_at IS NULL ORDER BY subject_id, predicate, valid_from, episode_id")
  }

  /** What a rebuild answers that read so many items and keys and found each as the log gives it. */
  function nothingDiffered(items: number, keys: number): TimelineRebuild {
    return {
      items,
      itemsReplaced: 0,
      itemsOwed: 0,
      keysChangedByItems: 0,
      keys,
      keysRewritten: 0,
      versionsRetracted: 0,
      versionsInserted: 0,
      versionsRelinked: 0,
      failed: 0
    }
  }

  /** The lines a log holds at warn, each by its event and its fields. */
  function warnings(logger: MemoryLogger): { event: string; fields: unknown }[] {
    return logger.records.filter((record) => record.level === "warn").map(({ event, fields }) => ({ event, fields }))
  }

  /** What the store holds of issue `n`: its entity, the claims read from it or said of it, the versions of its facts, and its names. */
  function heldOf({ db }: Bench, n: number): Record<string, unknown[]> {
    const subject = subjectOf(n)
    return {
      entity: db.all("SELECT id FROM entity WHERE id = ?", subject),
      claims: db.all("SELECT id FROM claim WHERE subject_id = ? OR object_id = ?", subject, itemOf(n).objectId),
      facts: db.all("SELECT id FROM fact WHERE subject_id = ?", subject),
      names: db.all("SELECT alias FROM alias WHERE target_kind = 'entity' AND target_id = ?", subject)
    }
  }

  test("finds a store whose facts were read as its log grew as the log gives it, and writes nothing: every row stays, ids and times too", async () => {
    const bench = await grownWorkspace()
    const before = timelineRows(bench)

    const rebuilt = await rebuildTimeline(bench)

    expect(bench.db.all("SELECT id FROM fact WHERE retracted_at IS NOT NULL").length).toBeGreaterThan(0)
    // Two issues and a pull request; seven keys: each issue's owner, state and due date, and the pull request's state.
    expect(rebuilt).toEqual(nothingDiffered(3, 7))
    expect(timelineRows(bench)).toEqual(before)
  })

  test("leaves believed of such a store what a store believes that read the whole log at once, but for when it came to believe it", async () => {
    const grown = await grownWorkspace()
    const whole = openBench(clockAfter(SMALL_WORKSPACE))
    await loadAndRead(whole)
    const unrecorded = (rows: Record<string, unknown>[]): unknown[] => {
      return rows.map(({ id: _id, recorded_at: _recordedAt, retracted_at: _retractedAt, ...row }) => row)
    }

    await rebuildTimeline(grown)

    expect(believedRows(whole)).not.toEqual([])
    expect(unrecorded(believedRows(grown))).toEqual(unrecorded(believedRows(whole)))
  })

  test("logs what it read and found in counts, and how long it took, never in content", async () => {
    const bench = await grownWorkspace()
    const logger = new MemoryLogger()
    const clock = new MillisecondTurnClock(bench.clock.now())
    const subjects = bench.db.all<{ id: string }>("SELECT id FROM entity").map((entity) => entity.id)

    await rebuildTimeline({ ...bench, clock, logger })

    // A millisecond for each of the three items and the seven keys, and for the one page of either.
    expect(logger.records).toEqual([
      { level: "info", scope: "ingest", event: "timeline_rebuilt", fields: { ...nothingDiffered(3, 7), durationMs: 12 } }
    ])
    logger.assertNoContent(["ENG-101", "ENG-102", "tallybrook", "ledger", "Okafor", "Brandt", ...subjects])
  })

  test("finds damage of five kinds and puts it right, counting and logging in numbers what it read anew and what it wrote again", async () => {
    const bench = await sixIssues()
    const believed = believedRows(bench)
    bench.clock.advance(10 * MINUTE)
    const fifthOwner: FactKey = { subjectId: subjectOf(5), predicate: "owner" }
    // The first issue loses the believed version of its present owner, and the second the link of its first owner's version to its closer.
    bench.db.run(
      "DELETE FROM fact WHERE subject_id = ? AND predicate = 'owner' AND valid_to IS NULL AND retracted_at IS NULL",
      subjectOf(1)
    )
    bench.db.run(
      `DELETE FROM fact_claim WHERE role = 'closes'
       AND fact_id IN (SELECT id FROM fact WHERE subject_id = ? AND predicate = 'owner' AND retracted_at IS NULL)`,
      subjectOf(2)
    )
    // The third loses its claim of the hand-over, and the fourth's claims are named as if read under older rules.
    bench.db.run("DELETE FROM claim WHERE object_id = ? AND predicate = 'owner' AND effective_from = ?", itemOf(3).objectId, at(1))
    bench.db.run("UPDATE claim SET derivation_id = 'read-under-older-rules' WHERE object_id = ?", itemOf(4).objectId)
    // The fifth's own record is taken to name a third owner a minute after the hand-over, folded as a reading folds what it stores.
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(2), key: fifthOwner, object: itemOf(5) }))
    recomputeKey(bench.db, fifthOwner, isoTime(bench.clock.now()))
    const logger = new MemoryLogger()
    const told: string[][] = []

    const rebuilt = await rebuildTimeline({ ...bench, logger, onFactsChanged: (subjectIds) => void told.push(subjectIds) })

    expect(rebuilt).toEqual({
      items: 6,
      itemsReplaced: 3,
      itemsOwed: 0,
      keysChangedByItems: 1,
      keys: KEYS_OF_SIX,
      keysRewritten: 2,
      versionsRetracted: 0,
      versionsInserted: 1,
      versionsRelinked: 1,
      failed: 0
    })
    // Each issue's record gives three claims: Maya's ownership, Theo's, and the state. The keys come in the order of their subjects' ids.
    expect(warnings(logger)).toEqual([
      { event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored: 2, read: 3 } },
      { event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored: 3, read: 3 } },
      { event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored: 4, read: 3 } },
      { event: "timeline_key_differs", fields: { predicate: "owner", retracted: 0, inserted: 0, relinked: 1 } },
      { event: "timeline_key_differs", fields: { predicate: "owner", retracted: 0, inserted: 1, relinked: 0 } }
    ])
    // A relink, and an item read anew whose facts stayed, change nothing a client read.
    expect(told).toEqual([[subjectOf(5)], [subjectOf(1)]])
    // Believed again as before, but for the two versions of an owner that were stored anew: rows and record times of their own.
    const renewed = (row: Record<string, unknown>): boolean => {
      return row.predicate === "owner" && row.valid_to === null && [subjectOf(1), subjectOf(5)].includes(String(row.subject_id))
    }
    const renewedAt = isoTime(bench.clock.now())
    expect(believedRows(bench)).toEqual(
      believed.map((row) => (renewed(row) ? { ...row, id: expect.any(Number), recorded_at: renewedAt } : row))
    )
    expect(bench.db.all("SELECT retract_reason AS reason FROM fact WHERE value_key = 'sam'")).toEqual([{ reason: "gone" }])
    logger.assertNoContent(WORDS_OF_SIX)
    expect(await rebuildTimeline(bench)).toEqual(nothingDiffered(6, KEYS_OF_SIX))
  })

  test("retracts as gone a believed version that no claim gives any more, and counts, logs and tells of it as of a key written again", async () => {
    const bench = await sixIssues()
    const due: FactKey = { subjectId: subjectOf(6), predicate: "due_date" }
    const chatMessage: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "message-1" }
    insertClaim(bench.db, said({ value: "2026-11-14", kind: "date", at: at(3), tier: 2, key: due, object: chatMessage }))
    recomputeKey(bench.db, due, isoTime(bench.clock.now()))
    bench.clock.advance(10 * MINUTE)
    // The message's claim taken away by hand: the version it opened is believed still, and only folding its key again can find that.
    bench.db.run("DELETE FROM claim WHERE object_id = ?", chatMessage.objectId)
    const logger = new MemoryLogger()
    const told: string[][] = []

    const rebuilt = await rebuildTimeline({ ...bench, logger, onFactsChanged: (subjectIds) => void told.push(subjectIds) })

    expect(rebuilt).toEqual({ ...nothingDiffered(6, KEYS_OF_SIX + 1), keysRewritten: 1, versionsRetracted: 1 })
    expect(warnings(logger)).toEqual([
      { event: "timeline_key_differs", fields: { predicate: "due_date", retracted: 1, inserted: 0, relinked: 0 } }
    ])
    expect(told).toEqual([[subjectOf(6)]])
    expect(bench.db.all("SELECT retracted_at AS at, retract_reason AS reason FROM fact WHERE predicate = 'due_date'")).toEqual([
      { at: isoTime(bench.clock.now()), reason: "gone" }
    ])
    logger.assertNoContent(["2026-11-14", chatMessage.objectId, ...WORDS_OF_SIX])
    expect(await rebuildTimeline(bench)).toEqual(nothingDiffered(6, KEYS_OF_SIX + 1))
  })

  test("folds the claims a model read with the rest and finds them as they were folded: they are no item's, and are never read again", async () => {
    const bench = await sixIssues()
    const messageOf = (objectId: string): ObjectRef => ({ accountId: ACCOUNT, source: "slack", objectId })
    const due: FactKey = { subjectId: subjectOf(6), predicate: "due_date" }
    const owner: FactKey = { subjectId: subjectOf(6), predicate: "owner" }
    // Written in a chat, one tier below the tracker's own word, each message an object of its own.
    insertClaim(bench.db, said({ value: "2026-11-14", kind: "date", at: at(3), tier: 2, key: due, object: messageOf("message-1") }))
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(4), tier: 2, key: owner, object: messageOf("message-2") }))
    for (const key of [due, owner]) recomputeKey(bench.db, key, isoTime(bench.clock.now()))
    const before = timelineRows(bench)

    // Handed no model: what a model read is a recorded input, which a rebuild folds and never reads again.
    const rebuilt = await rebuildTimeline(bench)

    // The sixth issue's due date is a key of the timeline only by what a model read.
    expect(rebuilt).toEqual(nothingDiffered(6, KEYS_OF_SIX + 1))
    expect(timelineRows(bench)).toEqual(before)
  })

  test("counts as failed a key it cannot fold, which keeps what it had, logs its error's name and nothing else of it, and folds every other", async () => {
    const bench = await sixIssues()
    const wombat: FactKey = { subjectId: subjectOf(6), predicate: "wombat" }
    // As a model's reply might name one: under a message, which is no item.
    const message = { accountId: ACCOUNT, source: "slack", objectId: "message-1" }
    insertClaim(bench.db, said({ value: "yes", kind: "text", at: at(3), tier: 2, key: wombat, object: message }))
    const before = timelineRows(bench)
    const logger = new MemoryLogger()

    const rebuilt = await rebuildTimeline({ ...bench, logger })

    expect(rebuilt).toEqual({ ...nothingDiffered(6, KEYS_OF_SIX), failed: 1 })
    expect(warnings(logger)).toEqual([{ event: "timeline_rebuild_failed", fields: { error: "KurokoError" } }])
    expect(timelineRows(bench)).toEqual(before)
  })

  test("counts as failed an item it cannot read again, which keeps the claims it had, and logs its account and its error's name alone", async () => {
    const bench = await sixIssues()
    const wombat: FactKey = { subjectId: subjectOf(6), predicate: "wombat" }
    // The same claim under the sixth issue's own object: reading the issue again folds the key of every claim it replaces.
    insertClaim(bench.db, said({ value: "yes", kind: "text", at: at(3), tier: 2, key: wombat, object: itemOf(6) }))
    const before = timelineRows(bench)
    const logger = new MemoryLogger()

    const rebuilt = await rebuildTimeline({ ...bench, logger })

    expect(rebuilt).toEqual({ ...nothingDiffered(5, KEYS_OF_SIX), failed: 2 })
    expect(warnings(logger)).toEqual([
      { event: "timeline_rebuild_failed", fields: { accountId: ACCOUNT, error: "KurokoError" } },
      { event: "timeline_rebuild_failed", fields: { error: "KurokoError" } }
    ])
    expect(timelineRows(bench)).toEqual(before)
    logger.assertNoContent(["wombat", ...WORDS_OF_SIX])
  })

  test("leaves an item whose reading waits in the queue to that reading, counted apart: once read, a rebuild finds it as the log gives it", async () => {
    const bench = await sixIssues()
    bench.clock.advance(MINUTE)
    const begun: PayloadOf<"issue">["changes"][number] = {
      field: "status",
      from: "Todo",
      to: "In Progress",
      at: at(2),
      actorRef: THEO,
      fromRef: "s-todo",
      toRef: "s-doing",
      fromCategory: "todo",
      toCategory: "started"
    }
    const third = ticket(6, 2, {
      fields: { status: "In Progress", assignee: "Theo Brandt" },
      refs: { assignee: [THEO], status: "s-doing" },
      statusCategory: "started",
      changes: [HAND_OVER, begun]
    })
    // As during a sync: the reading of the third version is queued, and has not run.
    append(bench, [third])
    const before = timelineRows(bench)
    const logger = new MemoryLogger()

    const rebuilt = await rebuildTimeline({ ...bench, logger })

    expect(rebuilt).toEqual({ ...nothingDiffered(5, KEYS_OF_SIX), itemsOwed: 1 })
    expect(timelineRows(bench)).toEqual(before)
    expect(warnings(logger)).toEqual([])
    expect(await readQueuedFacts(bench)).toEqual({ done: 1, failed: 0 })
    expect(await rebuildTimeline(bench)).toEqual(nothingDiffered(6, KEYS_OF_SIX))
  })

  test.each([
    ["200 of each, in one page", 200, 1],
    ["201 of each, in two pages", 201, 2]
  ])(
    "reads items and keys a page of 200 at a time, each once, giving the event loop a turn after each and after each page: %s",
    async (_label, tickets, pages) => {
      const bench = openBench()
      const name = (number: number): string => String(number).padStart(4, "0")
      append(
        bench,
        Array.from({ length: tickets }, (_, n) => issue(`issue-${name(n)}`, { key: `ENG-${n}`, title: `Ticket ${n}` }))
      )
      await readQueuedFacts(bench)
      const clock = new (class extends TurnCountingClock {
        turnsAtFirstRead: number | undefined
        // A rebuild reads the time first to date the first key it folds: an item found as the log gives it asks for none.
        override now(): number {
          this.turnsAtFirstRead ??= this.turns
          return super.now()
        }
      })(bench.clock.now())

      const rebuilt = await rebuildTimeline({ ...bench, clock })

      // One key each, its state: none of them names its owner by a person's id.
      expect(rebuilt).toEqual(nothingDiffered(tickets, tickets))
      // One turn for each item, and one for each page of them; then as many for the keys.
      expect(clock.turnsAtFirstRead).toBe(tickets + pages)
      expect(clock.turns).toBe(2 * (tickets + pages))
    }
  )

  test("leaves an account on its way out to its removal: none of its items or keys is read, counted or written, not even as owed", async () => {
    const bench = await sixIssues()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [ticket(1, 0), ticket(2, 0)], { accountId: OTHER_ACCOUNT })
    await readQueuedFacts(bench)
    // A newer version whose reading still waits when the removal is asked for: the account's leaving keeps it out of every count, owed too.
    append(bench, [ticket(1, 1)], { accountId: OTHER_ACCOUNT })
    // What a rebuild would put right were it to read them: claims named as by older rules, and believed versions gone.
    bench.db.run("UPDATE claim SET derivation_id = 'read-under-older-rules' WHERE account_id = ?", OTHER_ACCOUNT)
    bench.db.run(
      "DELETE FROM fact WHERE retracted_at IS NULL AND subject_id IN (SELECT id FROM entity WHERE account_id = ?)",
      OTHER_ACCOUNT
    )
    disconnectAccount(bench, OTHER_ACCOUNT)
    expect(bench.db.all("SELECT status FROM job WHERE kind = ?", FACTS_JOB)).toEqual([{ status: "pending" }])
    const before = timelineRows(bench)

    const rebuilt = await rebuildTimeline(bench)

    expect(rebuilt).toEqual(nothingDiffered(6, KEYS_OF_SIX))
    expect(timelineRows(bench)).toEqual(before)
  })

  test("reads an issue its source deleted like a live one and finds it as its deletion left it: no row comes back or changes", async () => {
    const bench = await sixIssues()
    bench.clock.advance(2 * MINUTE)
    append(bench, [removal("tombstone", ticket(3, 1), at(3))])
    await readQueuedFacts(bench)
    expect(heldOf(bench, 3)).toEqual({ entity: [], claims: [], facts: [], names: [] })
    const everyRow = (): unknown[] => [
      timelineRows(bench),
      ...["entity", "alias", "identity", "principal"].map((table) => bench.db.all(`SELECT * FROM ${table} ORDER BY rowid`))
    ]
    const before = everyRow()

    const rebuilt = await rebuildTimeline(bench)

    // Each of the six is read, live or not; the deleted one's two keys went with it.
    expect(rebuilt).toEqual(nothingDiffered(6, KEYS_OF_SIX - 2))
    expect(everyRow()).toEqual(before)
  })

  test("leaves an issue deleted while it runs to the reading its deletion queued, counted apart: then nothing of it is left", async () => {
    const bench = await sixIssues()
    bench.clock.advance(2 * MINUTE)
    const clock = new TurnHoldingClock(bench.clock.now())
    const logger = new MemoryLogger()
    const state = { over: false }

    const rebuilding = rebuildTimeline({ ...bench, clock, logger }).finally(() => (state.over = true))
    let turnsLetGo = 0
    while (!state.over) {
      await eventLoopTurn()
      if (clock.waiting === 0) continue
      // The first issue is read and the rebuild gives way: the fourth is deleted at its source before its own turn comes.
      if (turnsLetGo === 0) append(bench, [removal("tombstone", ticket(4, 1), at(3))])
      turnsLetGo += 1
      clock.release()
    }

    expect(await rebuilding).toEqual({ ...nothingDiffered(5, KEYS_OF_SIX - 2), itemsOwed: 1 })
    expect(await readQueuedFacts(bench)).toEqual({ done: 1, failed: 0 })
    expect(heldOf(bench, 4)).toEqual({ entity: [], claims: [], facts: [], names: [] })
    logger.assertNoContent(WORDS_OF_SIX)
    expect(await rebuildTimeline(bench)).toEqual(nothingDiffered(6, KEYS_OF_SIX - 2))
  })

  test("retracts as gone a value a defect had left believed of an issue its source deleted, which stays as retracted history", async () => {
    const bench = await sixIssues()
    bench.clock.advance(2 * MINUTE)
    append(bench, [removal("tombstone", ticket(3, 1), at(3))])
    await readQueuedFacts(bench)
    // A defect: the deleted issue's entity outlasts its erasure, with an owner claim of the issue's own and the version folded from it.
    const owner: FactKey = {
      subjectId: ensureEntity(bench.db, { ...itemOf(3), type: "issue", label: "ENG-203" }, at(0)),
      predicate: "owner"
    }
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(2), key: owner, object: itemOf(3) }))
    recomputeKey(bench.db, owner, isoTime(bench.clock.now()))
    bench.clock.advance(10 * MINUTE)
    const logger = new MemoryLogger()

    const rebuilt = await rebuildTimeline({ ...bench, logger })

    // Read anew, the deleted issue gives no claim, so the one left goes and its value is believed no more. The retracted
    // version keeps the owner key in the timeline, so it is folded with the ten keys of the other five.
    expect(rebuilt).toEqual({ ...nothingDiffered(6, KEYS_OF_SIX - 1), itemsReplaced: 1, keysChangedByItems: 1 })
    expect(warnings(logger)).toEqual([{ event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored: 1, read: 0 } }])
    expect(
      bench.db.all(
        "SELECT value_text AS value, retracted_at AS at, retract_reason AS reason FROM fact WHERE subject_id = ?",
        owner.subjectId
      )
    ).toEqual([{ value: "Sam Whitlock", at: isoTime(bench.clock.now()), reason: "gone" }])
    expect(heldOf(bench, 3).claims).toEqual([])
    logger.assertNoContent(WORDS_OF_SIX)
    expect(await rebuildTimeline(bench)).toEqual(nothingDiffered(6, KEYS_OF_SIX - 1))
  })
})
