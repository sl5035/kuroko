import { homePaths } from "../../src/platform/paths"
import { type Migration, MIGRATIONS, openStore } from "../../src/store/index"
import { FakeClock, MemoryLogger } from "../../src/testing/index"

// Stands in for a core that is killed while it migrates. It opens the store of the data folder it was given as a build with
// one more migration would, at the moment it was given. The test holds the database's write lock meanwhile, so this
// process takes its copy, waits for the lock its migration needs, and is killed there.
const [home, now] = process.argv.slice(2)
if (home === undefined || now === undefined) throw new Error("usage: upgrade-store <data folder> <time in milliseconds>")
const later: Migration = { version: MIGRATIONS.length + 1, name: "later_1", sql: "ALTER TABLE settings ADD COLUMN note TEXT" }
openStore({
  paths: homePaths(home),
  clock: new FakeClock(Number(now)),
  logger: new MemoryLogger(),
  vecExtensionPath: null,
  migrations: [...MIGRATIONS, later]
})
