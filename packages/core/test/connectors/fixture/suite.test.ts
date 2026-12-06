import fs from "node:fs"
import path from "node:path"
import { describe, test } from "vitest"
import { z } from "zod"
import { createFixtureConnector } from "../../../src/connectors/fixture/index"
import { connectorSuite } from "../../../src/testing/index"
import { SMALL_WORKSPACE } from "../../server/support"

const VERSION_SCHEMA = z.object({ source: z.string(), objectId: z.string(), sourceVersion: z.string() })

const STREAM_FILES = fs.readdirSync(SMALL_WORKSPACE).filter((name) => name.endsWith(".jsonl"))
function linesOf(name: string): string[] {
  return fs.readFileSync(path.join(SMALL_WORKSPACE, name), "utf8").split("\n")
}

// What the workspace's files hold, read here line by line and not through the connector, which is what the suite judges.
const HOLDS = STREAM_FILES.flatMap(linesOf)
  .filter((line) => line !== "")
  .map((line) => VERSION_SCHEMA.parse(JSON.parse(line)))
// The text of the first message, which no log record, error or stored reason may hold.
const FIRST_TEXT = z.object({ payload: z.object({ text: z.string().min(4) }) }).parse(JSON.parse(linesOf("slack.jsonl")[0] ?? ""))
  .payload.text

// The small workspace as a recorded source: it reaches no host, and holds one message that is edited and one that is deleted.
describe("the fixture connector, on the small workspace", () => {
  connectorSuite(test, {
    // Batches of three, so that every stream but the documents' spans several and a sync can be stopped between them.
    build: ({ files }) => createFixtureConnector({ files: files(SMALL_WORKSPACE), batchSize: 3 }),
    hosts: [],
    recorded: {
      at: "2026-11-07T00:00:00.000Z",
      // A minute after the message that is deleted was posted, and a minute before it was deleted.
      during: "2026-10-21T13:03:00.000Z",
      holds: HOLDS,
      edited: [{ source: "slack", objectId: "message:C01/1792492500.000000", sourceVersion: "2026-10-20T10:41:00.000Z" }],
      deleted: [{ source: "slack", objectId: "message:C01/1792587720.000000" }],
      // A folder takes no credential: the connector names nobody, and offers each of the folder's files to read.
      credential: { identity: null, containers: STREAM_FILES.map((name) => path.basename(name, ".jsonl")) },
      planted: [FIRST_TEXT]
    }
  })
})
