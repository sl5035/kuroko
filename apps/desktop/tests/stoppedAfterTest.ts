import { onTestFinished } from "vitest"

/**
 * Has what a test starts stopped when the test finishes, also when it is still starting then: a test whose time runs out
 * during the start would otherwise leave it running.
 */
export function stoppedAfterTest<Started>(starting: Promise<Started>, stop: (started: Started) => Promise<void>): Promise<Started> {
  onTestFinished(() =>
    starting.then(
      stop,
      // A start that failed left nothing to stop, and whoever awaits it hears of the failure.
      () => {}
    )
  )
  return starting
}
