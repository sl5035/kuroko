import { describeFailure, runEntry } from "../entry"

// The core's own process. The exit is forced rather than left to an empty event loop, so nothing still open
// can keep a stopped core's process alive.
runEntry(process.argv.slice(2), process).then(
  (status) => process.exit(status),
  (err: unknown) => {
    process.stderr.write(`kuroko core: ${describeFailure(err)}\n`)
    process.exit(1)
  }
)
