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
        "InlineWorkers",
        "MadeUpFiles",
        "MemoryLogger",
        "MemoryTimeMachine",
        "RecordedHttp",
        "ScriptedFolderWatch",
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

  test("exports the doubles for the model providers, and the failure a provider's call ends in", () => {
    expect(Object.keys(testing)).toEqual(
      expect.arrayContaining(["HashEmbedder", "ProviderError", "ScriptedLlm", "UnscriptedCallError", "hashEmbedding"])
    )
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
        "answerLinear",
        "SLACK_WORKSPACE",
        "answerSlack"
      ])
    )
  })

  test("exports the recorder's commands, the scan and the shape", () => {
    expect(Object.keys(testing)).toEqual(
      expect.arrayContaining(["RECORDER_COMMANDS", "RECORDER_USAGE", "runRecorder", "scanRecordings", "shapeOf", "shapeProblems"])
    )
  })

  test("exports what tells a line check among a double's requests, and a reply that confirms the line of one", () => {
    expect(Object.keys(testing)).toEqual(expect.arrayContaining(["confirming", "isLineCheck"]))
  })
})
