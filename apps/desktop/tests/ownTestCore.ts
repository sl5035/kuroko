import { startTestCore, tempHome, type TempHome, type TestCore, type TestCoreOptions } from "@kuroko/core/testing"
import { onTestFinished } from "vitest"
import { stoppedAfterTest } from "./stoppedAfterTest"

/** A data folder of the current test's own, removed when the test finishes. */
export function ownTempHome(): TempHome {
  const temp = tempHome()
  onTestFinished(() => temp.remove())
  return temp
}

/**
 * A whole core on a data folder of the test's own, stopped and removed when the test finishes. The folder's removal and
 * the core's stop are both arranged before the core has started, so a test that ends during the start leaves neither.
 */
export function ownTestCore(options?: TestCoreOptions, temp: TempHome = ownTempHome()): Promise<TestCore> {
  return stoppedAfterTest(startTestCore(options, temp), (testCore) => testCore.stop())
}
