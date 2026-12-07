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

  test("exports the double for a speech-to-text provider", () => {
    expect(Object.keys(testing)).toEqual(expect.arrayContaining(["ScriptedStt", "ScriptedSttStream"]))
  })

  test("exports the doubles for the model providers", () => {
    expect(Object.keys(testing)).toEqual(expect.arrayContaining(["HashEmbedder", "ScriptedLlm", "UnscriptedCallError", "hashEmbedding"]))
  })

  test("exports the stand-ins for a source", () => {
    expect(Object.keys(testing)).toEqual(
      expect.arrayContaining([
        "ScriptedSource",
        "ScriptedStream",
        "loadRecordedSource",
        "recordedSourceFileSchema",
        "recordedSourcePath",
        "EXAMPLE_ENTRY",
        "EXAMPLE_HOSTS",
        "createExampleConnector",
        "LINEAR_WORKSPACE",
        "answerLinear"
      ])
    )
  })

  test("exports the recorder's commands, the scan and the shape", () => {
    expect(Object.keys(testing)).toEqual(
      expect.arrayContaining([
        "RECORDER_COMMANDS",
        "RECORDER_USAGE",
        "runRecorder",
        "secretVariable",
        "scanRecordings",
        "scanText",
        "readShape",
        "shapeOf",
        "shapeProblems"
      ])
    )
  })
})
