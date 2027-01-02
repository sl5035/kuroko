import { WORKER_TASKS } from "../connectors/localfs/tasks"
import { describeFailure, runEntry } from "../entry"
import { serveWorkerTasks } from "../platform/workers"
import { CODE_TASKS } from "../store/codeSearch"

// The core's worker threads start from the file its process started from. The app's bundle has no import.meta, so its
// bundler writes __filename for this one, and a core run from the source tree has no __filename.
const OWN_SCRIPT = import.meta.filename

// A thread started from this file serves the core's tasks, and starts no core.
if (!serveWorkerTasks({ ...WORKER_TASKS, ...CODE_TASKS })) {
  // The core's own process. The exit is forced rather than left to an empty event loop, so nothing still open can keep a
  // stopped core's process alive.
  runEntry(process.argv.slice(2), process, undefined, OWN_SCRIPT).then(
    (status) => process.exit(status),
    (err: unknown) => {
      process.stderr.write(`kuroko core: ${describeFailure(err)}\n`)
      process.exit(1)
    }
  )
}
