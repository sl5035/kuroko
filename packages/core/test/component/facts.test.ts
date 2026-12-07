import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { entityIdOf } from "../../src/ledger/ids"
import { openDatabase, type Db } from "../../src/store/index"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { issue, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"

/** A connection of the test's own to the database of a data folder, closed when the test finishes. */
function ownConnection(dbFile: string): Db {
  const db = openDatabase({ file: dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
  onTestFinished(() => db.close())
  return db
}

describe("a load that fails before the facts of what it stored are read", () => {
  test("leaves them to the background work, which tells whoever listens whose facts it read: each subject's id, once", async () => {
    const folder = path.join(ownTempHome().home, "workspace")
    fs.mkdirSync(folder)
    const tasks = [issue("issue-1"), issue("issue-2", { key: "ENG-143", title: "Renew the keys" })]
    fs.writeFileSync(path.join(folder, "tracker.jsonl"), tasks.map((event) => `${JSON.stringify(event)}\n`).join(""))
    // A stream that cannot be read: its name is taken by a folder.
    fs.mkdirSync(path.join(folder, "zebra.jsonl"))
    const { client, platform } = await ownTestCore({ devMethods: true, clock: new FakeClock(START) })
    const told: string[][] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push(subjectIds))
    await client.subscribe(["facts.changed"])
    const waiting = async (): Promise<number> => (await client.call("health", {})).jobs.pending

    await expect(client.call("dev.seed", { path: folder })).rejects.toMatchObject({ code: "internal" })
    // One job each time the clock lets the background work go on: the chunks of the two tasks, and the facts of each.
    for (let turn = 0; turn < 10 && (await waiting()) > 0; turn++) {
      platform.clock.advance(0)
      await eventLoopTurn()
    }

    expect(await client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    const subjects = ["issue-1", "issue-2"].map((objectId) => entityIdOf({ accountId: "fixture-workspace", source: "linear", objectId }))
    expect(told.map((subjectIds) => subjectIds.join()).toSorted()).toEqual(subjects.toSorted())
  })
})

describe("a core that starts on a folder whose items an earlier build stored", () => {
  test("has queued each live issue and pull request by the time it has started, and reads their facts in the background", async () => {
    const temp = ownTempHome()
    const first = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) }, { ...temp, remove: () => {} })
    await first.client.call("dev.seed", { path: SMALL_WORKSPACE })
    const dbFile = first.core.paths.dbFile
    await first.stop()
    // What an earlier build left of the workspace: its events and its chunks, with nothing named, claimed or queued.
    const earlier = ownConnection(dbFile)
    earlier.exec("DELETE FROM job; DELETE FROM alias; DELETE FROM entity; DELETE FROM identity; DELETE FROM principal")
    const left = earlier.get("SELECT (SELECT count(*) FROM claim) AS claims, (SELECT count(*) FROM fact) AS facts")
    earlier.close()

    const second = await ownTestCore({ clock: clockAfter(SMALL_WORKSPACE) }, temp)
    const own = ownConnection(dbFile)
    const waiting = (): number => own.get<{ jobs: number }>("SELECT count(*) AS jobs FROM job WHERE kind = 'facts'")?.jobs ?? -1
    const read = (): number => own.get<{ items: number }>("SELECT count(DISTINCT object_id) AS items FROM claim")?.items ?? -1
    const atStart = waiting() + read()
    // One job each time the clock lets the background work go on.
    for (let turn = 0; turn < 10 && waiting() > 0; turn++) {
      second.platform.clock.advance(0)
      await eventLoopTurn()
    }

    expect(left).toEqual({ claims: 0, facts: 0 })
    // Before the clock was turned once, each of the three items was queued, or read already where the background work had begun.
    expect(atStart).toBe(3)
    expect(waiting()).toBe(0)
    expect(own.get("SELECT count(*) AS claims, count(DISTINCT object_id) AS items FROM claim")).toEqual({ claims: 14, items: 3 })
    // Each is found by its key again: the reading named what the earlier build had not.
    expect(own.all("SELECT label FROM entity WHERE type IN ('issue', 'pull_request') ORDER BY label")).toEqual([
      { label: "#214" },
      { label: "ENG-101" },
      { label: "ENG-102" }
    ])
  })
})
