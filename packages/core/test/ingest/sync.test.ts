import { describe, expect, test } from "vitest"
import type { Batch, Connector } from "../../src/connectors/contract"
import { syncStream } from "../../src/ingest/sync"
import { KurokoError } from "../../src/platform/errors"
import { readAccount, readStream, type SourceAccount } from "../../src/store"
import { eventLoopTurn } from "../server/support"
import {
  ACCOUNT,
  at,
  message,
  MINUTE,
  NEVER,
  openBench,
  pagedConnector,
  refuseObject,
  rows,
  SECOND,
  START,
  storedEvents,
  STREAM,
  TurnHoldingClock,
  type Bench
} from "./support"

const STREAM_REF = { accountId: ACCOUNT, stream: STREAM }
const PAGES = [
  [message("m1"), message("m2", { createdAt: at(1) })],
  [message("m3", { createdAt: at(2) })],
  [message("m4", { createdAt: at(3) })]
]

function account(bench: Bench): SourceAccount {
  const stored = readAccount(bench.db, ACCOUNT)
  if (stored === undefined) throw new Error("the bench has no account")
  return stored
}

function sync(bench: Bench, connector: Connector, signal = NEVER) {
  return syncStream(bench, { account: account(bench), connector, stream: STREAM, signal })
}

/** Returns what the promise rejects with, or undefined when it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  return undefined
}

describe("syncStream", () => {
  test("appends every batch the connector yields, keeps the last cursor and records the run", async () => {
    const bench = openBench()
    const { connector } = pagedConnector(PAGES)

    const result = await sync(bench, connector)

    expect(result).toEqual({ batches: 3, inserted: 4, duplicates: 0, failures: 0 })
    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m2", "m3", "m4"])
    expect(readStream(bench.db, STREAM_REF)).toEqual({ cursor: 3, windowEnd: at(0), lastOkAt: at(0), lastError: null, updatedAt: at(0) })
  })

  test("gives the connector no cursor on the first run, and afterwards the one stored last", async () => {
    const bench = openBench()
    const { connector, calls } = pagedConnector(PAGES)

    await sync(bench, connector)
    const second = await sync(bench, connector)

    expect(calls.map((call) => [call.stream, call.cursor])).toEqual([
      [STREAM, null],
      [STREAM, 3]
    ])
    expect(second).toEqual({ batches: 0, inserted: 0, duplicates: 0, failures: 0 })
  })

  test("hands the connector the very signal it was given, so that whoever calls the run off calls the read off", async () => {
    const bench = openBench()
    const { connector, calls } = pagedConnector(PAGES)
    const signal = new AbortController().signal

    await sync(bench, connector, signal)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.signal).toBe(signal)
  })

  test("fixes the window's end when the run starts, however long the run takes", async () => {
    const bench = openBench()
    bench.clock.advance(2 * MINUTE)
    const windows: string[] = []
    const storedMidway: unknown[] = []
    const slow: Connector = {
      ...pagedConnector([]).connector,
      async *sync(_stream, _cursor, window) {
        for (const [index, events] of PAGES.entries()) {
          windows.push(window.end)
          bench.clock.advance(30 * SECOND)
          yield { events, cursor: index, failures: [] }
          storedMidway.push(readStream(bench.db, STREAM_REF)?.windowEnd)
        }
      }
    }

    await sync(bench, slow)

    expect(windows).toEqual([at(2), at(2), at(2)])
    expect(storedMidway).toEqual([at(2), at(2), at(2)])
    expect(readStream(bench.db, STREAM_REF)).toMatchObject({ windowEnd: at(2), lastOkAt: at(3, 30), updatedAt: at(3, 30) })
    expect(bench.db.all("SELECT DISTINCT received_at AS receivedAt FROM source_event ORDER BY seq")).toEqual([
      { receivedAt: at(2, 30) },
      { receivedAt: at(3) },
      { receivedAt: at(3, 30) }
    ])
  })

  test("stores a batch, then gives the event loop its turn before it asks for the next", async () => {
    const clock = new TurnHoldingClock(START)
    const bench = openBench(clock)
    const stored: number[] = []

    const running = sync(bench, pagedConnector(PAGES).connector)
    for (let batch = 0; batch < PAGES.length; batch++) {
      await eventLoopTurn()
      stored.push(storedEvents(bench.db).length)
      clock.release()
    }

    expect(await running).toMatchObject({ batches: 3, inserted: 4 })
    expect(stored).toEqual([2, 3, 4])
  })

  test("running again over what was already read adds nothing", async () => {
    const bench = openBench()
    const forgetful: Connector = {
      ...pagedConnector([]).connector,
      async *sync() {
        for (const [index, events] of PAGES.entries()) yield { events, cursor: index + 1, failures: [] }
      }
    }
    await sync(bench, forgetful)
    const before = [rows(bench.db, "source_event"), rows(bench.db, "object_head"), rows(bench.db, "job")]

    expect(await sync(bench, forgetful)).toEqual({ batches: 3, inserted: 0, duplicates: 4, failures: 0 })

    expect([rows(bench.db, "source_event"), rows(bench.db, "object_head"), rows(bench.db, "job")]).toEqual(before)
  })

  test("a run that reads nothing still records that it finished", async () => {
    const bench = openBench()
    bench.clock.advance(MINUTE)

    expect(await sync(bench, pagedConnector([]).connector)).toEqual({ batches: 0, inserted: 0, duplicates: 0, failures: 0 })

    expect(readStream(bench.db, STREAM_REF)).toEqual({ cursor: null, windowEnd: at(1), lastOkAt: at(1), lastError: null, updatedAt: at(1) })
  })

  test("counts the items a connector could not read, and the events that do not match the schema", async () => {
    const bench = openBench()
    const batch: Batch = {
      events: [message("m1"), { ...message("m2"), via: "carrier-pigeon" } as unknown as Batch["events"][number]],
      cursor: 1,
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "unreadable_item" }]
    }
    const connector: Connector = {
      ...pagedConnector([]).connector,
      async *sync() {
        yield batch
      }
    }

    expect(await sync(bench, connector)).toEqual({ batches: 1, inserted: 1, duplicates: 0, failures: 2 })
  })

  test("stores a batch that asks for its stream not to be read again before a time like any other, and goes on to the next", async () => {
    const bench = openBench()
    const paced: Batch = { events: [message("m1")], cursor: 1, failures: [], resumeAt: at(30) }
    const pacing: Connector = {
      ...pagedConnector([]).connector,
      async *sync() {
        yield paced
        yield { events: [message("m2", { createdAt: at(1) })], cursor: 2, failures: [] }
      }
    }

    expect(await sync(bench, pacing)).toEqual({ batches: 2, inserted: 2, duplicates: 0, failures: 0 })

    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m2"])
    expect(readStream(bench.db, STREAM_REF)).toEqual({ cursor: 2, windowEnd: at(0), lastOkAt: at(0), lastError: null, updatedAt: at(0) })
  })

  test("logs how the run went in counts and identifiers, never in content", async () => {
    const bench = openBench()
    bench.clock.advance(MINUTE)

    await sync(bench, pagedConnector(PAGES).connector)

    expect(bench.logger.records).toEqual([
      {
        level: "info",
        scope: "ingest",
        event: "sync_finished",
        fields: { accountId: ACCOUNT, source: "fixture", batches: 3, inserted: 4, duplicates: 0, failures: 0, durationMs: 0 }
      }
    ])
    bench.logger.assertNoContent(["The rollout starts on Monday.", "Maya Okafor", "launch"])
  })
})

describe("syncStream when something fails", () => {
  const SECRET_WORDING = "the launch codes are in the blue folder"

  test("keeps what was stored before the connector failed, with its cursor, and throws the connector's error on", async () => {
    const bench = openBench()
    const error = Object.assign(new Error(`could not read: ${SECRET_WORDING}`), { code: "ECONNRESET" })
    const { connector } = pagedConnector(PAGES, { after: 2, error })
    bench.clock.advance(MINUTE)

    expect(await rejectionOf(sync(bench, connector))).toBe(error)

    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m2", "m3"])
    expect(readStream(bench.db, STREAM_REF)).toEqual({
      cursor: 2,
      windowEnd: at(1),
      lastOkAt: null,
      lastError: "ECONNRESET",
      updatedAt: at(1)
    })
  })

  test("the next run resumes after the last stored batch: nothing is lost and nothing is read twice", async () => {
    const bench = openBench()
    const { connector, calls, state } = pagedConnector(PAGES, { after: 1, error: new KurokoError("the source hung up") })
    await rejectionOf(sync(bench, connector))
    state.failure = null
    bench.clock.advance(MINUTE)

    expect(await sync(bench, connector)).toEqual({ batches: 2, inserted: 2, duplicates: 0, failures: 0 })

    expect(calls.map((call) => call.cursor)).toEqual([null, 1])
    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m2", "m3", "m4"])
    expect(readStream(bench.db, STREAM_REF)).toMatchObject({ cursor: 3, lastOkAt: at(1), lastError: null })
  })

  test("a failure before the first batch leaves a stream with an error and no cursor", async () => {
    const bench = openBench()
    const { connector } = pagedConnector(PAGES, { after: 0, error: new KurokoError("the source is away") })

    await expect(sync(bench, connector)).rejects.toThrow("the source is away")

    expect(readStream(bench.db, STREAM_REF)).toEqual({
      cursor: null,
      windowEnd: null,
      lastOkAt: null,
      lastError: "KurokoError",
      updatedAt: at(0)
    })
  })

  test("a batch that cannot be stored stops the run: the batches before it stay, and none of its own events do", async () => {
    const bench = openBench()
    refuseObject(bench.db, "m3")

    await expect(sync(bench, pagedConnector(PAGES).connector)).rejects.toThrow("refused by the test")

    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m1", "m2"])
    expect(readStream(bench.db, STREAM_REF)).toMatchObject({ cursor: 1, lastOkAt: null, lastError: "ERR_SQLITE_ERROR" })
  })

  test("what the error says reaches neither the stream nor the log: only a short code does", async () => {
    const bench = openBench()
    const { connector } = pagedConnector(PAGES, { after: 1, error: new TypeError(SECRET_WORDING) })

    await rejectionOf(sync(bench, connector))

    expect(readStream(bench.db, STREAM_REF)?.lastError).toBe("TypeError")
    expect(bench.logger.records).toEqual([
      {
        level: "warn",
        scope: "ingest",
        event: "sync_failed",
        fields: {
          accountId: ACCOUNT,
          source: "fixture",
          batches: 1,
          inserted: 2,
          duplicates: 0,
          failures: 0,
          error: "TypeError",
          code: undefined
        }
      }
    ])
    bench.logger.assertNoContent([SECRET_WORDING, "The rollout starts on Monday."])
  })

  test("an error whose code and name are not plain words is recorded as unknown", async () => {
    const bench = openBench()
    const error = Object.assign(new Error("failed"), { name: SECRET_WORDING, code: `E ${SECRET_WORDING}` })

    await rejectionOf(sync(bench, pagedConnector(PAGES, { after: 0, error }).connector))

    expect(readStream(bench.db, STREAM_REF)?.lastError).toBe("unknown")
  })
})
