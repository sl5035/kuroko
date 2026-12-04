import os from "node:os"
import { run } from "../cli/main"
import { describeFailure } from "../entry"

// The `kuroko` command's own process. The status is set rather than forced, so what was written to stdout
// has left before the process ends.
run(process.argv.slice(2), {
  env: process.env,
  homedir: os.homedir(),
  stdout: process.stdout,
  stderr: process.stderr,
  once: (signal, listener) => process.once(signal, listener)
}).then(
  (status) => {
    process.exitCode = status
  },
  (err: unknown) => {
    process.stderr.write(`kuroko: ${describeFailure(err)}\n`)
    process.exitCode = 1
  }
)
