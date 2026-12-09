import { describe, test } from "vitest"
import { connectorSuite, loadRecordedSource } from "../../../src/testing/index"
import { subjectOn } from "./scripted"

describe("the linear connector, on responses written from its reference", () => {
  connectorSuite(test, subjectOn(loadRecordedSource("linear", "written")))
})
