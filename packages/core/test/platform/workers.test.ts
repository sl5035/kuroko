import { once } from "node:events"
import path from "node:path"
import { Worker } from "node:worker_threads"
import zlib from "node:zlib"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { PDF_TASK } from "../../src/connectors/localfs/tasks"
import {
  createWorkers,
  NetworkRefusedError,
  serveWorkerTasks,
  WORKER_DATA,
  WORKER_IDLE_MS,
  type WorkerLimits,
  type WorkerOutcome,
  type WorkerRequest,
  type Workers
} from "../../src/platform/workers"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ownTempHome } from "./support"

const SCRIPT = path.join(import.meta.dirname, "support", "workerTasks.ts")
const PDF_SCRIPT = path.join(import.meta.dirname, "support", "pdfTasks.ts")
// The support script is TypeScript, which a thread reads as the test runner's process does.
const EXEC_ARGV = ["--import", "tsx"]
const LIMITS: WorkerLimits = { timeMs: 30_000, heapMb: 32, memoryBytes: 1_073_741_824 }
const UNAVAILABLE: WorkerOutcome = { ok: false, reason: "unavailable" }
const MEBIBYTE = 2 ** 20

/** A reading of the process's memory that the test sets, and what each of the seam's readings of it found. */
interface Memory {
  resident: number
  /** What the seam's reading of this number, counted from 1, found, once the seam has taken it. */
  reading(number: number): Promise<number>
}

/**
 * The real seam on the support script, with a clock that stands still until the test moves it and a reading of the process's
 * memory that the test sets; closed when the test finishes.
 */
function seam(script: string | null = SCRIPT): { workers: Workers; clock: FakeClock; logger: MemoryLogger; memory: Memory } {
  const clock = new FakeClock()
  const logger = new MemoryLogger()
  const found: number[] = []
  const waiting = new Map<number, (value: number) => void>()
  const memory: Memory = {
    resident: 0,
    reading: (number) =>
      new Promise((resolve) => {
        const taken = found[number - 1]
        if (taken === undefined) waiting.set(number, resolve)
        else resolve(taken)
      })
  }
  const residentMemory = (): number => {
    found.push(memory.resident)
    waiting.get(found.length)?.(memory.resident)
    return memory.resident
  }
  const workers = createWorkers({ script, clock, logger, execArgv: EXEC_ARGV, residentMemory })
  onTestFinished(() => workers.close())
  return { workers, clock, logger, memory }
}

/** Asks for a task with nothing to call it off. */
function ask(workers: Workers, task: string, input: Uint8Array = new Uint8Array(0), limits = LIMITS): Promise<WorkerOutcome> {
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
    const looping = ask(workers, "loop", new Uint8Array(0), { ...LIMITS, timeMs: 30_000 })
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

  test("caps a thread's young generation too, so that one past its heap cap ends before the process does", async () => {
    const { workers } = seam()

    const outcome = await ask(workers, "heapLimit", new Uint8Array(0), { ...LIMITS, heapMb: 32 })

    if (!outcome.ok) throw new Error(`the thread's heap limit was answered with ${JSON.stringify(outcome)}`)
    // Node lets a thread past its cap take 16 MB more as it ends; V8 would let the young generation alone reach 192 MB.
    expect(outcome.value).toBeGreaterThanOrEqual(32 * MEBIBYTE)
    expect(outcome.value).toBeLessThanOrEqual((32 + 16) * MEBIBYTE)
  })

  test("ends a task once the process's memory has grown by its bound, read every 100 ms, and not a byte short of it", async () => {
    const { workers, clock, logger, memory } = seam()
    memory.resident = 300_000_000
    const first = await threadOf(workers)
    const looping = ask(workers, "loop", new Uint8Array(0), { ...LIMITS, memoryBytes: 1_073_741_824 })
    const looked = settling(looping)

    memory.resident = 300_000_000 + 1_073_741_823
    clock.advance(100)
    await clock.turn()
    expect(looked.settled()).toBe(false)
    memory.resident = 300_000_000 + 1_073_741_824
    clock.advance(99)
    await clock.turn()
    expect(looked.settled()).toBe(false)
    clock.advance(1)

    expect(await looping).toEqual({ ok: false, reason: "out_of_memory" })
    expect(await threadOf(workers)).not.toBe(first)
    expect(logger.records.map(({ fields }) => [fields.task, fields.outcome, fields.durationMs, fields.grownBytes])).toEqual([
      ["threadId", "ok", 0, undefined],
      ["loop", "out_of_memory", 200, 1_073_741_824],
      ["threadId", "ok", 0, undefined]
    ])
  })

  test("begins the next task once the thread it ended has gone, so that what that thread still took is not the next one's", async () => {
    const { workers, clock, memory } = seam()
    const ended = ask(workers, "loop")
    const next = ask(workers, "loop")
    const looked = settling(next)

    memory.resident = 1_073_741_824
    clock.advance(100)
    expect(await ended).toEqual({ ok: false, reason: "out_of_memory" })
    // A thread being ended can still be finishing a copy of a buffer it doubled.
    memory.resident = 3 * 1_073_741_824
    // The ended task read it as it began and at 100 ms: the third reading is the next task's start, after the ended thread exited.
    expect(await memory.reading(3)).toBe(3 * 1_073_741_824)
    clock.advance(100)
    await clock.turn()

    expect(looked.settled()).toBe(false)
    memory.resident = 4 * 1_073_741_824
    clock.advance(100)
    expect(await next).toEqual({ ok: false, reason: "out_of_memory" })
  })

  test("measures a task's growth from where the process stood as it began, and reads nothing for a task that ended", async () => {
    const { workers, clock, memory } = seam()
    expect(await ask(workers, "echo", new Uint8Array([7]))).toEqual({ ok: true, value: new Uint8Array([7]) })
    // What the process took between two tasks is none of the next one's.
    memory.resident = 1_073_741_824
    const looping = ask(workers, "loop")
    const looked = settling(looping)

    clock.advance(100)
    await clock.turn()
    expect(looked.settled()).toBe(false)
    memory.resident = 2 * 1_073_741_824
    clock.advance(100)

    expect(await looping).toEqual({ ok: false, reason: "out_of_memory" })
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
    const first = await threadOf(workers)
    clock.advance(59_999)
    const during = threadOf(workers)

    // Ended at its idle time, the thread would answer the task as exited, or leave the next task to another thread.
    clock.advance(1)

    expect(await during).toBe(first)
    expect(await threadOf(workers)).toBe(first)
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

const TEXT = "Weekly plan QRT-5010"
// The least heap cap, from 32 MB up in steps of 16, under which the one-page PDF reads in a thread: it fails at 16 and reads at 24.
const TEST_HEAP_MB = 32

/** A PDF of one page in Helvetica around a content stream, with the cross-reference table a writer would count out. */
function pdfOf(content: Uint8Array, filter: "FlateDecode" | null = null): Uint8Array {
  const stream = Buffer.concat([
    Buffer.from(`<< /Length ${content.length}${filter === null ? "" : ` /Filter /${filter}`} >>\nstream\n`),
    content,
    Buffer.from("\nendstream")
  ])
  const objects = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [4 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>"),
    stream
  ]
  const head = Buffer.from("%PDF-1.4\n")
  const parts = [head]
  const offsets: number[] = []
  let length = head.length
  for (const [at, body] of objects.entries()) {
    const object = Buffer.concat([Buffer.from(`${at + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")])
    offsets.push(length)
    parts.push(object)
    length += object.length
  }
  const table = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  const size = objects.length + 1
  parts.push(
    Buffer.from(`xref\n0 ${size}\n0000000000 65535 f \n${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`)
  )
  return new Uint8Array(Buffer.concat(parts))
}

/** The PDF of about 600 bytes whose one page says TEXT. */
function onePage(): Uint8Array {
  return pdfOf(Buffer.from(`BT /F1 12 Tf 72 712 Td (${TEXT}) Tj ET`))
}

/** One show a line, fifty lines down the page and then back up: pdf.js leaves out what is set off the page. */
function linesOnThePage(show: string, lines: number, size = 10): Buffer {
  const parts = [`BT /F1 ${size} Tf 14 TL 50 760 Td\n`]
  for (let line = 1; line <= lines; line += 1) parts.push(`(${show}) Tj T*\n`, line % 50 === 0 ? "0 700 Td\n" : "")
  return Buffer.from(`${parts.join("")}ET`)
}

/** A content stream that inflates to as many mebibytes as asked: one line of text, then spaces, deflated a mebibyte at a time. */
async function inflating(mebibytes: number): Promise<Buffer> {
  const deflate = zlib.createDeflate({ level: 1 })
  const chunks: Buffer[] = []
  deflate.on("data", (chunk: Buffer) => void chunks.push(chunk))
  const ended = once(deflate, "end")
  deflate.write(`BT /F1 12 Tf 72 712 Td (${TEXT}) Tj ET\n`)
  const spaces = Buffer.alloc(MEBIBYTE, " ")
  for (let written = 0; written < mebibytes; written += 1) {
    if (!deflate.write(spaces)) await once(deflate, "drain")
  }
  deflate.end()
  await ended
  return Buffer.concat(chunks)
}

/** The real seam on the core's own tasks, reading the process's own memory on a clock the test moves; closed when the test finishes. */
function pdfSeam(): { workers: Workers; clock: FakeClock; logger: MemoryLogger } {
  const clock = new FakeClock()
  const logger = new MemoryLogger()
  const workers = createWorkers({ script: PDF_SCRIPT, clock, logger, execArgv: EXEC_ARGV })
  onTestFinished(() => workers.close())
  return { workers, clock, logger }
}

/** The outcome, the clock moved on 100 ms at each turn of the event loop until it came, so that the seam reads the memory meanwhile. */
async function readWhileDecoding(clock: FakeClock, outcome: Promise<WorkerOutcome>): Promise<WorkerOutcome> {
  const looked = settling(outcome)
  while (!looked.settled()) {
    clock.advance(100)
    await clock.turn()
  }
  return outcome
}

describe("the core's PDF task in a thread", () => {
  const limits: WorkerLimits = { ...LIMITS, heapMb: TEST_HEAP_MB }

  test("reads the pages of a PDF in a thread", async () => {
    const { workers } = pdfSeam()

    expect(await ask(workers, PDF_TASK, onePage(), limits)).toEqual({ ok: true, value: { pages: [TEXT] } })
  })

  test("ends the thread of a PDF made to exhaust the parser's memory, and reads the one-page PDF under the same cap in a new thread", async () => {
    const { workers, logger } = pdfSeam()
    // A hundred thousand lines, each a text item the parser keeps.
    const exhausting = pdfOf(zlib.deflateSync(linesOnThePage(TEXT, 100_000)), "FlateDecode")

    expect(await ask(workers, PDF_TASK, exhausting, limits)).toEqual({ ok: false, reason: "out_of_memory" })
    expect(await ask(workers, PDF_TASK, onePage(), limits)).toEqual({ ok: true, value: { pages: [TEXT] } })
    expect(logger.records.map(({ fields }) => [fields.outcome, fields.code])).toEqual([
      ["out_of_memory", "ERR_WORKER_OUT_OF_MEMORY"],
      ["ok", undefined]
    ])
  })

  test("answers TooMuchTextError for a PDF whose text passes the cap", async () => {
    const { workers } = pdfSeam()
    // Five million characters in 2,500 lines, set small enough that each line stays on the page whole.
    const wordy = pdfOf(zlib.deflateSync(linesOnThePage("w".repeat(2_000), 2_500, 0.3)), "FlateDecode")

    expect(await ask(workers, PDF_TASK, wordy, { ...LIMITS, heapMb: 256 })).toEqual({
      ok: false,
      reason: "threw",
      error: "TooMuchTextError"
    })
  })

  test("keeps nothing of a file that failed to load in the thread it keeps for the next", async () => {
    const { workers } = pdfSeam()
    const answers = new Set<string>()

    // Each load that failed and was kept took about 39 KB of the heap: the 846th met the cap.
    for (let file = 0; file < 1_500; file += 1) {
      const outcome = await ask(workers, PDF_TASK, new TextEncoder().encode(`${TEXT}, which is no PDF`), limits)
      answers.add(JSON.stringify(outcome))
    }

    expect([...answers]).toEqual([JSON.stringify({ ok: false, reason: "threw", error: "InvalidPDFException" })])
    expect(await ask(workers, PDF_TASK, onePage(), limits)).toEqual({ ok: true, value: { pages: [TEXT] } })
  })

  test("prints nothing of a broken PDF", async () => {
    const worker = new Worker(PDF_SCRIPT, { workerData: WORKER_DATA, execArgv: EXEC_ARGV, stdout: true, stderr: true })
    onTestFinished(() => void worker.terminate())
    const printed: string[] = []
    worker.stdout.on("data", (chunk: Buffer) => void printed.push(chunk.toString()))
    worker.stderr.on("data", (chunk: Buffer) => void printed.push(chunk.toString()))
    const replied = once(worker, "message")

    worker.postMessage({ task: PDF_TASK, input: new TextEncoder().encode(`${TEXT}, which is no PDF`) } satisfies WorkerRequest)

    expect(await replied).toEqual([{ ok: false, error: "InvalidPDFException" }])
    // What a thread prints is all handed over by its exit.
    await worker.terminate()
    expect(printed).toEqual([])
  })

  test("ends the thread of a PDF whose stream inflates past its memory bound, and runs the next task of the seam", async () => {
    const { workers, clock, logger } = pdfSeam()
    // The clock moves at the pace of the test's turns, not the thread's: no time limit may end the task first.
    const bounded: WorkerLimits = { ...limits, timeMs: Number.MAX_SAFE_INTEGER, memoryBytes: 128 * MEBIBYTE }
    const bomb = pdfOf(await inflating(256), "FlateDecode")

    expect(await readWhileDecoding(clock, ask(workers, PDF_TASK, bomb, bounded))).toEqual({ ok: false, reason: "out_of_memory" })
    expect(await ask(workers, PDF_TASK, onePage(), bounded)).toEqual({ ok: true, value: { pages: [TEXT] } })
    expect(logger.records[0]?.fields.grownBytes).toBeGreaterThanOrEqual(128 * MEBIBYTE)
  })

  test("reads a PDF whose stream inflates to 64 MB within the heap cap and the memory bound a PDF is read under", async () => {
    const { workers, clock } = pdfSeam()
    // As above, no time limit: the memory is read at each turn while the thread decodes.
    const bounds: WorkerLimits = { timeMs: Number.MAX_SAFE_INTEGER, heapMb: 256, memoryBytes: 1_073_741_824 }
    const inflated = pdfOf(await inflating(64), "FlateDecode")

    expect(await readWhileDecoding(clock, ask(workers, PDF_TASK, inflated, bounds))).toEqual({ ok: true, value: { pages: [TEXT] } })
  })
})
