import { WORKER_TASKS } from "../connectors/localfs/tasks"
import type { WorkerLimits, WorkerOutcome, Workers, WorkerTask, WorkerTasks } from "../platform/workers"
import { CODE_TASKS } from "../store/codeSearch"
import type { FakeClock } from "./fakeClock"

const UNAVAILABLE: WorkerOutcome = { ok: false, reason: "unavailable" }

/** Runs each task in the test's own thread; a hostile input is for the real seam's tests. */
export class InlineWorkers implements Workers {
  /** Every run asked for, in order, but one whose signal had aborted already. */
  readonly runs: Array<{ task: string; limits: WorkerLimits }> = []
  private readonly scripted = new Map<string, Array<{ outcome: WorkerOutcome; took?: { clock: FakeClock; ms: number } }>>()

  /** The core's own tasks when none are given; with `{}`, every run that is not scripted answers `unavailable`, as in a core with no script. */
  constructor(private readonly tasks: WorkerTasks = { ...WORKER_TASKS, ...CODE_TASKS }) {}

  /** Has the next run of the task answer this outcome, without running it; given `took`, only once that clock has moved so far. */
  answer(task: string, outcome: WorkerOutcome, took?: { clock: FakeClock; ms: number }): void {
    this.scripted.set(task, [...(this.scripted.get(task) ?? []), { outcome, took }])
  }

  async run(task: string, input: Uint8Array, limits: WorkerLimits, signal: AbortSignal): Promise<WorkerOutcome> {
    signal.throwIfAborted()
    this.runs.push({ task, limits })
    const bytes = handedOver(input)
    // An input handed over before reaches no thread, and the outcome scripted for one is left for the next run.
    if (bytes === null) return UNAVAILABLE
    const scripted = this.scripted.get(task)?.shift()
    if (scripted !== undefined) {
      scripted.took?.clock.advance(scripted.took.ms)
      return scripted.outcome
    }
    const own = Object.hasOwn(this.tasks, task) ? this.tasks[task] : undefined
    return own === undefined ? UNAVAILABLE : await untilAborted(signal, () => outcomeOf(own, bytes))
  }

  /** Changes nothing: a test platform outlives the cores started on it, and each of them closes it as it stops. */
  close(): Promise<void> {
    return Promise.resolve()
  }
}

/** The bytes as a thread receives them: a buffer the input owns whole is moved, which detaches the input; any other is copied. */
function handedOver(input: Uint8Array): Uint8Array | null {
  const { buffer } = input
  if (!(buffer instanceof ArrayBuffer) || input.byteOffset !== 0 || input.byteLength !== buffer.byteLength) return new Uint8Array(input)
  try {
    return structuredClone(input, { transfer: [buffer] })
  } catch {
    // A buffer that was moved before cannot be moved again: the real seam answers such a run unavailable.
    return null
  }
}

/** What the task's thread would answer: its value, or the name of what it threw and never the message. */
async function outcomeOf(task: WorkerTask, bytes: Uint8Array): Promise<WorkerOutcome> {
  try {
    return { ok: true, value: await task(bytes) }
  } catch (err) {
    return { ok: false, reason: "threw", error: nameOf(err) }
  }
}

/** The name of what was thrown, or "Error" for a value with none, as a thread answers it. */
function nameOf(thrown: unknown): string {
  return typeof thrown === "object" && thrown !== null && "name" in thrown && typeof thrown.name === "string" ? thrown.name : "Error"
}

/** The run's outcome, or its signal's reason should the signal abort first, as the real seam ends the thread then. */
function untilAborted(signal: AbortSignal, run: () => Promise<WorkerOutcome>): Promise<WorkerOutcome> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    void run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort))
  })
}
