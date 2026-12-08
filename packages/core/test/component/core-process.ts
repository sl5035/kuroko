import { runEntry } from "../../src/entry"
import { MemoryTimeMachine } from "../../src/testing/index"

// The core's entry as a test starts it. A test holds the other end of this process's input, which the system closes when
// the test's own process ends, however it ends: the core then ends too, and none is left serving a socket nobody asks.
process.stdin.on("close", () => process.exit(1))
process.stdin.resume()
// Its seams are the real ones but for Time Machine: no test runs tmutil, which a core the entry runs asks at its start.
process.exit(await runEntry(process.argv.slice(2), process, { timeMachine: new MemoryTimeMachine() }))
