import { execFile, type ExecFileException } from "node:child_process"
import type { Clock } from "./clock"
import { KurokoError } from "./errors"

/** Keeps folders out of Time Machine. */
export interface TimeMachine {
  /**
   * Sets on each folder the exclusion that stays with it, which needs no administrator; rejects when tmutil fails, and with the
   * signal's reason once `signal` aborts, which ends tmutil.
   */
  exclude(folders: readonly string[], signal?: AbortSignal): Promise<void>
}

/** Raised when tmutil did not exclude the folders; its message names the exit code and never a folder. */
export class TimeMachineError extends KurokoError {}

// tmutil sets the folders' exclusions one by one, and after each waits for Spotlight: about 10 s for a folder Spotlight
// does not index, as measured on a temporary one.
const MS_PER_FOLDER = 20_000

/**
 * The real seam: `/usr/bin/tmutil addexclusion <folders…>`, with an empty environment, ended once it has run MS_PER_FOLDER a folder
 * on `clock`; runs nothing for no folder.
 */
export function tmutilTimeMachine(clock: Clock): TimeMachine {
  return {
    exclude(folders, signal) {
      if (folders.length === 0) return Promise.resolve()
      if (signal?.aborted === true) return Promise.reject(signal.reason)
      return new Promise((resolve, reject) => {
        // None of the core's environment, from which a core run without the app reads its keys.
        const tmutil = execFile("/usr/bin/tmutil", ["addexclusion", ...folders], { env: {} }, (err) => {
          cancelTimer()
          signal?.removeEventListener("abort", end)
          if (signal?.aborted === true) reject(signal.reason)
          else if (err === null) resolve()
          else reject(failureOf(err))
        })
        const end = (): void => {
          tmutil.kill()
        }
        const cancelTimer = clock.setTimeout(end, MS_PER_FOLDER * folders.length)
        signal?.addEventListener("abort", end, { once: true })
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
