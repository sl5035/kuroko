import { disconnectAccount, disconnectHandlers, DISCONNECT_JOB, REMOVAL_STEPS } from "../../src/ingest/disconnect"
import { runDue } from "../../src/ingest/jobs"
import { homePaths } from "../../src/platform/paths"
import { seededRandom } from "../../src/platform/random"
import { deleteAccountRows, leaseJob, openJob, openStore } from "../../src/store/index"
import { FakeClock, MemoryLogger } from "../../src/testing/index"

// Stands in for a core that dies in the middle of a step of a removal. It opens the store of the data folder it was given,
// asks for the removal of the account it was given and takes so many steps of it. Then it holds the request as a runner
// does, deletes what the next step would in a transaction it leaves open, says "removing" and waits to be killed.
const [home, accountId, steps] = process.argv.slice(2)
if (home === undefined || accountId === undefined || steps === undefined) {
  throw new Error("usage: remove-account <data folder> <account id> <steps to take>")
}
// A clock that stands at a day long past: what this process asks for is due whenever a core next looks, by the real clock.
const clock = new FakeClock()
const db = openStore({ paths: homePaths(home), clock, logger: new MemoryLogger(), vecExtensionPath: null })
const seams = { db, clock, random: seededRandom(1), logger: new MemoryLogger() }
disconnectAccount(seams, accountId)
for (let step = 0; step < Number(steps); step++) await runDue(seams, disconnectHandlers(seams), { limit: 1 })

const [first] = REMOVAL_STEPS
const request = openJob(db, DISCONNECT_JOB, accountId)
if (first === undefined || request === undefined) throw new Error("the removal ended before the step that was to be cut short")
leaseJob(db, request.id, { until: new Date(clock.now() + 300_000).toISOString(), at: new Date(clock.now()).toISOString() })
db.exec("BEGIN IMMEDIATE")
const { table, ...limit } = first
const taken = deleteAccountRows(db, accountId, table, limit)
process.stdout.write(`removing ${taken}\n`)
// Nothing ends this process but the kill: its transaction stays open, as a step's does when a core dies inside it.
process.stdin.resume()
