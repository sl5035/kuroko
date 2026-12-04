import { onTestFinished } from "vitest"

/**
 * Resolves with the next exception that nothing caught. The test runner leaves an uncaught exception alone while
 * another listener is registered for it, so the exception does not fail the run.
 */
export function nextUncaughtException(): Promise<unknown> {
  return new Promise((resolve) => {
    process.once("uncaughtException", resolve)
    onTestFinished(() => void process.off("uncaughtException", resolve))
  })
}
