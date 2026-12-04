import { describe, expect, test } from "vitest"
import * as testing from "../../src/testing/index"

describe("the testing entry", () => {
  test("exports the harness for a whole core and the suite every connector must pass", () => {
    expect(Object.keys(testing)).toEqual(expect.arrayContaining(["connectorSuite", "startTestCore"]))
  })

  test("exports the doubles for the platform seams", () => {
    expect(Object.keys(testing)).toEqual(
      expect.arrayContaining([
        "FakeClock",
        "MemoryLogger",
        "RecordedHttp",
        "ScriptedSocket",
        "ScriptedSockets",
        "UnrecordedRequestError",
        "assertTemporaryHome",
        "createTestPlatform",
        "fakeLoopDelay",
        "tempHome"
      ])
    )
  })
})
