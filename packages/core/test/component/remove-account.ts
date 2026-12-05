import { disconnectAccount } from "../../src/ingest/disconnect"
import { homePaths } from "../../src/platform/paths"
import { seededRandom } from "../../src/platform/random"
import { openStore } from "../../src/store/index"
import { FakeClock, MemoryLogger } from "../../src/testing/index"

// Stands in for a core that dies while it removes an account. It opens the store of the data folder it was given, says
// "removing", removes the account it was given and says "removed": a test kills it between the two.
const [home, accountId] = process.argv.slice(2)
if (home === undefined || accountId === undefined) throw new Error("usage: remove-account <data folder> <account id>")
// A clock that stands at a day long past: what this process asks for is due whenever a core next looks, by the real clock.
const clock = new FakeClock()
const db = openStore({ paths: homePaths(home), clock, logger: new MemoryLogger(), vecExtensionPath: null })
process.stdout.write("removing\n")
disconnectAccount({ db, clock, random: seededRandom(1) }, accountId)
process.stdout.write("removed\n")
db.close()
