import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { derivationHandlers } from "../../src/ingest/derive"
import { drain, runDue } from "../../src/ingest/jobs"
import {
  LogInUseError,
  TRUNCATE_LOG_JOB,
  TRUNCATE_LONGEST_WAIT_MS,
  TRUNCATE_QUIET_MS,
  truncateLogSoon,
  truncationHandlers
} from "../../src/ingest/truncate"
import { KurokoError } from "../../src/platform/errors"
import { openDatabase, readBackupState } from "../../src/store"
import { closing } from "../store/support"
import { append, at, deriveQueued, document, message, openBench, refuseObject, removal, SECOND, type Bench } from "./support"

/** The requests for the log to be emptied, as the job queue holds them. */
function requests(bench: Bench): unknown[] {
  return bench.db.all(
    `SELECT key, payload_json AS payload, status, attempts, run_at AS runAt, last_error AS lastError FROM job
     WHERE kind = ? ORDER BY created_at`,
    TRUNCATE_LOG_JOB
  )
}

/** A request that waits to run at the given time and has failed at nothing. */
function waitingUntil(runAt: string): unknown {
  return { key: TRUNCATE_LOG_JOB, payload: "{}", status: "pending", attempts: 0, runAt, lastError: null }
}

function logBytes(bench: Bench): number {
  return fs.statSync(`${bench.db.file}-wal`).size
}

/** Runs the emptying of the log if it is due at this moment, and returns how many runs there were: one at the most. */
async function emptied(bench: Bench): Promise<number> {
  const { done, failed } = await drain(bench, truncationHandlers(bench))
  expect(failed).toBe(0)
  return done
}

/** Stores a message and deletes it a minute later, which erases what it said. */
function erase(bench: Bench, objectId: string): void {
  append(bench, [message(objectId)])
  append(bench, [removal("tombstone", message(objectId), at(1))])
}

describe("the wait before the log is emptied", () => {
  test("is two seconds, and ten at the most for erasures that never pause", () => {
    expect([TRUNCATE_QUIET_MS, TRUNCATE_LONGEST_WAIT_MS]).toEqual([2_000, 10_000])
  })
})

describe("truncateLogSoon", () => {
  test("queues one job, due two seconds on", () => {
    const bench = openBench()
    bench.clock.advance(5 * SECOND)

    truncateLogSoon(bench)

    expect(requests(bench)).toEqual([waitingUntil(at(0, 7))])
  })

  test("asked again while the job waits, starts the wait afresh and queues no second job", () => {
    const bench = openBench()
    truncateLogSoon(bench)
    bench.clock.advance(1_500)

    truncateLogSoon(bench)
    const putOffOnce = requests(bench)
    bench.clock.advance(1_999)
    truncateLogSoon(bench)

    expect(putOffOnce).toEqual([waitingUntil(at(0, 3.5))])
    expect(requests(bench)).toEqual([waitingUntil(at(0, 5.499))])
  })

  test("asked again and again without a pause, puts the job off for ten seconds at most, counted from the first request", () => {
    const bench = openBench()
    const dueAt: unknown[] = []

    for (let second = 0; second <= 12; second++) {
      truncateLogSoon(bench)
      dueAt.push(requests(bench))
      bench.clock.advance(SECOND)
    }

    // Two seconds after each request, until that would be more than ten seconds after the first: from then on the job is due.
    const expected = [2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10, 10].map((second) => [waitingUntil(at(0, second))])
    expect(dueAt).toEqual(expected)
  })

  test("is undone with the transaction it is called in, so that a request is stored only with the erasure it follows", () => {
    const bench = openBench()

    expect(() =>
      bench.db.transaction(() => {
        truncateLogSoon(bench)
        throw new KurokoError("the erasure failed")
      })
    ).toThrow("the erasure failed")

    expect(requests(bench)).toEqual([])
  })

  test("marks the erasure for the backups at the clock's time, with the transaction it is called in or not at all", () => {
    const bench = openBench()
    bench.clock.advance(5 * SECOND)

    expect(() =>
      bench.db.transaction(() => {
        truncateLogSoon(bench)
        throw new KurokoError("the erasure failed")
      })
    ).toThrow("the erasure failed")
    const rolledBack = { requests: requests(bench), record: readBackupState(bench.db) }
    bench.db.transaction(() => truncateLogSoon(bench))

    expect(rolledBack).toEqual({ requests: [], record: undefined })
    expect(readBackupState(bench.db)).toEqual({
      startedAt: at(0, 5),
      erasures: 1,
      rewrittenThrough: 0,
      erasedAt: at(0, 5),
      owedSince: at(0, 5)
    })
  })
})

describe("appendBatch and the database's log file", () => {
  test("a deletion that erases content asks for the log to be emptied, two seconds after the batch was stored", () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2")])
    bench.clock.advance(30 * SECOND)

    append(bench, [removal("tombstone", message("m1"), at(1))])

    expect(requests(bench)).toEqual([waitingUntil(at(0, 32))])
  })

  test("a batch of many deletions asks once", () => {
    const bench = openBench()
    const messages = Array.from({ length: 20 }, (_, n) => message(`m${n}`))
    append(bench, messages)

    append(
      bench,
      messages.map((stored) => removal("tombstone", stored, at(1)))
    )

    expect(requests(bench)).toEqual([waitingUntil(at(0, 2))])
  })

  test("a batch that erases nothing asks for nothing: new versions and an object out of sight", () => {
    const bench = openBench()
    append(bench, [message("m1"), document("doc-1")])
    append(bench, [message("m1", { text: "Another wording." }, { occurredAt: at(1) })])

    append(bench, [removal("absent", document("doc-1"), at(1))])

    expect(requests(bench)).toEqual([])
  })

  test("a deletion that finds no content asks all the same: the cursor stored with it may drop what its connector kept of the object", () => {
    const bench = openBench()
    bench.clock.advance(30 * SECOND)

    append(bench, [removal("tombstone", message("m-never-seen"), at(1))])
    const neverSeen = requests(bench)
    erase(bench, "m2")
    bench.db.exec("DELETE FROM job")
    // A second deletion of the same message, as a source that reports it again does, finds its content gone already.
    append(bench, [removal("tombstone", message("m2"), at(2))])

    expect(neverSeen).toEqual([waitingUntil(at(0, 32))])
    expect(requests(bench)).toEqual([waitingUntil(at(0, 32))])
  })

  test("a batch that fails after it erased leaves no request: the erasure and the request are stored together or not at all", () => {
    const bench = openBench()
    append(bench, [message("m1")])
    refuseObject(bench.db, "m-refused")

    expect(() => append(bench, [removal("tombstone", message("m1"), at(1)), message("m-refused")])).toThrow("refused by the test")

    expect(requests(bench)).toEqual([])
    expect(bench.db.all("SELECT payload_json IS NULL AS erased FROM source_event")).toEqual([{ erased: 0 }])
  })
})

describe("the job that empties the log", () => {
  test("leaves the log file empty", async () => {
    const bench = openBench()
    erase(bench, "m1")
    const before = logBytes(bench)

    await truncationHandlers(bench)[TRUNCATE_LOG_JOB]?.({})

    expect(before).toBeGreaterThan(0)
    expect(logBytes(bench)).toBe(0)
  })

  test("does not run 1,999 ms after the erasure, and runs a millisecond later", async () => {
    const bench = openBench()
    erase(bench, "m1")
    await deriveQueued(bench)
    const before = logBytes(bench)

    bench.clock.advance(1_999)
    const early = { runs: await emptied(bench), log: logBytes(bench), requests: requests(bench) }
    bench.clock.advance(1)
    const runs = await emptied(bench)

    expect(early).toEqual({ runs: 0, log: before, requests: [waitingUntil(at(0, 2))] })
    expect(runs).toBe(1)
    expect(requests(bench)).toEqual([])
    // What is in the log now is the page that says the job is done.
    expect(logBytes(bench)).toBeLessThan(before)
  })

  test("runs once for a burst of erasures, two seconds after the last of them", async () => {
    const bench = openBench()
    let runs = 0

    for (const objectId of ["m1", "m2", "m3"]) {
      erase(bench, objectId)
      await deriveQueued(bench)
      bench.clock.advance(1_500)
      runs += await emptied(bench)
    }
    // The last erasure was at three seconds, and a second and a half have passed since.
    bench.clock.advance(499)
    const early = { runs: runs + (await emptied(bench)), requests: requests(bench) }
    bench.clock.advance(1)
    runs += await emptied(bench)

    expect(early).toEqual({ runs: 0, requests: [waitingUntil(at(0, 5))] })
    expect(runs).toBe(1)
    expect(requests(bench)).toEqual([])
  })

  test("runs ten seconds after the first of erasures that never pause, and not a millisecond sooner", async () => {
    const bench = openBench()
    let runs = 0

    for (let second = 0; second < 10; second++) {
      erase(bench, `m${second}`)
      await deriveQueued(bench)
      bench.clock.advance(second < 9 ? SECOND : 999)
      runs += await emptied(bench)
    }
    const early = runs
    bench.clock.advance(1)
    runs += await emptied(bench)

    expect(early).toBe(0)
    expect(runs).toBe(1)
  })

  test("fails at once while another connection reads, and is tried again thirty seconds later", async () => {
    const bench = openBench()
    const reader = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))
    // A reader in the middle of its transaction holds the log from where it began to read.
    reader.exec("BEGIN")
    reader.get("SELECT count(*) AS stored FROM source_event")
    erase(bench, "m1")
    await deriveQueued(bench)
    bench.clock.advance(TRUNCATE_QUIET_MS)

    const refused = await drain(bench, truncationHandlers(bench))
    const waiting = requests(bench)
    reader.exec("COMMIT")
    bench.clock.advance(29_999)
    const early = await drain(bench, truncationHandlers(bench))
    bench.clock.advance(1)

    expect(refused).toEqual({ done: 0, failed: 1 })
    expect(waiting).toEqual([
      { key: TRUNCATE_LOG_JOB, payload: "{}", status: "pending", attempts: 1, runAt: at(0, 32), lastError: "LogInUseError" }
    ])
    expect(early).toEqual({ done: 0, failed: 0 })
    expect(await drain(bench, truncationHandlers(bench))).toEqual({ done: 1, failed: 0 })
    expect(requests(bench)).toEqual([])
    expect(bench.logger.records).toMatchObject([
      {
        level: "warn",
        scope: "jobs",
        event: "job_failed",
        fields: { kind: TRUNCATE_LOG_JOB, attempts: 1, error: "LogInUseError", final: false }
      }
    ])
  })

  test("empties the log two seconds after an erasure made while it waits for another try, and not only at that try", async () => {
    const bench = openBench()
    const reader = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))
    reader.exec("BEGIN")
    reader.get("SELECT count(*) AS stored FROM source_event")
    erase(bench, "m1")
    await deriveQueued(bench)
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const first = await drain(bench, truncationHandlers(bench))
    bench.clock.advance(30 * SECOND)
    const second = await drain(bench, truncationHandlers(bench))
    const nextTry = requests(bench)
    reader.exec("COMMIT")
    bench.clock.advance(8 * SECOND)

    erase(bench, "m2")
    await deriveQueued(bench)
    const asked = requests(bench)
    const logHoldsText = (): boolean => fs.readFileSync(`${bench.db.file}-wal`).includes("The rollout starts on Monday.")
    bench.clock.advance(TRUNCATE_QUIET_MS - 1)
    const early = { ...(await drain(bench, truncationHandlers(bench))), text: logHoldsText() }
    bench.clock.advance(1)
    const run = { ...(await drain(bench, truncationHandlers(bench))), text: logHoldsText() }

    // The runs at two and at thirty-two seconds failed, which put the next off by two minutes: far beyond what an erasure waits.
    const failedTwice = { key: TRUNCATE_LOG_JOB, payload: "{}", status: "pending", attempts: 2, lastError: "LogInUseError" }
    expect([first, second]).toEqual([
      { done: 0, failed: 1 },
      { done: 0, failed: 1 }
    ])
    expect(nextTry).toEqual([{ ...failedTwice, runAt: at(2, 32) }])
    expect(asked).toEqual([{ ...failedTwice, runAt: at(0, 42) }])
    expect([early, run]).toEqual([
      { done: 0, failed: 0, text: true },
      { done: 1, failed: 0, text: false }
    ])
    expect(requests(bench)).toEqual([])
  })

  test("throws a LogInUseError that names no file and nothing of what the database holds", async () => {
    const bench = openBench()
    const reader = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))
    reader.exec("BEGIN")
    reader.get("SELECT count(*) AS stored FROM source_event")
    erase(bench, "m1")

    const failure = await Promise.resolve()
      .then(() => truncationHandlers(bench)[TRUNCATE_LOG_JOB]?.({}))
      .catch((err: unknown) => err)
    reader.exec("COMMIT")

    expect(failure).toBeInstanceOf(LogInUseError)
    expect(failure).toMatchObject({ message: "the write-ahead log was not emptied: another connection is using the database" })
  })
})

describe("the job that empties the log, and a derivation that is still owed", () => {
  const handlers = (bench: Bench) => ({ ...derivationHandlers(bench), ...truncationHandlers(bench) })

  // A deletion takes its chunks as it is stored, and a derivation erases nothing: none that is owed has the log emptied again.
  test("is not asked for again when a derivation was due as it ran: it runs once after an erasure", async () => {
    const bench = openBench()
    erase(bench, "m1")
    await deriveQueued(bench)
    // The emptying is due, and before the background work comes to it another deletion arrives, with a derivation of its own.
    bench.clock.advance(3 * SECOND)
    append(bench, [document("doc-1")])
    await deriveQueued(bench)
    append(bench, [removal("tombstone", document("doc-1"), at(1))])
    const queued = bench.db.all("SELECT kind, run_at AS runAt FROM job ORDER BY run_at")

    const first = await runDue(bench, handlers(bench), { limit: 1 })
    const left = bench.db.all("SELECT kind, run_at AS runAt FROM job ORDER BY run_at")
    const rest = await drain(bench, handlers(bench))

    // The older job runs first: the log is emptied while the derivation of the document's unit is still due.
    expect(queued).toEqual([
      { kind: TRUNCATE_LOG_JOB, runAt: at(0, 2) },
      { kind: "derive", runAt: at(0, 3) }
    ])
    expect(first).toEqual({ done: 1, failed: 0 })
    expect(left).toEqual([{ kind: "derive", runAt: at(0, 3) }])
    expect(rest).toEqual({ done: 1, failed: 0 })
    expect(bench.db.all("SELECT kind FROM job")).toEqual([])
  })

  test("is not asked for again while a derivation that failed waits for another try, nor once that try has run", async () => {
    const bench = openBench()
    append(bench, [document("doc-1")])
    await deriveQueued(bench)
    bench.db.exec("CREATE TRIGGER refuse_chunks BEFORE INSERT ON chunk BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    // A deletion, whose chunk goes with it, and beside it a document whose chunk the database refuses.
    append(bench, [removal("tombstone", document("doc-1"), at(1)), document("doc-2")])
    // That document's derivation fails a second after the deletion, and so is tried again thirty-one seconds after it.
    bench.clock.advance(SECOND)
    const failed = await drain(bench, handlers(bench))
    bench.db.exec("DROP TRIGGER refuse_chunks")
    bench.clock.advance(SECOND)
    const runs: unknown[] = []

    for (let second = 2; second <= 32; second += 2) {
      runs.push({ second, ...(await drain(bench, handlers(bench))), chunks: bench.db.all("SELECT rowid FROM chunk").length })
      bench.clock.advance(TRUNCATE_QUIET_MS)
    }

    // The derivation of the deleted document's unit has nothing to do, and the other's fails.
    expect(failed).toEqual({ done: 1, failed: 1 })
    // The log is emptied at two seconds, and at no other time for as long as the derivation waits.
    expect(runs.slice(0, 15)).toEqual([
      { second: 2, done: 1, failed: 0, chunks: 0 },
      ...Array.from({ length: 14 }, (_, n) => ({ second: 2 * n + 4, done: 0, failed: 0, chunks: 0 }))
    ])
    // At thirty-two seconds the derivation runs, being due since the second before, and no emptying follows it.
    expect(runs.slice(15)).toEqual([{ second: 32, done: 1, failed: 0, chunks: 1 }])
    expect(bench.db.all("SELECT kind FROM job")).toEqual([])
  })

  // Each erasure was marked as it asked for the job, so a run of the job owes the backups no further rewrite.
  test("marks no erasure of its own as it runs, with a derivation due or with none", async () => {
    const bench = openBench()
    erase(bench, "m1")
    await deriveQueued(bench)
    bench.clock.advance(3 * SECOND)
    append(bench, [document("doc-1")])
    const queued = bench.db.all("SELECT kind, run_at AS runAt FROM job ORDER BY run_at")
    const marked = readBackupState(bench.db)

    const besideDerivation = { ...(await runDue(bench, handlers(bench), { limit: 1 })), record: readBackupState(bench.db) }
    await drain(bench, handlers(bench))
    erase(bench, "m2")
    await deriveQueued(bench)
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const alone = { runs: await emptied(bench), record: readBackupState(bench.db) }

    expect(queued).toEqual([
      { kind: TRUNCATE_LOG_JOB, runAt: at(0, 2) },
      { kind: "derive", runAt: at(0, 3) }
    ])
    expect(marked).toEqual({ startedAt: at(0), erasures: 1, rewrittenThrough: 0, erasedAt: at(0), owedSince: at(0) })
    expect(besideDerivation).toEqual({ done: 1, failed: 0, record: marked })
    expect(alone).toEqual({ runs: 1, record: { ...marked, erasures: 2, erasedAt: at(0, 3) } })
  })

  test("is not asked for again for a derivation that waits out the quiet period of its messages", async () => {
    const bench = openBench()
    erase(bench, "m1")
    await deriveQueued(bench)
    append(bench, [message("m2", { createdAt: at(2) })])
    bench.clock.advance(TRUNCATE_QUIET_MS)

    expect(await drain(bench, handlers(bench))).toEqual({ done: 1, failed: 0 })

    expect(bench.db.all("SELECT kind, run_at AS runAt FROM job")).toEqual([{ kind: "derive", runAt: at(0, 10) }])
  })
})
