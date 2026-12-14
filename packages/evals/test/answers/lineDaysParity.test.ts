import fs from "node:fs"
import path from "node:path"
import { homePaths, lineTimes, openDatabase } from "@kuroko/core/bench"
import { FakeClock, MemoryLogger, startTestCore } from "@kuroko/core/testing"
import { expect, test } from "vitest"
import { firstWrittenDays } from "../../src/answers/lineDays"
import { readVersions } from "../../src/answers/workspace"
import { generateTeamWorkspace } from "../../src/generate/team/workspace"
import { workspaceFiles } from "../../src/workspaces/emit"
import { ownTempFolder } from "../support"

const SEED = 1001
const DAY_LENGTH = "YYYY-MM-DD".length

test("a core that loads a team workspace dates each line of each document by the day the evaluation reads from its files, and holds no other line", async () => {
  const team = generateTeamWorkspace(SEED, "practice", 0)
  const dir = ownTempFolder()
  for (const [name, text] of Object.entries(workspaceFiles(team.world))) fs.writeFileSync(path.join(dir, name), text)
  const versions = readVersions(dir)
  const expected = firstWrittenDays(versions)
  const documents = [...new Map(versions.flatMap((version) => (version.kind === "document" ? [[version.objectId, version]] : []))).values()]
  const testCore = await startTestCore({ devMethods: true, vecExtensionPath: null, clock: new FakeClock(Date.parse(team.world.end) + 1) })
  try {
    const { accountId } = await testCore.client.call("dev.seed", { path: dir })
    // A second connection to the core's own file: it reads what the core noted as it cut the documents, and notes nothing itself.
    const db = openDatabase({ file: homePaths(testCore.home).dbFile, vecExtensionPath: null, logger: new MemoryLogger() })
    try {
      const compared = documents.map(({ source, objectId }) => {
        const ref = { accountId, source, objectId }
        const days = expected.get(JSON.stringify([source, objectId])) ?? new Map<string, string>()
        const noted = [...lineTimes(db, ref, [...days.keys()])].map(([line, at]): [string, string] => [line, at.slice(0, DAY_LENGTH)])
        const rows = db.get<{ count: number }>(
          "SELECT count(*) AS count FROM document_line WHERE account_id = ? AND source = ? AND object_id = ?",
          accountId,
          source,
          objectId
        )
        return { objectId, days: Object.fromEntries(days), noted: Object.fromEntries(noted), rows: rows?.count, lines: days.size }
      })

      expect(compared.map(({ objectId, noted, rows }) => ({ objectId, days: noted, lines: rows }))).toEqual(
        compared.map(({ objectId, days, lines }) => ({ objectId, days, lines }))
      )
      // The workspace has documents saved more than once, so that some line of them was first written on a later day than another.
      expect(compared.filter(({ days }) => new Set(Object.values(days)).size > 1).length).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  } finally {
    await testCore.stop()
  }
})
