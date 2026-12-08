import fs from "node:fs"
import { errorCode, KurokoError } from "./errors"

/** Ends one watch; calling it again does nothing. */
export type StopWatching = () => void

/** What a watch says: that something under the folder may have changed, never what, and that it ended by itself. */
export interface WatchHandlers {
  onChange(): void
  /** Called at most once, with the error's code, when the watch ends without being stopped. */
  onError(code: string): void
}

/** The only way the core hears that a folder changed. */
export interface FolderWatch {
  /**
   * Watches the folder and everything under it, once an asynchronous look at it found a folder: one that does not answer never
   * reaches the synchronous start of the watch. Rejects with what the system says (ENOENT, EACCES, EPERM, ENOTDIR for a file).
   */
  watchFolder(folder: string, handlers: WatchHandlers): Promise<StopWatching>
}

/** Thrown by `watchFolder` for a path that leads to something other than a folder, with the code the system gives such a path. */
export class NotAFolderError extends KurokoError {
  readonly code = "ENOTDIR"

  constructor() {
    super("the path to watch leads to something other than a folder")
  }
}

/**
 * The real seam: `fs.promises.stat`, then Node's `fs.watch(folder, { recursive: true })`, whose events are passed on without
 * their names or types.
 */
export function nodeFolderWatch(): FolderWatch {
  return {
    async watchFolder(folder, handlers) {
      // fs.watch reaches the disk before it returns, on the core's own thread: a folder that does not answer holds this look instead.
      if (!(await fs.promises.stat(folder)).isDirectory()) throw new NotAFolderError()
      const watcher = fs.watch(folder, { recursive: true })
      let stopped = false
      const stop: StopWatching = () => {
        if (stopped) return
        stopped = true
        watcher.close()
      }
      // An event's type means nothing and its name can be another spelling of the file's: only a fresh look tells what changed.
      watcher.on("change", () => {
        if (!stopped) handlers.onChange()
      })
      // Kept once the watch has ended: an error that nothing listens for is thrown, and would take the core down.
      watcher.on("error", (err) => {
        if (stopped) return
        stop()
        handlers.onError(String(errorCode(err) ?? "unknown"))
      })
      return stop
    }
  }
}
