import { describe, expect, test } from "vitest"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { deriveUnit } from "../../src/ingest/derive"
import { syncStream } from "../../src/ingest/sync"
import { unitKeyOf } from "../../src/ingest/units"
import { seededRandom } from "../../src/platform/random"
import { readPlacement, type UnitRef } from "../../src/store"
import { createTestPlatform, FakeClock } from "../../src/testing/index"
import { clockAfter, SMALL_WORKSPACE } from "../server/support"
import { ACCOUNT, assertIndexInStep, deriveQueued, openBench, type Bench } from "./support"

// Everything of a chunk but the row it lies in, which follows the order the units were derived in.
const CHUNK = `id, account_id, source, unit_key, ordinal, unit_kind, title, text, spans_json, text_hash, meta_hash, url, ts, visibility,
  derivation_id`

/** Loads what the small workspace holds by the bench's clock into the bench's account, and derives what that leaves stale. */
async function load(bench: Bench): Promise<void> {
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream })
  await deriveQueued(bench)
}

function chunks({ db }: Bench, columns = CHUNK): unknown[] {
  return db.all(`SELECT ${columns} FROM chunk ORDER BY id`)
}

/** The unit of every live object, as the heads alone tell them: no chunk and no queued job is asked. */
function unitsOfTheLiveObjects({ db }: Bench): UnitRef[] {
  const heads = db.all<{ source: string; objectId: string }>(
    "SELECT source, object_id AS objectId FROM object_head WHERE account_id = ? AND op = 'upsert' ORDER BY source, object_id",
    ACCOUNT
  )
  return heads.map(({ source, objectId }) => {
    const placement = readPlacement(db, { accountId: ACCOUNT, source, objectId })
    if (placement === undefined) throw new Error(`the live object ${objectId} has no placement`)
    return { accountId: ACCOUNT, source, unitKey: unitKeyOf(placement) }
  })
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

    expect(before).toHaveLength(33)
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
    expect(midway).toBeLessThan(33)
    expect(chunks(grown, told)).toEqual(asItGrew)
  })
})
