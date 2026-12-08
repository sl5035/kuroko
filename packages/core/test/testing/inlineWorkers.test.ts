import { describe, expect, test } from "vitest"
import type { WorkerLimits, WorkerOutcome } from "../../src/platform/workers"
import { FakeClock, InlineWorkers } from "../../src/testing/index"

const LIMITS: WorkerLimits = { timeMs: 30_000, heapMb: 256, memoryBytes: 1_073_741_824 }
const UNAVAILABLE: WorkerOutcome = { ok: false, reason: "unavailable" }

/** Asks for a task with nothing to call it off. */
function ask(workers: InlineWorkers, task: string, input = new Uint8Array(0)): Promise<WorkerOutcome> {
  return workers.run(task, input, LIMITS, new AbortController().signal)
}

describe("InlineWorkers", () => {
  test("runs a task in the test's thread and records the run with its limits", async () => {
    const read: string[] = []
    const workers = new InlineWorkers({
      upper: async (input) => {
        const text = new TextDecoder().decode(input)
        read.push(text)
        return text.toUpperCase()
      }
    })
    const limits = { timeMs: 5_000, heapMb: 64, memoryBytes: 536_870_912 }

    const outcome = await workers.run("upper", new TextEncoder().encode("weekly plan"), limits, new AbortController().signal)

    expect(outcome).toEqual({ ok: true, value: "WEEKLY PLAN" })
    expect(read).toEqual(["weekly plan"])
    expect(workers.runs).toEqual([{ task: "upper", limits: { timeMs: 5_000, heapMb: 64, memoryBytes: 536_870_912 } }])
  })

  test("answers the name of what a task threw, and not its message", async () => {
    const workers = new InlineWorkers({
      fails: async (input) => {
        throw new RangeError(`the task read ${new TextDecoder().decode(input)}`)
      },
      throwsText: async (input) => {
        throw new TextDecoder().decode(input)
      }
    })

    expect(await ask(workers, "fails", new TextEncoder().encode("QRT-5010"))).toEqual({ ok: false, reason: "threw", error: "RangeError" })
    expect(await ask(workers, "throwsText", new TextEncoder().encode("QRT-5010"))).toEqual({ ok: false, reason: "threw", error: "Error" })
  })

  test("answers unavailable for a task it does not have, as a core with no thread to run it does", async () => {
    const workers = new InlineWorkers({ echo: async (input) => input })

    expect(await ask(workers, "toString")).toEqual(UNAVAILABLE)
    expect(await ask(new InlineWorkers(), "echo")).toEqual(UNAVAILABLE)
    expect(workers.runs).toEqual([{ task: "toString", limits: LIMITS }])
  })

  test("answers a scripted outcome once, then runs the task", async () => {
    const workers = new InlineWorkers({ echo: async (input) => input })
    workers.answer("echo", { ok: false, reason: "timeout" })
    workers.answer("echo", { ok: false, reason: "threw", error: "PasswordException" })
    workers.answer("summarise", { ok: true, value: "scripted" })

    expect(await ask(workers, "echo", new Uint8Array([1]))).toEqual({ ok: false, reason: "timeout" })
    expect(await ask(workers, "echo", new Uint8Array([2]))).toEqual({ ok: false, reason: "threw", error: "PasswordException" })
    expect(await ask(workers, "echo", new Uint8Array([3]))).toEqual({ ok: true, value: new Uint8Array([3]) })
    expect(await ask(workers, "summarise")).toEqual({ ok: true, value: "scripted" })
    expect(await ask(workers, "summarise")).toEqual(UNAVAILABLE)
    expect(workers.runs.map(({ task }) => task)).toEqual(["echo", "echo", "echo", "summarise", "summarise"])
  })

  test("moves the clock it is given by the time a scripted run took, as the run answers, and moves none for a run given none", async () => {
    const clock = new FakeClock()
    const workers = new InlineWorkers()
    workers.answer("pdf", { ok: false, reason: "exited" }, { clock, ms: 5_000 })
    workers.answer("pdf", { ok: false, reason: "unavailable" })
    const scriptedAt = clock.monotonic()

    expect(await ask(workers, "pdf", new Uint8Array(8))).toEqual({ ok: false, reason: "exited" })
    const answeredAt = clock.monotonic()
    expect(await ask(workers, "pdf", new Uint8Array(8))).toEqual(UNAVAILABLE)

    expect([scriptedAt, answeredAt, clock.monotonic()]).toEqual([0, 5_000, 5_000])
  })

  test("rejects with the reason of an aborted signal", async () => {
    let started = 0
    const workers = new InlineWorkers({
      wait: () => {
        started += 1
        // A task that is still reading when its run is called off.
        return new Promise(() => {})
      }
    })
    const before = new Error("called off before it was asked")
    const input = new Uint8Array([3])
    await expect(workers.run("wait", input, LIMITS, AbortSignal.abort(before))).rejects.toBe(before)
    const controller = new AbortController()
    const running = workers.run("wait", new Uint8Array([4]), LIMITS, controller.signal)
    const during = new Error("called off while it ran")

    controller.abort(during)

    await expect(running).rejects.toBe(during)
    expect(started).toBe(1)
    expect(input.byteLength).toBe(1)
    expect(workers.runs).toEqual([{ task: "wait", limits: LIMITS }])
  })

  test("detaches an input that owns its buffer, as a thread's transfer does", async () => {
    const workers = new InlineWorkers({ echo: async (input) => input })
    const owned = new Uint8Array(600).fill(5)
    const pooled = Buffer.allocUnsafe(600).fill(9)
    expect(pooled.buffer.byteLength).toBeGreaterThan(600)

    expect(await ask(workers, "echo", owned)).toEqual({ ok: true, value: new Uint8Array(600).fill(5) })
    expect(owned.byteLength).toBe(0)
    expect(await ask(workers, "echo", pooled)).toEqual({ ok: true, value: new Uint8Array(600).fill(9) })
    expect(pooled).toEqual(Buffer.alloc(600, 9))
    expect(await ask(workers, "echo", owned)).toEqual(UNAVAILABLE)
  })

  test("detaches an input whose outcome is scripted, and one it has no task for", async () => {
    const workers = new InlineWorkers()
    workers.answer("pdf", { ok: false, reason: "out_of_memory" })
    const [scripted, unserved] = [new Uint8Array(8), new Uint8Array(8)]

    expect(await ask(workers, "pdf", scripted)).toEqual({ ok: false, reason: "out_of_memory" })
    expect(await ask(workers, "summarise", unserved)).toEqual(UNAVAILABLE)
    expect([scripted.byteLength, unserved.byteLength]).toEqual([0, 0])
  })

  test("runs the core's own PDF task when it is given no tasks", async () => {
    const workers = new InlineWorkers()

    expect(await ask(workers, "pdf", new TextEncoder().encode("Weekly plan QRT-5010, which is no PDF"))).toEqual({
      ok: false,
      reason: "threw",
      error: "InvalidPDFException"
    })
  })

  test("goes on answering after its close, as a test platform outlives the cores that close it", async () => {
    const workers = new InlineWorkers({ echo: async (input) => input })

    await workers.close()

    expect(await ask(workers, "echo", new Uint8Array([7]))).toEqual({ ok: true, value: new Uint8Array([7]) })
  })
})
