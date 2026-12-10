import { describe, test } from "vitest"
import { connectorSuite, loadRecordedSource } from "../../../src/testing/index"
import { subjectOn } from "./writeRecording"

describe("the notion connector, on responses written from its reference", () => {
  connectorSuite(test, subjectOn(loadRecordedSource("notion", "written")))
})
