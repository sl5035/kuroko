import { lockHome } from "../../src/platform/homeLock"
import { homePaths } from "../../src/platform/paths"

// Stands in for a core that dies without stopping. It says "ready", waits for a line on its input so that several of
// these can be let go at the same moment, takes the lock on the data folder it was given, and lives until it is killed.
const [home] = process.argv.slice(2)
if (home === undefined) throw new Error("usage: hold-home-lock <data folder>")
process.stdout.write("ready\n")
process.stdin.once("data", () => {
  const held = lockHome(homePaths(home))
  process.stdout.write("locked\n")
  // This listener keeps the lock from being collected for as long as the process waits on its input.
  process.stdin.on("close", () => held.release())
})
