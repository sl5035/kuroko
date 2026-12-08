import type { WorkerTasks } from "../../platform/workers"
import { pdfText } from "./pdfText"

/** The task that reads the text of a PDF. */
export const PDF_TASK = "pdf"

/** What the core's worker threads run, by name. */
export const WORKER_TASKS: WorkerTasks = { [PDF_TASK]: pdfText }
