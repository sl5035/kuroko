import { getHeapStatistics } from "node:v8"
import { threadId } from "node:worker_threads"
import { serveWorkerTasks, type WorkerTasks } from "../../../src/platform/workers"

// About a kilobyte a line, and a thousand and twenty-four lines: a megabyte in all.
const CHATTER_LINE = "chatter ".repeat(128)
const CHATTER_LINES = 1_024

/** The tasks the tests of the worker seam ask a thread for, each doing one thing a real task could. */
function supportTasks(): WorkerTasks {
  // The tasks under way in this thread, which the seam runs one at a time.
  let underWay = 0
  return {
    echo: async (input) => input,
    fails: async (input) => {
      throw new RangeError(`the task read ${new TextDecoder().decode(input)}`)
    },
    throwsText: async (input) => {
      throw new TextDecoder().decode(input)
    },
    uncloneable: async () => () => null,
    loop: async () => {
      while (true) {
        // A parser that never returns: only the end of its thread stops it.
      }
    },
    grow: async () => {
      const held: number[][] = []
      while (true) held.push(Array.from({ length: 10_000 }, (_, at) => at))
    },
    exit: async () => process.exit(3),
    threadId: async () => threadId,
    heapLimit: async () => getHeapStatistics().heap_size_limit,
    busy: async () => {
      underWay += 1
      const count = underWay
      await new Promise((resolve) => setImmediate(resolve))
      underWay -= 1
      return { count, threadId }
    },
    chatter: async () => {
      for (let line = 0; line < CHATTER_LINES; line += 1) console.log(CHATTER_LINE)
      console.error(CHATTER_LINE)
      return "said"
    },
    fetches: async () => fetch("http://127.0.0.1:1/"),
    opens: async () => [() => new WebSocket("ws://127.0.0.1:1/"), () => new EventSource("http://127.0.0.1:1/")].map(nameThrownBy)
  }
}

/** The name of what the function throws, or null when it returns. */
function nameThrownBy(open: () => unknown): string | null {
  try {
    open()
    return null
  } catch (err) {
    return err instanceof Error ? err.name : typeof err
  }
}

serveWorkerTasks(supportTasks())
