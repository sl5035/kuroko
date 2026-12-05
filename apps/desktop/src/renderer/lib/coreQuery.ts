import type { MethodResult } from "@kuroko/protocol"
import type { CoreCallReply, CoreFailure, WindowMethod } from "@shared/ipc"
import type { CoreState } from "@shared/types"

/** What a window knows of a call to the core: the last result, what went wrong with the last call, and whether an answer is awaited. */
export interface CoreAnswer<M extends WindowMethod> {
  data: MethodResult<M> | null
  error: CoreFailure | null
  loading: boolean
}

/** Whether the core is still to come: its state is not known yet, or it is starting, or about to be started again. */
function onItsWay(state: CoreState | null): boolean {
  return state === null || state === "starting" || state === "restarting"
}

/**
 * One call to the core, made when the core is ready and again each time it becomes ready. While the core is on its
 * way nothing is asked and the answer is awaited; once it has failed or stopped, the shell is asked and says so.
 */
export class CoreQuery<M extends WindowMethod> {
  private current: CoreAnswer<M> = { data: null, error: null, loading: true }
  private coreState: CoreState | null = null
  /** Counts the calls made, so that an answer to any but the latest is dropped. */
  private calls = 0
  /** Whether the latest call is still to be answered. */
  private asking = false
  private readonly listeners = new Set<() => void>()

  /** `ask` makes the call, and resolves to a failure rather than reject. */
  constructor(private readonly ask: () => Promise<CoreCallReply<M>>) {}

  /** The same object until something changes, which is what React's useSyncExternalStore needs of a snapshot. */
  readonly answer = (): CoreAnswer<M> => this.current

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Told how the core is doing, each time that is learnt. */
  coreIs(state: CoreState): void {
    this.coreState = state
    if (onItsWay(state)) {
      // An answer still awaited was asked of a core that has gone: the next one is what counts.
      this.calls += 1
      this.asking = false
      this.awaitAnswer()
    } else {
      this.load()
    }
  }

  /**
   * Asks again, as a timer does, unless the answer to the last call is still awaited: that answer is taken when it
   * comes, and one more call would only wait behind it. A core that is on its way is not asked: it is when it is ready.
   */
  readonly reload = (): void => {
    if (!onItsWay(this.coreState) && !this.asking) this.load()
  }

  /**
   * Asks again because what the call is answered with has changed. An answer that is still awaited was asked for
   * before the change, so it is dropped when it comes. A core that is on its way is asked when it is ready.
   */
  readonly changed = (): void => {
    if (!onItsWay(this.coreState)) this.load()
  }

  /**
   * Takes a result that came another way: as the answer to a change, which holds what this call is answered with from
   * then on. An answer that is still awaited was asked for before that, so it is dropped when it comes.
   */
  readonly take = (result: MethodResult<M>): void => {
    this.calls += 1
    this.asking = false
    this.set({ data: result, error: null, loading: false })
  }

  private load(): void {
    const call = ++this.calls
    this.asking = true
    this.awaitAnswer()
    void this.ask().then((reply) => {
      if (call !== this.calls) return
      this.asking = false
      // What was known before a failure is kept beside it.
      this.set(reply.ok ? { data: reply.result, error: null, loading: false } : { ...this.current, error: reply.error, loading: false })
    })
  }

  private awaitAnswer(): void {
    if (!this.current.loading) this.set({ ...this.current, loading: true })
  }

  private set(next: CoreAnswer<M>): void {
    this.current = next
    for (const listener of this.listeners) listener()
  }
}
