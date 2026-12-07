import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { entityIdOf } from "../../src/ledger/ids"
import { FakeClock } from "../../src/testing/index"
import { issue, START } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { eventLoopTurn, ownTestCore } from "../server/support"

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
