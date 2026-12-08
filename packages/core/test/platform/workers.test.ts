import { once } from "node:events"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import {
  createWorkers,
  NetworkRefusedError,
  serveWorkerTasks,
  WORKER_IDLE_MS,
  type WorkerLimits,
  type WorkerOutcome,
  type WorkerRequest,
  type Workers
} from "../../src/platform/workers"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ownTempHome } from "./support"

const SCRIPT = path.join(import.meta.dirname, "support", "workerTasks.ts")
// The support script is TypeScript, which a thread reads as the test runner's process does.
const EXEC_ARGV = ["--import", "tsx"]
const LIMITS: WorkerLimits = { timeMs: 30_000, heapMb: 32 }
const UNAVAILABLE: WorkerOutcome = { ok: false, reason: "unavailable" }

/** The real seam on the support script, with a clock that stands still until the test moves it; closed when the test finishes. */
function seam(script: string | null = SCRIPT): { workers: Workers; clock: FakeClock; logger: MemoryLogger } {
  const clock = new FakeClock()
  const logger = new MemoryLogger()
  const workers = createWorkers({ script, clock, logger, execArgv: EXEC_ARGV })
  onTestFinished(() => workers.close())
  return { workers, clock, logger }
}

/** Asks for a task with nothing to call it off. */
function ask(workers: Workers, task: string, input = new Uint8Array(0), limits = LIMITS): Promise<WorkerOutcome> {
  return workers.run(task, input, limits, new AbortController().signal)
}

/** The id of the thread that ran the task, under the heap cap. */
async function threadOf(workers: Workers, heapMb = LIMITS.heapMb): Promise<unknown> {
  const outcome = await ask(workers, "threadId", new Uint8Array(0), { ...LIMITS, heapMb })
  if (!outcome.ok) throw new Error(`the thread's id was answered with ${JSON.stringify(outcome)}`)
  return outcome.value
}

/** Keeps whether the promise has settled, for a test that looks while time stands still. */
function settling(promise: Promise<unknown>): { settled(): boolean } {
  let settled = false
  const keep = (): void => void (settled = true)
  void promise.then(keep, keep)
  return { settled: () => settled }
}

describe("createWorkers", () => {
  test("answers what a task returns, after the bytes crossed", async () => {
    const { workers } = seam()

    const outcome = await ask(workers, "echo", new TextEncoder().encode("Weekly plan QRT-5010"))

    expect(outcome).toEqual({ ok: true, value: new TextEncoder().encode("Weekly plan QRT-5010") })
  })

  test("answers the name of what a task threw, and not its message", async () => {
    const { workers, logger } = seam()

    const named = await ask(workers, "fails", new TextEncoder().encode("Weekly plan QRT-5010"))
    const nameless = await ask(workers, "throwsText", new TextEncoder().encode("Weekly plan QRT-5010"))

    expect(named).toEqual({ ok: false, reason: "threw", error: "RangeError" })
    expect(nameless).toEqual({ ok: false, reason: "threw", error: "Error" })
    logger.assertNoContent(["Weekly plan QRT-5010", "QRT-5010"])
  })

  test("answers the name of what structured clone threw for a value it cannot carry", async () => {
    const { workers } = seam()

    expect(await ask(workers, "uncloneable")).toEqual({ ok: false, reason: "threw", error: "DataCloneError" })
    expect(await ask(workers, "echo", new Uint8Array([7]))).toEqual({ ok: true, value: new Uint8Array([7]) })
  })

  test("answers UnknownTask for a task the thread does not serve", async () => {
    const { workers } = seam()

    expect(await ask(workers, "toString")).toEqual({ ok: false, reason: "threw", error: "UnknownTask" })
    expect(await ask(workers, "summarise")).toEqual({ ok: false, reason: "threw", error: "UnknownTask" })
  })

  test("ends a task at 30,000 ms and not at 29,999, and runs the next in a new thread", async () => {
    const { workers, clock, logger } = seam()
    const first = await threadOf(workers)
    const looping = ask(workers, "loop", new Uint8Array(0), { timeMs: 30_000, heapMb: LIMITS.heapMb })
    const looked = settling(looping)

    clock.advance(29_999)
    await clock.turn()
    expect(looked.settled()).toBe(false)
    clock.advance(1)

    expect(await looping).toEqual({ ok: false, reason: "timeout" })
    expect(await threadOf(workers)).not.toBe(first)
    expect(logger.records.map(({ fields }) => [fields.task, fields.outcome, fields.durationMs])).toEqual([
      ["threadId", "ok", 0],
      ["loop", "timeout", 30_000],
      ["threadId", "ok", 0]
    ])
  })

  test("answers out_of_memory for a thread that passes its heap cap, and the process goes on", async () => {
    const { workers } = seam()

    expect(await ask(workers, "grow", new Uint8Array(0), { ...LIMITS, heapMb: 32 })).toEqual({ ok: false, reason: "out_of_memory" })
    expect(await ask(workers, "echo", new Uint8Array([7]))).toEqual({ ok: true, value: new Uint8Array([7]) })
  })

  test("answers exited for a thread that ends without an answer", async () => {
    const { workers } = seam()

    expect(await ask(workers, "exit")).toEqual({ ok: false, reason: "exited" })
    expect(await ask(workers, "echo", new Uint8Array([7]))).toEqual({ ok: true, value: new Uint8Array([7]) })
  })

  test("ends an idle thread 60,000 ms after its last task, and keeps it at 59,999", async () => {
    const { workers, clock } = seam()
    const first = await threadOf(workers)

    clock.advance(59_999)
    expect(await threadOf(workers)).toBe(first)
    clock.advance(60_000)

    expect(await threadOf(workers)).not.toBe(first)
    expect(WORKER_IDLE_MS).toBe(60_000)
  })

  test("keeps a thread past its idle time while a task runs in it", async () => {
    const { workers, clock } = seam()
    await threadOf(workers)
    clock.advance(59_999)
    const looping = ask(workers, "loop")

    clock.advance(1)
    // Another thread's answer takes real time, in which a thread ended at its idle time would have told of its exit.
    await threadOf(seam().workers)
    clock.advance(LIMITS.timeMs - 1)

    expect(await looping).toEqual({ ok: false, reason: "timeout" })
  })

  test("starts a new thread for a task that asks another heap cap", async () => {
    const { workers } = seam()
    const first = await threadOf(workers, 32)

    expect(await threadOf(workers, 32)).toBe(first)
    expect(await threadOf(workers, 48)).not.toBe(first)
  })

  test("runs one task at a time", async () => {
    const { workers } = seam()

    const [one, two] = await Promise.all([ask(workers, "busy"), ask(workers, "busy")])

    expect(one).toEqual({ ok: true, value: { count: 1, threadId: expect.any(Number) } })
    expect(two).toEqual(one)
  })

  test("passes nothing a task prints to the process's streams, and is not held up by it", async () => {
    const { workers, clock } = seam()
    const written = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")]
    onTestFinished(() => written.forEach((spy) => spy.mockRestore()))

    expect(await ask(workers, "chatter")).toEqual({ ok: true, value: "said" })
    // A thread's prints are all handed over by its exit, which close awaits.
    await workers.close()
    await clock.turn()

    expect(written.map((spy) => spy.mock.calls.length)).toEqual([0, 0])
  })

  test("refuses the network in a thread", async () => {
    const { workers } = seam()

    const refused = NetworkRefusedError.name

    expect(await ask(workers, "fetches")).toEqual({ ok: false, reason: "threw", error: refused })
    expect(await ask(workers, "opens")).toEqual({ ok: true, value: [refused, refused] })
  })

  test("transfers an input that owns its buffer, and copies one that is a view into a larger buffer", async () => {
    const { workers } = seam()
    const owned = new Uint8Array(600).fill(5)
    const pooled = Buffer.allocUnsafe(600).fill(9)
    expect(pooled.buffer.byteLength).toBeGreaterThan(600)

    expect(await ask(workers, "echo", owned)).toEqual({ ok: true, value: new Uint8Array(600).fill(5) })
    expect(owned.byteLength).toBe(0)
    expect(await ask(workers, "echo", pooled)).toEqual({ ok: true, value: new Uint8Array(600).fill(9) })
    expect(pooled).toEqual(Buffer.alloc(600, 9))
  })

  test("answers unavailable for an input handed over before, and runs the next", async () => {
    const { workers, logger } = seam()
    const input = new Uint8Array([3])
    await ask(workers, "echo", input)

    expect(await ask(workers, "echo", input)).toEqual(UNAVAILABLE)
    expect(await ask(workers, "echo", new Uint8Array([4]))).toEqual({ ok: true, value: new Uint8Array([4]) })
    expect(logger.records.map(({ fields }) => [fields.outcome, fields.error])).toEqual([
      ["ok", undefined],
      ["unavailable", "DataCloneError"],
      ["ok", undefined]
    ])
  })

  test("calls a task off when its signal aborts, and ends its thread", async () => {
    const { workers } = seam()
    const first = await threadOf(workers)
    const controller = new AbortController()
    const looping = workers.run("loop", new Uint8Array(0), LIMITS, controller.signal)
    const reason = new Error("the scan was called off")

    controller.abort(reason)

    await expect(looping).rejects.toBe(reason)
    expect(await threadOf(workers)).not.toBe(first)
  })

  test("rejects at once for a signal aborted before the run, and hands nothing to a thread", async () => {
    const { workers, logger } = seam()
    const input = new Uint8Array([3])
    const reason = new Error("called off before it was asked")

    await expect(workers.run("echo", input, LIMITS, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(input.byteLength).toBe(1)
    expect(logger.records).toEqual([])
  })

  test("takes a waiting run off the queue when its signal aborts, and leaves the run under way alone", async () => {
    const { workers, clock } = seam()
    const looping = ask(workers, "loop")
    const controller = new AbortController()
    const input = new Uint8Array([3])
    const waiting = workers.run("echo", input, LIMITS, controller.signal)
    const reason = new Error("called off while it waited")

    controller.abort(reason)

    await expect(waiting).rejects.toBe(reason)
    expect(input.byteLength).toBe(1)
    clock.advance(LIMITS.timeMs)
    expect(await looping).toEqual({ ok: false, reason: "timeout" })
  })

  test("answers unavailable with no script, and when the thread cannot start", async () => {
    const { home } = ownTempHome()
    const missing = seam(path.join(home, "missing.ts"))
    // A path that is neither absolute nor marked as relative, which Node refuses before it starts a thread.
    const refused = seam("workerTasks.ts")

    expect(await ask(seam(null).workers, "echo")).toEqual(UNAVAILABLE)
    expect(await ask(missing.workers, "echo")).toEqual(UNAVAILABLE)
    expect(await ask(refused.workers, "echo")).toEqual(UNAVAILABLE)
    expect(refused.logger.records.map(({ event, fields }) => [event, fields.code])).toEqual([["start_failed", "ERR_WORKER_PATH"]])
    missing.logger.assertNoContent([path.basename(home), "missing.ts"])
  })

  test("answers every waiting task unavailable at close", async () => {
    const { workers } = seam()
    const looping = ask(workers, "loop")
    const waiting = ask(workers, "echo", new Uint8Array([3]))

    await workers.close()

    expect(await looping).toEqual(UNAVAILABLE)
    expect(await waiting).toEqual(UNAVAILABLE)
    expect(await ask(workers, "echo")).toEqual(UNAVAILABLE)
  })
})

describe("serveWorkerTasks", () => {
  test("answers false in the core's own thread, and leaves its network alone", () => {
    const fetchBefore = globalThis.fetch

    expect(serveWorkerTasks({ echo: async (input) => input })).toBe(false)
    expect(globalThis.fetch).toBe(fetchBefore)
  })

  test("serves nothing in a thread started without the seam's marker", async () => {
    const worker = new Worker(SCRIPT, { execArgv: EXEC_ARGV, stdout: true, stderr: true })
    onTestFinished(() => void worker.terminate())
    worker.stdout.resume()
    worker.stderr.resume()
    const posted: unknown[] = []
    worker.on("message", (message: unknown) => void posted.push(message))

    worker.postMessage({ task: "echo", input: new Uint8Array([3]) } satisfies WorkerRequest)

    expect(await once(worker, "exit")).toEqual([0])
    expect(posted).toEqual([])
  })
})
