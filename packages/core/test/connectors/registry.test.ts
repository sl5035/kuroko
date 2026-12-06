import fs from "node:fs"
import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, SourceEvent } from "../../src/connectors/contract"
import { createConnector } from "../../src/connectors/registry"
import type { Files } from "../../src/platform/files"
import { createTestPlatform } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"

const WINDOW = { end: "9999-12-31T23:59:59.999Z" }
/** A signal nothing aborts. */
const NEVER = new AbortController().signal

/** A made-up document, tombstoned at the given second of a made-up minute. */
function removal(objectId: string, second: number): SourceEvent {
  const occurredAt = new Date(Date.UTC(2026, 2, 2, 9, 0, second)).toISOString()
  return {
    source: "gdrive",
    kind: "document",
    objectId,
    sourceVersion: occurredAt,
    op: "tombstone",
    via: "poll",
    occurredAt,
    actorRef: null,
    visibility: "private",
    payload: null
  }
}

const EVENTS = [removal("doc-1", 1), removal("doc-2", 2), removal("doc-3", 3)]

/** A workspace folder in the test's own temporary folder, with one stream that holds EVENTS. */
function workspace(): string {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "drive.jsonl"), EVENTS.map((event) => `${JSON.stringify(event)}\n`).join(""))
  return folder
}

/** The test platform's files, with a note of every folder they were asked to open. */
function notedFiles(): { files(root: string): Files; opened: string[] } {
  const platform = createTestPlatform()
  const opened: string[] = []
  return {
    opened,
    files(root) {
      opened.push(root)
      return platform.files(root)
    }
  }
}

async function collect(batches: AsyncIterable<Batch>): Promise<Batch[]> {
  const collected: Batch[] = []
  for await (const batch of batches) collected.push(batch)
  return collected
}

/** What the call throws, or undefined when it returns. */
function refusalOf(source: string, config: unknown, files: (root: string) => Files): unknown {
  try {
    createConnector(source, { files, config })
  } catch (err) {
    return err
  }
  return undefined
}

describe("createConnector", () => {
  test("builds the fixture connector on the folder its config names, opened through the files it was handed", async () => {
    const folder = workspace()
    const { files, opened } = notedFiles()

    const connector = createConnector("fixture", { files, config: { path: folder } })

    expect(connector.source).toBe("fixture")
    expect(opened).toEqual([folder])
    expect(await connector.streams()).toEqual(["drive"])
    expect(await collect(connector.sync("drive", null, WINDOW, NEVER))).toEqual([
      { events: EVENTS, cursor: { line: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }, failures: [] }
    ])
  })

  test("hands the fixture connector the batch size its config gives", async () => {
    const connector = createConnector("fixture", { files: notedFiles().files, config: { path: workspace(), batchSize: 2 } })

    const batches = await collect(connector.sync("drive", null, WINDOW, NEVER))

    expect(batches.map((batch) => batch.events.length)).toEqual([2, 1])
  })

  test.each(["slack", "Fixture", "fixture ", "", "constructor", "toString", "__proto__", "what a client typed"])(
    "refuses the source %j, for which no connector exists, without repeating its name",
    (source) => {
      const { files, opened } = notedFiles()

      const refusal = refusalOf(source, { path: "/made-up/workspace" }, files)

      expect(refusal).toBeInstanceOf(RpcError)
      expect(refusal).toMatchObject({ code: "not_found", message: "no connector exists for that source; the sources are: fixture" })
      expect(opened).toEqual([])
    }
  )

  test.each([
    [undefined, "(root): invalid_type"],
    [null, "(root): invalid_type"],
    ["/made-up/workspace", "(root): invalid_type"],
    [{}, "path: invalid_type"],
    [{ path: 7 }, "path: invalid_type"],
    [{ path: "relative/workspace" }, "path: custom"],
    [{ path: "" }, "path: custom"],
    [{ path: "/made-up/workspace", batchSize: 0 }, "batchSize: too_small"],
    [{ path: "/made-up/workspace", batchSize: 2.5 }, "batchSize: invalid_type"],
    [{ path: "/made-up/workspace", batchSize: "10" }, "batchSize: invalid_type"],
    [{ path: "/made-up/workspace", depth: 2 }, "(root): unrecognized_keys"]
  ])("refuses the fixture config %j, which does not match the connector's schema", (config, fault) => {
    const { files, opened } = notedFiles()

    const refusal = refusalOf("fixture", config, files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the fixture connector's config is invalid: ${fault}` })
    expect(opened).toEqual([])
  })

  test("its refusal of a config says where the config broke its schema, never what it held", () => {
    const refusal = refusalOf("fixture", { path: "what a client typed", batchSize: "what else it typed" }, notedFiles().files)

    expect(refusal).toMatchObject({ message: "the fixture connector's config is invalid: path: custom; batchSize: invalid_type" })
  })
})
