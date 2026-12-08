import type { TimeMachine } from "../platform/timeMachine"

/** A Time Machine that touches nothing: it records each call's folders, and fails while it is told to. */
export class MemoryTimeMachine implements TimeMachine {
  /** The folders of each call, in order. */
  readonly calls: string[][] = []
  private failure: Error | undefined

  exclude(folders: readonly string[]): Promise<void> {
    this.calls.push([...folders])
    return this.failure === undefined ? Promise.resolve() : Promise.reject(this.failure)
  }

  /** Makes each later call reject with `error`; undefined makes them succeed again. */
  failWith(error: Error | undefined): void {
    this.failure = error
  }
}
