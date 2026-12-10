import type { WorkerOutcome, Workers } from "../../platform/workers"
import type { ReadFailure } from "./manifest"
import { pdfPagesSchema, TooMuchTextError } from "./pdfText"
import { PDF_TASK } from "./tasks"
import { pdfPagesText } from "./text"

/** The most bytes of a PDF that are read: a larger one is too large. */
export const PDF_CAP_BYTES = 52_428_800
/** How long the thread may take over one PDF, in milliseconds. */
export const PDF_TIME_MS = 30_000
/** The most the heap of a PDF's thread may grow to, in megabytes. */
export const PDF_HEAP_MB = 256
/** How far the process's memory may grow while a PDF is read, in bytes: pdf.js decodes a stream into memory the heap cap does not count. */
export const PDF_MEMORY_BYTES = 1_073_741_824

// What pdf.js throws for a PDF that asks for a password it was not given.
const PASSWORD_REFUSED = "PasswordException"

/**
 * The text of a PDF, read in a worker thread within the bounds above, or why it could not be read. The bytes are the seam's once
 * handed over; this rejects only when the signal aborts, with its reason.
 */
export async function pdfTextOf(
  workers: Workers,
  bytes: Uint8Array,
  signal: AbortSignal
): Promise<{ text: string } | { failure: ReadFailure }> {
  const outcome = await workers.run(PDF_TASK, bytes, { timeMs: PDF_TIME_MS, heapMb: PDF_HEAP_MB, memoryBytes: PDF_MEMORY_BYTES }, signal)
  if (!outcome.ok) return { failure: failureOf(outcome) }
  const pages = pdfPagesSchema.safeParse(outcome.value)
  return pages.success ? pdfPagesText(pages.data.pages) : { failure: "unreadable" }
}

/** Why a PDF could not be read, by how its thread's run ended. */
function failureOf(outcome: Exclude<WorkerOutcome, { ok: true }>): ReadFailure {
  switch (outcome.reason) {
    case "threw":
      if (outcome.error === PASSWORD_REFUSED) return "encrypted"
      return outcome.error === TooMuchTextError.name ? "too_large" : "unreadable"
    case "timeout":
      return "timeout"
    // Past the thread's heap cap or the process's memory bound: more than a thread may hold to read it.
    case "out_of_memory":
      return "too_large"
    case "exited":
      return "worker_exited"
    case "unavailable":
      return "no_worker"
  }
}
