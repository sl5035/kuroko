import { execFile, type ExecFileException } from "node:child_process"
import { KurokoError } from "./errors"

/** Keeps folders out of Time Machine. */
export interface TimeMachine {
  /** Sets on each folder the exclusion that stays with it, which needs no administrator; rejects when tmutil fails. */
  exclude(folders: readonly string[]): Promise<void>
}

/** Raised when tmutil did not exclude the folders; its message names the exit code and never a folder. */
export class TimeMachineError extends KurokoError {}

// tmutil sets the folders' exclusions one by one, and after each waits for Spotlight: about 10 s for a folder Spotlight
// does not index, as measured on a temporary one.
const MS_PER_FOLDER = 20_000

/** The real seam: `/usr/bin/tmutil addexclusion <folders…>`, with an empty environment; runs nothing for no folder. */
export function tmutilTimeMachine(): TimeMachine {
  return {
    exclude(folders) {
      if (folders.length === 0) return Promise.resolve()
      return new Promise((resolve, reject) => {
        // None of the core's environment, from which a core run without the app reads its keys.
        execFile("/usr/bin/tmutil", ["addexclusion", ...folders], { env: {}, timeout: MS_PER_FOLDER * folders.length }, (err) => {
          if (err === null) resolve()
          else reject(failureOf(err))
        })
      })
    }
  }
}

/** A Time Machine that runs nothing and leaves every folder as it is: for a core of a run from the source tree told to run no tmutil. */
export function inertTimeMachine(): TimeMachine {
  return { exclude: () => Promise.resolve() }
}

// Node's own error is not handed on: its message and members repeat the command line, and so name every folder.
function failureOf(err: ExecFileException): TimeMachineError {
  if (typeof err.code === "number") return new TimeMachineError(`tmutil addexclusion exited with ${err.code}`)
  if (typeof err.signal === "string") return new TimeMachineError(`tmutil addexclusion was ended by ${err.signal}`)
  return new TimeMachineError(`tmutil addexclusion did not start: ${String(err.code)}`)
}
