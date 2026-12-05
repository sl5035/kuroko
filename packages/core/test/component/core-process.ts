import { runEntry } from "../../src/entry"

// The core's entry as a test starts it. A test holds the other end of this process's input, which the system closes when
// the test's own process ends, however it ends: the core then ends too, and none is left serving a socket nobody asks.
process.stdin.on("close", () => process.exit(1))
process.stdin.resume()
process.exit(await runEntry(process.argv.slice(2), process))
