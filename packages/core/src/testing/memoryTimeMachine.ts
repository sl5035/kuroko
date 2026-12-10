import type { TimeMachine } from "../platform/timeMachine"

/** A Time Machine that touches nothing: it records each call's folders, fails while it is told to, and holds calls once told to. */
export class MemoryTimeMachine implements TimeMachine {
  /** The folders of each call, in order. */
  readonly calls: string[][] = []
  private failure: Error | undefined
  private holding = false
  private held = 0
  private waiters: (() => void)[] = []

  exclude(folders: readonly string[], signal?: AbortSignal): Promise<void> {
    this.calls.push([...folders])
    if (signal?.aborted === true) return Promise.reject(signal.reason)
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (!this.holding) return Promise.resolve()
    this.held += 1
    for (const wake of this.waiters.splice(0)) wake()
    return new Promise((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => {
          this.held -= 1
          reject(signal.reason)
        },
        { once: true }
      )
    })
  }

  /** Makes each later call reject with `error`; undefined makes them succeed again. */
  failWith(error: Error | undefined): void {
    this.failure = error
  }

  /** Keeps each later call waiting, as tmutil waits for Spotlight, until its caller's signal ends it. */
  hold(): void {
    this.holding = true
  }

  /** Resolves once a call is waiting, at once if one is: a test waits on it for work whose real files come before the call. */
  whenWaiting(): Promise<void> {
    if (this.held > 0) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  /** How many calls are waiting still. */
  get waiting(): number {
    return this.held
  }
}
