import type { FolderWatch, StopWatching, WatchHandlers } from "../platform/watch"

interface Watch {
  folder: string
  handlers: WatchHandlers
}

/**
 * A folder watch the test plays the system for: `change` and `fail` tell the watches of a folder, and `refuse` and `hold`
 * script how the next start of a watch of a folder is answered. Handlers are called at once, inside those calls.
 */
export class ScriptedFolderWatch implements FolderWatch {
  /** The watches under way, in the order they began; one leaves when it is stopped or ended. */
  private readonly watches: Watch[] = []
  private readonly refusals = new Map<string, string[]>()
  private readonly holds = new Map<string, Array<Promise<void>>>()

  watchFolder(folder: string, handlers: WatchHandlers): Promise<StopWatching> {
    const refusal = this.refusals.get(folder)?.shift()
    const held = this.holds.get(folder)?.shift()
    const start = (): StopWatching => {
      if (refusal !== undefined) throw Object.assign(new Error(`${refusal}: the test refused to watch the folder`), { code: refusal })
      const watch = { folder, handlers }
      this.watches.push(watch)
      return () => this.end(watch)
    }
    // A refused start rejects, as the real seam's does, and never throws inside the call.
    return held === undefined ? new Promise((resolve) => resolve(start())) : held.then(start)
  }

  /** The folders watched now, in the order their watches began. */
  watching(): string[] {
    return this.watches.map((watch) => watch.folder)
  }

  /** Tells every watch of the folder that something changed. */
  change(folder: string): void {
    for (const watch of this.of(folder)) {
      // A handler may stop another watch of the folder, which is told nothing from then on.
      if (this.watches.includes(watch)) watch.handlers.onChange()
    }
  }

  /** Ends every watch of the folder as the system would, with the code. */
  fail(folder: string, code: string): void {
    for (const watch of this.of(folder)) {
      if (!this.watches.includes(watch)) continue
      this.end(watch)
      watch.handlers.onError(code)
    }
  }

  /** Has the next start of a watch of the folder reject with an error with the code. */
  refuse(folder: string, code: string): void {
    this.refusals.set(folder, [...(this.refusals.get(folder) ?? []), code])
  }

  /** Leaves the next start of a watch of the folder unanswered until the function it returns is called. */
  hold(folder: string): () => void {
    let release = (): void => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    this.holds.set(folder, [...(this.holds.get(folder) ?? []), released])
    return () => release()
  }

  /** The watches of the folder under way now, in a list of their own: a handler that is told may stop one. */
  private of(folder: string): Watch[] {
    return this.watches.filter((watch) => watch.folder === folder)
  }

  private end(watch: Watch): void {
    const at = this.watches.indexOf(watch)
    if (at !== -1) this.watches.splice(at, 1)
  }
}
