import { describe, expect, test } from "vitest"
import {
  clearUnavailableRuns,
  countUnavailableRun,
  dropPassedLimits,
  endReconcile,
  limitedUntil,
  markStreamBlocked,
  markStreamError,
  markStreamOk,
  readStream,
  readStreamRun,
  restartStream,
  restartUnavailableWaits,
  saveCursor,
  saveFailure,
  saveLimit,
  setAsideCounts,
  streamBlockedBy,
  type Db,
  type StreamRef
} from "../../src/store/index"
import { ACCOUNT, afterMs, at, connect, openBench, OTHER_ACCOUNT } from "../ingest/support"

const TRACKER = { accountId: ACCOUNT, stream: "tracker" }
const CHAT = { accountId: ACCOUNT, stream: "chat" }
const ELSEWHERE = { accountId: OTHER_ACCOUNT, stream: "tracker" }
const NEVER_READ = { accountId: ACCOUNT, stream: "never-read" }

/** What the store holds of each stream's runs, with its cursor and when it was last written, by account and stream. */
function streams(db: Db): unknown[] {
  return db.all(
    `SELECT account_id AS accountId, stream, cursor_json AS cursorJson, last_error AS lastError, reconcile,
       unavailable_runs AS unavailableRuns, updated_at AS updatedAt
     FROM sync_stream ORDER BY account_id, stream`
  )
}

/** Every limit the store holds, by account and budget. */
function limits(db: Db): unknown[] {
  return db.all(
    `SELECT account_id AS accountId, resource, limited_until AS limitedUntil, updated_at AS updatedAt
     FROM sync_limit ORDER BY account_id, resource`
  )
}

/** Counts so many runs in a row that found a stream's source unavailable, a minute apart and shown from the third; returns the counts. */
function failing(db: Db, ref: StreamRef, runs: number, fromMinute = 1): number[] {
  return Array.from({ length: runs }, (_, run) => countUnavailableRun(db, ref, { shownFrom: 3, at: at(fromMinute + run) }))
}

describe("readStreamRun", () => {
  test("is not reconciling for a stream no run has touched", () => {
    const { db } = openBench()

    expect(readStreamRun(db, TRACKER)).toEqual({ reconcile: false })
    expect(streams(db)).toEqual([])
  })

  test("says of one stream alone that it is read again from its start, and nothing of how many runs found its source unavailable", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    for (const ref of [TRACKER, CHAT, ELSEWHERE]) saveCursor(db, ref, { cursor: { page: 3 }, windowEnd: at(0), at: at(0) })
    restartStream(db, TRACKER, at(1))
    failing(db, TRACKER, 2)

    expect(readStreamRun(db, TRACKER)).toEqual({ reconcile: true })
    expect([CHAT, ELSEWHERE].map((ref) => readStreamRun(db, ref))).toEqual([{ reconcile: false }, { reconcile: false }])
    expect(streams(db)).toMatchObject([
      { ...ELSEWHERE, reconcile: 0, unavailableRuns: 0 },
      { ...CHAT, reconcile: 0, unavailableRuns: 0 },
      { ...TRACKER, reconcile: 1, unavailableRuns: 2 }
    ])
  })
})

describe("countUnavailableRun", () => {
  test("counts 1, 2 and 3, and shows the error from the third", () => {
    const { db } = openBench()
    const seen: unknown[] = []

    for (const minute of [1, 2, 3]) {
      const runs = countUnavailableRun(db, TRACKER, { shownFrom: 3, at: at(minute) })
      seen.push([runs, readStream(db, TRACKER)?.lastError, readStream(db, TRACKER)?.updatedAt])
    }

    expect(seen).toEqual([
      [1, null, at(1)],
      [2, null, at(2)],
      [3, "unavailable", at(3)]
    ])
    expect(streams(db)).toMatchObject([{ ...TRACKER, reconcile: 0, unavailableRuns: 3 }])
  })

  test("makes the row of a stream no run has touched, and leaves a cursor where it is", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    saveCursor(db, CHAT, { cursor: { page: 5 }, windowEnd: at(1), at: at(1) })
    markStreamOk(db, CHAT, { windowEnd: at(2), at: at(2) })
    saveCursor(db, ELSEWHERE, { cursor: { page: 7 }, windowEnd: at(1), at: at(1) })

    const counted = [
      countUnavailableRun(db, TRACKER, { shownFrom: 3, at: at(3) }),
      countUnavailableRun(db, CHAT, { shownFrom: 3, at: at(4) })
    ]

    expect(counted).toEqual([1, 1])
    expect(streams(db)).toEqual([
      { ...ELSEWHERE, cursorJson: '{"page":7}', lastError: null, reconcile: 0, unavailableRuns: 0, updatedAt: at(1) },
      { ...CHAT, cursorJson: '{"page":5}', lastError: null, reconcile: 0, unavailableRuns: 1, updatedAt: at(4) },
      { ...TRACKER, cursorJson: null, lastError: null, reconcile: 0, unavailableRuns: 1, updatedAt: at(3) }
    ])
    expect(readStream(db, CHAT)).toEqual({ cursor: { page: 5 }, windowEnd: at(2), lastOkAt: at(2), lastError: null, updatedAt: at(4) })
  })

  test("leaves another error showing until the count has reached the run it is shown from, and shows its own over it from then on", () => {
    const { db } = openBench()
    markStreamError(db, TRACKER, { error: "forbidden", at: at(0) })
    const shown = (): string | null | undefined => readStream(db, TRACKER)?.lastError
    const seen: unknown[] = []

    for (const minute of [1, 2, 3]) seen.push([countUnavailableRun(db, TRACKER, { shownFrom: 3, at: at(minute) }), shown()])
    // An error of another kind is stored while the count stands: the next run in the row shows the source as unavailable again.
    markStreamError(db, TRACKER, { error: "TypeError", at: at(4) })
    seen.push([countUnavailableRun(db, TRACKER, { shownFrom: 3, at: at(5) }), shown()])

    expect(seen).toEqual([
      [1, "forbidden"],
      [2, "forbidden"],
      [3, "unavailable"],
      [4, "unavailable"]
    ])
  })

  test("shows the error from the first run where it is to be shown from the first, also for a stream no run has touched", () => {
    const { db } = openBench()
    saveCursor(db, CHAT, { cursor: { page: 5 }, windowEnd: at(1), at: at(1) })

    const counted = [TRACKER, CHAT].map((ref) => countUnavailableRun(db, ref, { shownFrom: 1, at: at(2) }))

    expect(counted).toEqual([1, 1])
    expect([TRACKER, CHAT].map((ref) => readStream(db, ref)?.lastError)).toEqual(["unavailable", "unavailable"])
  })
})

describe("clearUnavailableRuns", () => {
  test("sets the count to 0 and takes the error the count had shown", () => {
    const { db } = openBench()
    saveCursor(db, TRACKER, { cursor: { page: 3 }, windowEnd: at(0), at: at(0) })
    failing(db, TRACKER, 3)
    failing(db, CHAT, 3)
    const before = streams(db)

    clearUnavailableRuns(db, TRACKER, at(9))

    const failed = { cursorJson: null, lastError: "unavailable", reconcile: 0, unavailableRuns: 3, updatedAt: at(3) }
    expect(before).toEqual([
      { ...CHAT, ...failed },
      { ...TRACKER, ...failed, cursorJson: '{"page":3}' }
    ])
    expect(streams(db)).toEqual([
      { ...CHAT, ...failed },
      { ...TRACKER, cursorJson: '{"page":3}', lastError: null, reconcile: 0, unavailableRuns: 0, updatedAt: at(9) }
    ])
  })

  test("takes that error also when the count stands at 0", () => {
    const { db } = openBench()
    failing(db, TRACKER, 3)
    // As after a wake: the count starts anew, and the stream goes on showing that its source was unavailable.
    restartUnavailableWaits(db, at(5))
    const before = streams(db)

    clearUnavailableRuns(db, TRACKER, at(9))

    expect(before).toMatchObject([{ lastError: "unavailable", unavailableRuns: 0, updatedAt: at(5) }])
    expect(streams(db)).toMatchObject([{ lastError: null, unavailableRuns: 0, updatedAt: at(9) }])
  })

  test("leaves another error where it is", () => {
    const { db } = openBench()
    markStreamError(db, TRACKER, { error: "forbidden", at: at(0) })
    failing(db, TRACKER, 2)

    clearUnavailableRuns(db, TRACKER, at(9))

    expect(streams(db)).toMatchObject([{ lastError: "forbidden", unavailableRuns: 0, updatedAt: at(9) }])
  })

  test("writes nothing for a stream that was neither failing nor showing it", () => {
    const { db } = openBench()
    markStreamError(db, TRACKER, { error: "forbidden", at: at(1) })
    markStreamOk(db, CHAT, { windowEnd: at(2), at: at(2) })
    const before = streams(db)

    for (const ref of [TRACKER, CHAT, { accountId: ACCOUNT, stream: "never-read" }]) clearUnavailableRuns(db, ref, at(9))

    expect(before).toMatchObject([
      { ...CHAT, lastError: null, updatedAt: at(2) },
      { ...TRACKER, lastError: "forbidden", updatedAt: at(1) }
    ])
    expect(streams(db)).toEqual(before)
  })
})

describe("restartUnavailableWaits", () => {
  test("sets the count of every stream that was failing to 0, whatever its account, and leaves the error it showed", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const counted = [failing(db, TRACKER, 3), failing(db, ELSEWHERE, 1)]

    restartUnavailableWaits(db, at(9))

    expect(counted).toEqual([[1, 2, 3], [1]])
    expect(streams(db)).toEqual([
      { ...ELSEWHERE, cursorJson: null, lastError: null, reconcile: 0, unavailableRuns: 0, updatedAt: at(9) },
      { ...TRACKER, cursorJson: null, lastError: "unavailable", reconcile: 0, unavailableRuns: 0, updatedAt: at(9) }
    ])
    // The next failure of each is a first one again.
    expect([failing(db, TRACKER, 1, 10), failing(db, ELSEWHERE, 1, 10)]).toEqual([[1], [1]])
  })

  test("writes nothing for a stream whose count is 0", () => {
    const { db } = openBench()
    markStreamError(db, TRACKER, { error: "forbidden", at: at(1) })
    failing(db, CHAT, 3)
    clearUnavailableRuns(db, CHAT, at(4))
    const before = streams(db)

    restartUnavailableWaits(db, at(9))

    expect(before).toMatchObject([
      { ...CHAT, unavailableRuns: 0, updatedAt: at(4) },
      { ...TRACKER, unavailableRuns: 0, updatedAt: at(1) }
    ])
    expect(streams(db)).toEqual(before)
  })
})

describe("markStreamBlocked and streamBlockedBy", () => {
  test("a stream's block is the code a refused run marked it with", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    saveCursor(db, TRACKER, { cursor: { page: 3 }, windowEnd: at(0), at: at(0) })
    // The same code as a stream's error alone: what keeps a stream unasked is its block, never its error.
    markStreamError(db, CHAT, { error: "forbidden", at: at(0) })
    markStreamBlocked(db, ELSEWHERE, { code: "forbidden", at: at(0) })
    const before = streamBlockedBy(db, TRACKER)
    const marked: unknown[] = []

    for (const [minute, code] of [
      [1, "forbidden"],
      [2, "stream_gone"]
    ] as const) {
      markStreamBlocked(db, TRACKER, { code, at: at(minute) })
      marked.push(streamBlockedBy(db, TRACKER))
    }

    expect(before).toBeNull()
    expect(marked).toEqual(["forbidden", "stream_gone"])
    expect(readStream(db, TRACKER)).toEqual({ cursor: { page: 3 }, windowEnd: at(0), lastOkAt: null, lastError: null, updatedAt: at(2) })
    expect([CHAT, ELSEWHERE, NEVER_READ].map((ref) => streamBlockedBy(db, ref))).toEqual([null, "forbidden", null])
    // The row of a stream no run had touched is made with the block alone.
    expect(readStream(db, ELSEWHERE)).toEqual({ cursor: null, windowEnd: null, lastOkAt: null, lastError: null, updatedAt: at(0) })
  })

  test("only a run that read the stream to the window's end clears its block", () => {
    const { db } = openBench()
    markStreamError(db, TRACKER, { error: "forbidden", at: at(0) })
    markStreamBlocked(db, TRACKER, { code: "forbidden", at: at(0) })
    markStreamBlocked(db, CHAT, { code: "stream_gone", at: at(0) })
    const seen: unknown[] = []
    const look = (): void => void seen.push([readStream(db, TRACKER)?.lastError, streamBlockedBy(db, TRACKER)])

    markStreamError(db, TRACKER, { error: "unavailable", at: at(1) })
    look()
    markStreamError(db, TRACKER, { error: "schema_drift", at: at(2) })
    look()
    for (const minute of [3, 4, 5]) {
      countUnavailableRun(db, TRACKER, { shownFrom: 3, at: at(minute) })
      look()
    }
    restartUnavailableWaits(db, at(6))
    look()
    clearUnavailableRuns(db, TRACKER, at(7))
    look()
    restartStream(db, TRACKER, at(8))
    saveCursor(db, TRACKER, { cursor: { page: 1 }, windowEnd: at(9), at: at(9) })
    endReconcile(db, TRACKER)
    look()
    markStreamOk(db, TRACKER, { windowEnd: at(10), at: at(10) })
    look()

    expect(seen).toEqual([
      ["unavailable", "forbidden"],
      ["schema_drift", "forbidden"],
      ["schema_drift", "forbidden"],
      ["schema_drift", "forbidden"],
      // The third unavailable run in a row writes over the stream's error, as a Mac that wakes with no network does.
      ["unavailable", "forbidden"],
      ["unavailable", "forbidden"],
      [null, "forbidden"],
      [null, "forbidden"],
      [null, null]
    ])
    expect(streamBlockedBy(db, CHAT)).toBe("stream_gone")
  })
})

describe("endReconcile", () => {
  test("ends the mark of a stream read again from its start, and leaves the rest of it and every other stream as they were", () => {
    const { db } = openBench()
    for (const ref of [TRACKER, CHAT]) {
      saveCursor(db, ref, { cursor: { page: 3 }, windowEnd: at(0), at: at(0) })
      restartStream(db, ref, at(1))
      saveCursor(db, ref, { cursor: { page: 1 }, windowEnd: at(2), at: at(2) })
    }
    failing(db, TRACKER, 1, 3)
    const marked = { cursorJson: '{"page":1}', lastError: null, reconcile: 1, unavailableRuns: 0, updatedAt: at(2) }
    const before = streams(db)

    endReconcile(db, TRACKER)
    endReconcile(db, { accountId: ACCOUNT, stream: "never-read" })

    expect(before).toEqual([
      { ...CHAT, ...marked },
      { ...TRACKER, ...marked, unavailableRuns: 1, updatedAt: at(3) }
    ])
    expect(streams(db)).toEqual([
      { ...CHAT, ...marked },
      { ...TRACKER, ...marked, reconcile: 0, unavailableRuns: 1, updatedAt: at(3) }
    ])
    expect(readStreamRun(db, TRACKER)).toEqual({ reconcile: false })
  })
})

describe("saveLimit and limitedUntil", () => {
  test("keeps one row a budget, the later save replacing the earlier whichever is longer", () => {
    const { db } = openBench()
    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: at(10), at: at(0) })
    saveLimit(db, { accountId: ACCOUNT, resource: "search", until: at(30), at: at(0) })
    const first = limits(db)

    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: at(40), at: at(1) })
    saveLimit(db, { accountId: ACCOUNT, resource: "search", until: at(20), at: at(2) })

    expect(first).toEqual([
      { accountId: ACCOUNT, resource: "core", limitedUntil: at(10), updatedAt: at(0) },
      { accountId: ACCOUNT, resource: "search", limitedUntil: at(30), updatedAt: at(0) }
    ])
    expect(limits(db)).toEqual([
      { accountId: ACCOUNT, resource: "core", limitedUntil: at(40), updatedAt: at(1) },
      { accountId: ACCOUNT, resource: "search", limitedUntil: at(20), updatedAt: at(2) }
    ])
    expect(limitedUntil(db, ACCOUNT, at(0))).toBe(at(40))
  })

  test("stores a budget nobody named under the empty text", () => {
    const { db } = openBench()
    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: at(10), at: at(0) })

    saveLimit(db, { accountId: ACCOUNT, resource: null, until: at(30), at: at(1) })
    saveLimit(db, { accountId: ACCOUNT, resource: null, until: at(20), at: at(2) })

    expect(limits(db)).toEqual([
      { accountId: ACCOUNT, resource: "", limitedUntil: at(20), updatedAt: at(2) },
      { accountId: ACCOUNT, resource: "core", limitedUntil: at(10), updatedAt: at(0) }
    ])
    expect(limitedUntil(db, ACCOUNT, at(0))).toBe(at(20))
  })

  test("answers the latest of an account's limits", () => {
    const { db } = openBench()
    const before = limitedUntil(db, ACCOUNT, at(0))
    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: at(10), at: at(0) })
    saveLimit(db, { accountId: ACCOUNT, resource: "search", until: at(30), at: at(0) })
    saveLimit(db, { accountId: ACCOUNT, resource: null, until: at(20), at: at(0) })

    expect(before).toBeNull()
    // The latest of them holds the account from the first moment to its own last, whichever of the others have ended.
    expect([0, 10, 20, 29].map((minute) => limitedUntil(db, ACCOUNT, at(minute)))).toEqual([at(30), at(30), at(30), at(30)])
    expect(limitedUntil(db, ACCOUNT, at(30))).toBeNull()
  })

  test("a limit holds 1 ms before its time and not at its time", () => {
    const { db } = openBench()
    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: afterMs(60_000), at: at(0) })

    expect(limitedUntil(db, ACCOUNT, afterMs(59_999))).toBe(afterMs(60_000))
    expect(limitedUntil(db, ACCOUNT, afterMs(60_000))).toBeNull()
    expect(limits(db)).toHaveLength(1)
  })

  test("sees no other account's limit", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    saveLimit(db, { accountId: OTHER_ACCOUNT, resource: "core", until: at(30), at: at(0) })
    const before = limitedUntil(db, ACCOUNT, at(0))

    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: at(10), at: at(0) })

    expect(before).toBeNull()
    expect([ACCOUNT, OTHER_ACCOUNT, "acct-nobody"].map((accountId) => limitedUntil(db, accountId, at(0)))).toEqual([at(10), at(30), null])
  })
})

describe("dropPassedLimits", () => {
  test("drops a limit at its time and keeps one that ends 1 ms later", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    saveLimit(db, { accountId: ACCOUNT, resource: "core", until: afterMs(60_000), at: at(0) })
    saveLimit(db, { accountId: ACCOUNT, resource: null, until: afterMs(30_000), at: at(0) })
    saveLimit(db, { accountId: ACCOUNT, resource: "search", until: afterMs(60_001), at: at(0) })
    saveLimit(db, { accountId: OTHER_ACCOUNT, resource: "core", until: afterMs(60_000), at: at(0) })

    dropPassedLimits(db, ACCOUNT, afterMs(60_000))

    // The other account's limit has ended too, and stays until a job of that account drops it.
    expect(limits(db)).toEqual([
      { accountId: OTHER_ACCOUNT, resource: "core", limitedUntil: afterMs(60_000), updatedAt: at(0) },
      { accountId: ACCOUNT, resource: "search", limitedUntil: afterMs(60_001), updatedAt: at(0) }
    ])
  })
})

describe("setAsideCounts", () => {
  test("counts the items a time is planned for, stream by stream", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const failed = (objectId: string, nextAt: string | null, ref = TRACKER): void =>
      saveFailure(db, { ...ref, source: "linear", kind: "issue", objectId }, { reason: "unreadable_item", attempts: 1, at: at(0), nextAt })
    failed("issue-1", at(5))
    failed("issue-2", at(60))
    // Read at every run still, or given up: neither is set aside.
    failed("issue-3", null)
    failed("m1", at(5), CHAT)
    failed("m2", null, { accountId: ACCOUNT, stream: "docs" })
    failed("issue-1", at(5), ELSEWHERE)

    expect(setAsideCounts(db, ACCOUNT)).toEqual(
      new Map([
        ["chat", 1],
        ["tracker", 2]
      ])
    )
    expect(setAsideCounts(db, "acct-nobody")).toEqual(new Map())
  })
})
