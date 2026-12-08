import { describe, expect, onTestFinished, test } from "vitest"
import { syncRequest } from "../../src/ingest/accounts"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { createFolderWatches, type FolderWatches } from "../../src/ingest/folderWatches"
import { enqueue } from "../../src/ingest/jobs"
import { insertManagedAccount, leaseJob, openJob, saveAccountConfig, setAccountPaused } from "../../src/store"
import { FakeClock, ScriptedFolderWatch } from "../../src/testing/index"
import { CountingClock } from "../platform/support"
import { afterMs, at, openBench, START, type Bench } from "./support"

// Folders on no disk: the double plays the system for them, and nothing here reads a file.
const NOTES = "/made-up/Quillwort notes"
const PLANS = "/made-up/Harbour plans"
const DRAFTS = "/made-up/Marten drafts"
// Ids of the form a core draws, one for each folder.
const NOTES_ACCOUNT = "01JE0ACCT0000000000000000N"
const PLANS_ACCOUNT = "01JE0ACCT0000000000000000P"
const DRAFTS_ACCOUNT = "01JE0ACCT0000000000000000D"

interface QueuedRead {
  key: string
  status: string
  runAt: string
}

/** The watches over a bench, with the double that plays the system and how often the background work was woken. */
interface Desk {
  bench: Bench
  folderWatch: ScriptedFolderWatch
  watches: FolderWatches
  /** How often the watches woke the background work since this was last asked. */
  wakes(): number
}

/** The watches over a bench of their own, on the clock given; they are closed when the test finishes. */
function deskOn(clock: FakeClock = new FakeClock(START)): Desk {
  const bench = openBench(clock)
  const folderWatch = new ScriptedFolderWatch()
  let woken = 0
  const watches = createFolderWatches({ ...bench, folderWatch, wake: () => void (woken += 1) })
  onTestFinished(() => watches.close())
  return {
    bench,
    folderWatch,
    watches,
    wakes() {
      const since = woken
      woken = 0
      return since
    }
  }
}

/** Stores a folder account the core runs, connected to the folder; set up to read the streams named, where any are. */
function folderAccount({ db }: Bench, id: string, folder: string, streams: readonly string[] = ["."]): void {
  const config = { containers: [...streams], since: null, options: { path: folder } }
  insertManagedAccount(db, { id, source: "localfs", label: "A folder", config, status: "connected", createdAt: at(0) })
  if (streams.length > 0) saveAccountConfig(db, id, config, streams)
}

/** The reads the queue holds, by key. Jobs of every other kind are left out. */
function reads({ db }: Bench): QueuedRead[] {
  return db.all<QueuedRead>("SELECT key, status, run_at AS runAt FROM job WHERE kind = 'sync' ORDER BY key")
}

/** A read of one stream as the queue holds it while it waits, due so many milliseconds after the bench's clock started. */
function readDue(accountId: string, stream: string, dueAfterMs: number): QueuedRead {
  return { key: `${accountId}:${stream}`, status: "pending", runAt: afterMs(dueAfterMs) }
}

describe("the watches of the folders the core reads", () => {
  test("queues a read of every stream of the account 2,000 ms after a change and not at 1,999", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    // Two streams, as a folder read in parts has.
    folderAccount(bench, NOTES_ACCOUNT, NOTES, ["top", "dir-12"])
    await watches.mayHaveChanged()

    folderWatch.change(NOTES)
    bench.clock.advance(1_999)
    const early = [reads(bench), wakes()]
    bench.clock.advance(1)

    expect(early).toEqual([[], 0])
    expect(reads(bench)).toEqual([readDue(NOTES_ACCOUNT, "dir-12", 2_000), readDue(NOTES_ACCOUNT, "top", 2_000)])
    expect(wakes()).toBe(1)
  })

  test("queues it 15,000 ms after the first of changes 1,500 ms apart, and not at 14,999", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()

    folderWatch.change(NOTES)
    for (let change = 1; change < 10; change++) {
      bench.clock.advance(1_500)
      folderWatch.change(NOTES)
    }
    // The last change was told at 13,500 ms: its 2,000 ms of quiet would end at 15,500.
    bench.clock.advance(1_499)
    const early = [reads(bench), wakes()]
    bench.clock.advance(1)

    expect(early).toEqual([[], 0])
    expect(reads(bench)).toEqual([readDue(NOTES_ACCOUNT, ".", 15_000)])
    expect(wakes()).toBe(1)
  })

  test("queues once for many changes", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()

    for (let change = 0; change < 50; change++) {
      folderWatch.change(NOTES)
      bench.clock.advance(10)
    }
    bench.clock.advance(2_000)
    const queued = [reads(bench), wakes()]
    bench.clock.advance(600_000)

    expect(queued).toEqual([[readDue(NOTES_ACCOUNT, ".", 2_490)], 1])
    expect([reads(bench), wakes()]).toEqual([[readDue(NOTES_ACCOUNT, ".", 2_490)], 0])
  })

  test("counts the longest wait from the first change after the last queueing", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()
    folderWatch.change(NOTES)
    bench.clock.advance(2_000)
    // The read it asked for is taken, as the background work would take it.
    bench.db.run("DELETE FROM job WHERE kind = 'sync'")
    wakes()
    bench.clock.advance(18_000)

    folderWatch.change(NOTES)
    bench.clock.advance(1_999)
    const early = [reads(bench), wakes()]
    bench.clock.advance(1)

    expect(early).toEqual([[], 0])
    expect([reads(bench), wakes()]).toEqual([[readDue(NOTES_ACCOUNT, ".", 22_000)], 1])
  })

  test("brings a read that waits forward, and has one under way run once more", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES, ["top", "dir-12"])
    // The poll of one stream waits its ten minutes, and the read of the other is under way: it may have walked past the change.
    enqueue(bench, { ...syncRequest(NOTES_ACCOUNT, "top"), delayMs: 600_000 })
    enqueue(bench, syncRequest(NOTES_ACCOUNT, "dir-12"))
    const underWay = openJob(bench.db, "sync", `${NOTES_ACCOUNT}:dir-12`)?.id ?? ""
    leaseJob(bench.db, underWay, { until: afterMs(300_000), at: afterMs(0) })
    await watches.mayHaveChanged()

    folderWatch.change(NOTES)
    bench.clock.advance(2_000)

    // The one under way is pending again behind its runner's hold, and runs once more when that lets go.
    expect(reads(bench)).toEqual([readDue(NOTES_ACCOUNT, "dir-12", 2_000), readDue(NOTES_ACCOUNT, "top", 2_000)])
  })

  test("queues nothing for an account read no more by the time the change's wait ends", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()

    folderWatch.change(NOTES)
    // Paused in the store with nobody told yet: what is read is decided as the wait ends, as each read decides it again.
    setAccountPaused(bench.db, NOTES_ACCOUNT, true)
    bench.clock.advance(2_000)

    expect([reads(bench), wakes(), bench.logger.records]).toEqual([[], 0, []])
  })

  test("watches no folder of a paused, removed or unconfigured account, and watches again on resume", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    setAccountPaused(bench.db, NOTES_ACCOUNT, true)
    folderAccount(bench, PLANS_ACCOUNT, PLANS)
    disconnectAccount(bench, PLANS_ACCOUNT)
    folderAccount(bench, DRAFTS_ACCOUNT, DRAFTS, [])

    await watches.mayHaveChanged()
    const resting = folderWatch.watching()
    setAccountPaused(bench.db, NOTES_ACCOUNT, false)
    await watches.mayHaveChanged()

    expect(resting).toEqual([])
    expect(folderWatch.watching()).toEqual([NOTES])
  })

  test("watches no account of another source, whatever its options hold", async () => {
    const { bench, folderWatch, watches } = deskOn()
    // A tracker's account, set up and read, whose options name a folder all the same.
    const config = { containers: ["issues"], since: null, options: { path: DRAFTS } }
    insertManagedAccount(bench.db, {
      id: DRAFTS_ACCOUNT,
      source: "linear",
      label: "The tracker",
      config,
      status: "connected",
      createdAt: at(0)
    })
    saveAccountConfig(bench.db, DRAFTS_ACCOUNT, config, ["issues"])
    folderAccount(bench, NOTES_ACCOUNT, NOTES)

    await watches.mayHaveChanged()

    expect(folderWatch.watching()).toEqual([NOTES])
  })

  test("ends the watch of an account removed, and its timer", async () => {
    const clock = new CountingClock(START)
    const { bench, folderWatch, watches, wakes } = deskOn(clock)
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    folderAccount(bench, PLANS_ACCOUNT, PLANS)
    await watches.mayHaveChanged()
    folderWatch.change(NOTES)
    folderWatch.change(PLANS)
    clock.advance(1_000)
    disconnectAccount(bench, NOTES_ACCOUNT)

    await watches.mayHaveChanged()
    const left = [folderWatch.watching(), clock.pendingTimers]
    clock.advance(600_000)

    expect(left).toEqual([[PLANS], 1])
    expect(reads(bench)).toEqual([readDue(PLANS_ACCOUNT, ".", 2_000)])
    expect([clock.pendingTimers, wakes()]).toEqual([0, 1])
  })

  test("starts no second watch of a folder while its first start is unanswered, and ends one that answers for an account no longer read", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    const release = folderWatch.hold(NOTES)
    const starting = watches.mayHaveChanged()

    // Asked again while the start is unanswered: a second start would not be held, and would be listed at once.
    await watches.mayHaveChanged()
    const meanwhile = folderWatch.watching()
    setAccountPaused(bench.db, NOTES_ACCOUNT, true)
    await watches.mayHaveChanged()
    release()
    await starting
    const answered = folderWatch.watching()
    setAccountPaused(bench.db, NOTES_ACCOUNT, false)
    await watches.mayHaveChanged()

    expect([meanwhile, answered]).toEqual([[], []])
    expect(folderWatch.watching()).toEqual([NOTES])
  })

  test("keeps the watch whose start answers for an account paused and resumed meanwhile, and starts no other", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    const release = folderWatch.hold(NOTES)
    const starting = watches.mayHaveChanged()
    setAccountPaused(bench.db, NOTES_ACCOUNT, true)
    await watches.mayHaveChanged()
    setAccountPaused(bench.db, NOTES_ACCOUNT, false)
    await watches.mayHaveChanged()
    const meanwhile = folderWatch.watching()

    release()
    await starting
    folderWatch.change(NOTES)
    bench.clock.advance(2_000)

    expect(meanwhile).toEqual([])
    expect(folderWatch.watching()).toEqual([NOTES])
    expect(reads(bench)).toEqual([readDue(NOTES_ACCOUNT, ".", 2_000)])
  })

  test("watches again at the next change of accounts a folder whose watch failed or was refused", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    folderAccount(bench, PLANS_ACCOUNT, PLANS)
    folderWatch.refuse(NOTES, "EACCES")
    await watches.mayHaveChanged()
    const started = folderWatch.watching()
    folderWatch.fail(PLANS, "EPERM")
    const lost = folderWatch.watching()

    await watches.mayHaveChanged()

    expect([started, lost]).toEqual([[PLANS], []])
    expect(folderWatch.watching()).toEqual([NOTES, PLANS])
    expect(bench.logger.records).toEqual([
      { level: "warn", scope: "ingest", event: "folder_watch", fields: { accountId: NOTES_ACCOUNT, code: "EACCES" } },
      { level: "warn", scope: "ingest", event: "folder_watch", fields: { accountId: PLANS_ACCOUNT, code: "EPERM" } }
    ])
  })

  test("still queues the read a change asked for when the watch then fails", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()

    folderWatch.change(NOTES)
    bench.clock.advance(1_000)
    folderWatch.fail(NOTES, "EPERM")
    bench.clock.advance(1_000)

    expect([reads(bench), wakes()]).toEqual([[readDue(NOTES_ACCOUNT, ".", 2_000)], 1])
  })

  test("logs no path", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    folderAccount(bench, PLANS_ACCOUNT, PLANS)
    folderWatch.refuse(PLANS, "ENOENT")
    await watches.mayHaveChanged()
    folderWatch.change(NOTES)
    bench.clock.advance(2_000)
    folderWatch.fail(NOTES, "EPERM")

    expect(bench.logger.records.map(({ event }) => event)).toEqual(["folder_watch", "folder_watch"])
    bench.logger.assertNoContent([NOTES, PLANS, "made-up", "Quillwort", "Harbour"])
  })

  test("logs reads it could not queue by what was thrown, queuing none of them, and queues those a later change asks for", async () => {
    const { bench, folderWatch, watches, wakes } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES, ["top", "dir-12"])
    await watches.mayHaveChanged()
    // The second stream's read alone is refused: the first is queued before it.
    bench.db.exec(
      `CREATE TRIGGER refuse_job BEFORE INSERT ON job WHEN new.key = '${NOTES_ACCOUNT}:dir-12'
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    folderWatch.change(NOTES)
    bench.clock.advance(2_000)
    const refused = [reads(bench), wakes()]
    bench.db.exec("DROP TRIGGER refuse_job")
    folderWatch.change(NOTES)
    bench.clock.advance(2_000)

    expect(refused).toEqual([[], 0])
    expect([reads(bench), wakes()]).toEqual([[readDue(NOTES_ACCOUNT, "dir-12", 4_000), readDue(NOTES_ACCOUNT, "top", 4_000)], 1])
    expect(bench.logger.records).toEqual([
      {
        level: "error",
        scope: "ingest",
        event: "folder_watches_failed",
        fields: { accountId: NOTES_ACCOUNT, error: "Error", code: "ERR_SQLITE_ERROR" }
      }
    ])
    bench.logger.assertNoContent(["refused by the test"])
  })

  test("never rejects: what it cannot read of the accounts is logged by what was thrown, and nothing is watched", async () => {
    const { bench, folderWatch, watches } = deskOn()
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    bench.db.run("UPDATE source_account SET check_json = 'made-up wreck' WHERE id = ?", NOTES_ACCOUNT)

    await watches.mayHaveChanged()

    expect(folderWatch.watching()).toEqual([])
    expect(bench.logger.records).toEqual([
      { level: "error", scope: "ingest", event: "folder_watches_failed", fields: { error: "SyntaxError", code: undefined } }
    ])
  })

  test("ends every watch and every timer when closed, and a watch whose start answers after that", async () => {
    const clock = new CountingClock(START)
    const { bench, folderWatch, watches, wakes } = deskOn(clock)
    folderAccount(bench, NOTES_ACCOUNT, NOTES)
    await watches.mayHaveChanged()
    folderAccount(bench, PLANS_ACCOUNT, PLANS)
    const release = folderWatch.hold(PLANS)
    const starting = watches.mayHaveChanged()
    folderWatch.change(NOTES)

    watches.close()
    const closed = [folderWatch.watching(), clock.pendingTimers]
    release()
    await starting
    await watches.mayHaveChanged()
    clock.advance(600_000)

    expect(closed).toEqual([[], 0])
    expect([folderWatch.watching(), reads(bench), wakes()]).toEqual([[], [], 0])
  })
})
