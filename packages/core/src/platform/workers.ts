import { isMainThread, type MessagePort, parentPort, Worker, workerData } from "node:worker_threads"
import { z } from "zod"
import type { Cancel, Clock } from "./clock"
import { errorCode, KurokoError } from "./errors"
import { errorFields, type LogFields, type Logger } from "./logger"

/** The bounds one task runs within: past any of them, its thread is ended. */
export interface WorkerLimits {
  /** Milliseconds from the task's start, on the seam's clock. */
  timeMs: number
  /** The most the thread's heap may grow to, in megabytes, besides the 8 of its young generation. It does not count array buffers. */
  heapMb: number
  /**
   * How far the process's resident memory may grow above where it stood when the task began, in bytes: growth that reaches it
   * ends the thread. It counts the array buffers the heap cap does not, and is read every 100 ms on the seam's clock.
   */
  memoryBytes: number
}

/** How a task ended. `value` is whatever the task returned, as structured clone carries it: the caller validates it with zod. */
export type WorkerOutcome =
  | { ok: true; value: unknown }
  | { ok: false; reason: "threw"; error: string } // the error's name, never its message
  | { ok: false; reason: "timeout" | "out_of_memory" | "exited" | "unavailable" }

/** Runs tasks in a thread of the core's own process, one at a time. */
export interface Workers {
  /**
   * Runs a task by name once every task before it has ended. `input` is the seam's once handed over: it is transferred to the
   * thread, or copied first where it does not own its whole buffer. Rejects only when `signal` aborts, with its reason; the
   * thread is ended then.
   */
  run(task: string, input: Uint8Array, limits: WorkerLimits, signal: AbortSignal): Promise<WorkerOutcome>
  /** Ends the thread, if one runs, and answers every waiting task `unavailable`. */
  close(): Promise<void>
}

/** A task a thread can run: bytes in, plain data out. */
export type WorkerTask = (input: Uint8Array) => Promise<unknown>
export type WorkerTasks = Readonly<Record<string, WorkerTask>>

/** How long a thread is kept after its last task ends, in milliseconds. */
export const WORKER_IDLE_MS = 60_000

/** What `createWorkers` hands each thread it starts as `workerData`: only a thread that holds it is served tasks. */
export const WORKER_DATA = "kuroko-worker-tasks"

/** What the core's thread sends a worker thread; `input` is transferred, not copied. */
export interface WorkerRequest {
  task: string
  input: Uint8Array
}
/** What a worker thread answers. */
export type WorkerReply = { ok: true; value: unknown } | { ok: false; error: string }

/** What `fetch`, `WebSocket` and `EventSource` throw in a thread that serves tasks. */
export class NetworkRefusedError extends KurokoError {
  constructor() {
    super("a worker thread may not reach the network")
  }
}

const REQUEST_SCHEMA = z.object({ task: z.string(), input: z.instanceof(Uint8Array) })
const REPLY_SCHEMA = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() })
])
// What a thread answers for a task it does not have, and for a message that names none.
const UNKNOWN_TASK = "UnknownTask"
const UNAVAILABLE: WorkerOutcome = { ok: false, reason: "unavailable" }
// Between two readings a task can pass its memory bound by what it takes in this time.
const MEMORY_READ_MS = 100
// Node lets a thread past its heap cap take 16 MB more as it ends, and V8 ends the whole process past that: a young
// generation left to grow to 192 MB can promote more than that in one collection.
const YOUNG_GENERATION_MB = 8

/**
 * Answers false in the main thread and does nothing there. In any other thread answers true, and serves the tasks only where
 * `workerData` is WORKER_DATA, after replacing `fetch`, `WebSocket` and `EventSource` with functions that throw.
 */
export function serveWorkerTasks(tasks: WorkerTasks): boolean {
  if (isMainThread) return false
  const port = parentPort
  if (workerData !== WORKER_DATA || port === null) return true
  // A task reads the bytes it is handed. Only the core's own seams reach the network, and none of them runs here.
  for (const name of ["fetch", "WebSocket", "EventSource"]) {
    Object.defineProperty(globalThis, name, { value: refuseTheNetwork, writable: false, configurable: false })
  }
  port.on("message", (message: unknown) => void answer(port, tasks, message))
  return true
}

// A function and not an arrow: `new WebSocket(…)` must reach the throw, where an arrow would fail as no constructor.
function refuseTheNetwork(): never {
  throw new NetworkRefusedError()
}

async function answer(port: MessagePort, tasks: WorkerTasks, message: unknown): Promise<void> {
  const reply = await replyTo(tasks, message)
  try {
    port.postMessage(reply)
  } catch (err) {
    // Structured clone refuses some values, such as a function: its refusal is answered in their place.
    port.postMessage({ ok: false, error: nameOf(err) } satisfies WorkerReply)
  }
}

async function replyTo(tasks: WorkerTasks, message: unknown): Promise<WorkerReply> {
  const request = REQUEST_SCHEMA.safeParse(message)
  const task = request.success && Object.hasOwn(tasks, request.data.task) ? tasks[request.data.task] : undefined
  if (!request.success || task === undefined) return { ok: false, error: UNKNOWN_TASK }
  try {
    return { ok: true, value: await task(request.data.input) }
  } catch (err) {
    return { ok: false, error: nameOf(err) }
  }
}

/** The name of what was thrown, or "Error" for a value with none: never its message, which can quote what the task read. */
function nameOf(thrown: unknown): string {
  return typeof thrown === "object" && thrown !== null && "name" in thrown && typeof thrown.name === "string" ? thrown.name : "Error"
}

/** A task asked for, and what settles its promise. */
interface Run {
  task: string
  input: Uint8Array
  limits: WorkerLimits
  answer(outcome: WorkerOutcome): void
}

/** The run a thread holds now: its thread, when it was posted, and what calls off its time limit and its reading of memory. */
interface Underway {
  run: Run
  worker: Worker
  startedAt: number
  cancelLimits: Cancel
}

/**
 * The real seam. A thread is started from `script` with `workerData: WORKER_DATA`, `resourceLimits.maxOldGenerationSizeMb` set to the
 * task's `heapMb` and a young generation of 8 MB, its own stdout and stderr (read and dropped, never passed to the process's), and
 * `execArgv` when given. With no script every task answers `unavailable`. `residentMemory` stands in for the process's own reading
 * in tests of the seam itself.
 */
export function createWorkers(options: {
  script: string | null
  clock: Clock
  logger: Logger
  execArgv?: readonly string[]
  residentMemory?: () => number
}): Workers {
  const { script, clock, logger, execArgv, residentMemory = () => process.memoryUsage.rss() } = options
  const waiting: Run[] = []
  // Every thread that has not exited, the ones being ended among them: close() waits for each.
  const threads = new Set<Worker>()
  let kept: { worker: Worker; heapMb: number } | null = null
  let underway: Underway | null = null
  let cancelIdle: Cancel = () => {}
  let closed = false

  function start(heapMb: number): Worker | null {
    if (script === null) return null
    let worker: Worker
    try {
      worker = new Worker(script, {
        workerData: WORKER_DATA,
        resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: YOUNG_GENERATION_MB },
        stdout: true,
        stderr: true,
        ...(execArgv === undefined ? {} : { execArgv: [...execArgv] })
      })
    } catch (err) {
      logger.warn("workers", "start_failed", errorFields(err))
      return null
    }
    threads.add(worker)
    // What a task prints can quote what it read, and the process's own streams are not the core's to write to.
    worker.stdout.resume()
    worker.stderr.resume()
    worker.on("message", (message: unknown) => replied(worker, message))
    worker.on("error", (err) => gone(worker, endOf(err), errorFields(err)))
    worker.on("exit", () => {
      threads.delete(worker)
      gone(worker, "exited")
      next()
    })
    return worker
  }

  // A thread is ended whatever it is doing. Its promise only resolves, at the thread's exit, which close() waits for.
  function end(worker: Worker): void {
    if (kept?.worker === worker) kept = null
    void worker.terminate()
  }

  // A thread being ended can still take memory, which must not count against the next task: no task begins until
  // every thread but the one kept has exited.
  function next(): void {
    while (underway === null && [...threads].every((worker) => worker === kept?.worker)) {
      const run = waiting.shift()
      if (run === undefined) return
      begin(run)
    }
  }

  function begin(run: Run): void {
    cancelIdle()
    if (kept !== null && kept.heapMb !== run.limits.heapMb) end(kept.worker)
    const worker = kept?.worker ?? start(run.limits.heapMb)
    if (worker === null) return run.answer(UNAVAILABLE)
    kept = { worker, heapMb: run.limits.heapMb }
    const cancelLimit = clock.setTimeout(() => {
      end(worker)
      finish({ ok: false, reason: "timeout" })
    }, run.limits.timeMs)
    const cancelReading = limitMemory(worker, run.limits.memoryBytes)
    const cancelLimits = (): void => {
      cancelLimit()
      cancelReading()
    }
    underway = { run, worker, startedAt: clock.monotonic(), cancelLimits }
    try {
      const { bytes, buffer } = movable(run.input)
      worker.postMessage({ task: run.task, input: bytes } satisfies WorkerRequest, [buffer])
    } catch (err) {
      // An input that cannot be handed over, such as one handed over before, reached no thread: the next run may.
      finish(UNAVAILABLE, errorFields(err))
    }
  }

  // A task can fill array buffers, which no heap cap counts, so the whole process's memory is read while it runs.
  function limitMemory(worker: Worker, memoryBytes: number): Cancel {
    const before = residentMemory()
    let cancelNext: Cancel = () => {}
    const readLater = (): void => {
      cancelNext = clock.setTimeout(() => {
        const grownBytes = residentMemory() - before
        if (grownBytes < memoryBytes) return readLater()
        end(worker)
        finish({ ok: false, reason: "out_of_memory" }, { grownBytes })
      }, MEMORY_READ_MS)
    }
    readLater()
    return () => cancelNext()
  }

  function replied(worker: Worker, message: unknown): void {
    if (underway?.worker !== worker) return
    const reply = REPLY_SCHEMA.safeParse(message)
    if (!reply.success) {
      // A thread that serves posts replies alone: one that posts anything else is not trusted with another task.
      end(worker)
      return finish({ ok: false, reason: "exited" })
    }
    finish(reply.data.ok ? { ok: true, value: reply.data.value } : { ok: false, reason: "threw", error: reply.data.error })
  }

  // A thread that ended by itself is not kept, and the run it held ends with it.
  function gone(worker: Worker, reason: "out_of_memory" | "unavailable" | "exited", fields: LogFields = {}): void {
    if (kept?.worker === worker) kept = null
    if (underway?.worker === worker) finish({ ok: false, reason }, fields)
  }

  /** Takes the run under way off its thread, logged with how it ended, and hands it back to be settled. */
  function release(ending: string, fields: LogFields): Run | null {
    if (underway === null) return null
    const { run, startedAt, cancelLimits } = underway
    underway = null
    cancelLimits()
    logger.info("workers", "run", { task: run.task, outcome: ending, durationMs: Math.round(clock.monotonic() - startedAt), ...fields })
    return run
  }

  // Settles the run under way. A thread still kept then is ended once it has idled WORKER_IDLE_MS, unless a run begins first.
  function finish(outcome: WorkerOutcome, fields: LogFields = {}): void {
    const logged = !outcome.ok && outcome.reason === "threw" ? { ...fields, error: outcome.error } : fields
    release(outcome.ok ? "ok" : outcome.reason, logged)?.answer(outcome)
    const idle = kept
    if (idle !== null) cancelIdle = clock.setTimeout(() => end(idle.worker), WORKER_IDLE_MS)
    next()
  }

  return {
    run(task, input, limits, signal) {
      if (signal.aborted) return Promise.reject(signal.reason)
      if (script === null || closed) return Promise.resolve(UNAVAILABLE)
      return new Promise((resolve, reject) => {
        const run: Run = {
          task,
          input,
          limits,
          answer(outcome) {
            signal.removeEventListener("abort", onAbort)
            resolve(outcome)
          }
        }
        function onAbort(): void {
          const at = waiting.indexOf(run)
          if (at !== -1) waiting.splice(at, 1)
          if (underway?.run === run) {
            end(underway.worker)
            release("aborted", {})
          }
          reject(signal.reason)
          next()
        }
        signal.addEventListener("abort", onAbort, { once: true })
        waiting.push(run)
        next()
      })
    },
    async close() {
      closed = true
      cancelIdle()
      for (const run of waiting.splice(0)) run.answer(UNAVAILABLE)
      if (underway !== null) {
        end(underway.worker)
        finish(UNAVAILABLE)
      }
      await Promise.all([...threads].map((worker) => worker.terminate()))
    }
  }
}

/** What a thread's error says of how the task it held ended. */
function endOf(err: unknown): "out_of_memory" | "unavailable" | "exited" {
  const code = errorCode(err)
  if (code === "ERR_WORKER_OUT_OF_MEMORY") return "out_of_memory"
  // Node starts a thread on a script that is not there and fails only as it loads it, with the code of the loader in use:
  // such a thread could never serve, as one Node refused to start could not.
  const scriptMissing = code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND"
  return scriptMissing ? "unavailable" : "exited"
}

/** The input as bytes whose whole buffer can be moved to a thread: moving a buffer moves all of it, so a view into a larger one is copied. */
function movable(input: Uint8Array): { bytes: Uint8Array; buffer: ArrayBuffer } {
  const { buffer } = input
  if (buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === buffer.byteLength) return { bytes: input, buffer }
  const copy = new Uint8Array(input)
  return { bytes: copy, buffer: copy.buffer }
}
