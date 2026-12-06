import fs from "node:fs"
import path from "node:path"
import { RpcError, SOURCE_NAMES, type SourceName } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { Batch, SourceEvent } from "../../src/connectors/contract"
import { SecretNotHeldError } from "../../src/connectors/errors"
import {
  CONNECTORS,
  createConnector,
  type BuildOptions,
  type ConnectorOptions,
  type ConnectorRegistry
} from "../../src/connectors/registry"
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

/** A workspace folder in the test's own temporary folder: its stream `drive` holds EVENTS, and its stream `chat` nothing. */
function workspace(): string {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "drive.jsonl"), EVENTS.map((event) => `${JSON.stringify(event)}\n`).join(""))
  fs.writeFileSync(path.join(folder, "chat.jsonl"), "")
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

/** An account's configuration around its source's own options: it reads all of the stream `drive`, unless told which streams. */
function configOf(options: unknown, containers: string[] = ["drive"]): unknown {
  return { containers, since: null, options }
}

/** What a connector is built from: the seams of a test platform, and the secrets of a core that holds none. */
function optionsWith(files: (root: string) => Files, config: unknown): ConnectorOptions {
  const { http, sockets, clock, logger } = createTestPlatform()
  return { config, files, http, sockets, clock, logger, secret: (slot) => Promise.reject(new SecretNotHeldError(slot)) }
}

/** A configuration each source's connector can be built from. The compiler asks for one with every new source. */
const BUILDABLE: Record<SourceName, () => unknown> = {
  fixture: () => configOf({ path: workspace() })
}

async function collect(batches: AsyncIterable<Batch>): Promise<Batch[]> {
  const collected: Batch[] = []
  for await (const batch of batches) collected.push(batch)
  return collected
}

/** What the call throws, or undefined when it returns. */
function refusalOf(source: string, config: unknown, files: (root: string) => Files): unknown {
  try {
    createConnector(CONNECTORS, source, optionsWith(files, config))
  } catch (err) {
    return err
  }
  return undefined
}

describe("CONNECTORS", () => {
  test("holds an entry for every source the protocol names, and for no other", () => {
    expect(Object.keys(CONNECTORS)).toEqual(SOURCE_NAMES)
  })

  // A source has one name: its accounts are stored under the entry's, and what is read by id under the connector's.
  test.each(SOURCE_NAMES)("the entry of %s builds a connector that carries the entry's name", (source) => {
    const connector = createConnector(CONNECTORS, source, optionsWith(notedFiles().files, BUILDABLE[source]()))

    expect(connector.source).toBe(source)
  })

  // A slot is typed by its source, so the compiler refuses a connector that asks for a secret its source does not have.
  test("lets a connector ask only for a slot of its own source's secrets", () => {
    expectTypeOf<Parameters<BuildOptions<"fixture">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<ConnectorOptions<"fixture">["secret"]>[0]>().toEqualTypeOf<"token">()
  })

  // The fixture reads a folder: it makes no request, so no response of its source tells of a rate limit.
  test("declares no rate profile for the fixture", () => {
    expect(CONNECTORS.fixture.rateProfile).toBeNull()
  })
})

describe("createConnector", () => {
  test("builds the fixture connector on the folder its options name, opened through the files it was handed, to read the containers chosen", async () => {
    const folder = workspace()
    const { files, opened } = notedFiles()

    const connector = createConnector(CONNECTORS, "fixture", optionsWith(files, configOf({ path: folder }, ["drive"])))

    expect(opened).toEqual([folder])
    expect(await connector.streams()).toEqual(["drive"])
    expect(await collect(connector.sync("drive", null, WINDOW, NEVER))).toEqual([
      { events: EVENTS, cursor: { line: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }, failures: [] }
    ])
  })

  test("builds from a configuration with nothing chosen yet: the connector has no stream, and its check still offers every stream of the folder", async () => {
    const config = { containers: [], since: null, options: { path: workspace() } }

    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    expect(await connector.streams()).toEqual([])
    expect((await connector.check(NEVER)).containers).toEqual([
      { id: "chat", name: "chat", visibility: "public" },
      { id: "drive", name: "drive", visibility: "public" }
    ])
  })

  test("hands the fixture connector the batch size its options give", async () => {
    const config = configOf({ path: workspace(), batchSize: 2 })
    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    const batches = await collect(connector.sync("drive", null, WINDOW, NEVER))

    expect(batches.map((batch) => batch.events.length)).toEqual([2, 1])
  })

  test("has the fixture connector read its folder whole, whatever the configuration's since says", async () => {
    const config = { containers: ["drive"], since: "2030-01-01T00:00:00.000Z", options: { path: workspace() } }
    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    const batches = await collect(connector.sync("drive", null, WINDOW, NEVER))

    expect(batches.flatMap((batch) => batch.events)).toEqual(EVENTS)
  })

  test("hands a source's builder every seam it was handed, the checked configuration, and the address that replaces the source's own", () => {
    const folder = workspace()
    const handed: BuildOptions[] = []
    // A registry of a test's own is the real one with an entry replaced, so it still compiles when a source is added.
    const registry: ConnectorRegistry = {
      ...CONNECTORS,
      fixture: {
        ...CONNECTORS.fixture,
        build(options) {
          handed.push(options)
          return CONNECTORS.fixture.build(options)
        }
      }
    }
    const options = optionsWith(notedFiles().files, configOf({ path: folder }))

    createConnector(registry, "fixture", { ...options, baseUrl: "http://localhost:4010" })
    createConnector(registry, "fixture", options)

    const [replaced, atItsOwn] = handed
    expect(handed).toHaveLength(2)
    expect(replaced?.files).toBe(options.files)
    expect(replaced?.http).toBe(options.http)
    expect(replaced?.sockets).toBe(options.sockets)
    expect(replaced?.clock).toBe(options.clock)
    expect(replaced?.logger).toBe(options.logger)
    expect(replaced?.secret).toBe(options.secret)
    expect(replaced?.config).toEqual({ containers: ["drive"], since: null, options: { path: folder } })
    expect(replaced?.baseUrl).toBe("http://localhost:4010")
    expect(atItsOwn?.baseUrl).toBeUndefined()
  })

  test.each(["slack", "Fixture", "fixture ", "", "constructor", "toString", "__proto__", "what a client typed"])(
    "refuses the source %j, for which no connector exists, without repeating its name",
    (source) => {
      const { files, opened } = notedFiles()

      const refusal = refusalOf(source, configOf({ path: "/made-up/workspace" }), files)

      expect(refusal).toBeInstanceOf(RpcError)
      expect(refusal).toMatchObject({ code: "not_found", message: "no connector exists for that source; the sources are: fixture" })
      expect(opened).toEqual([])
    }
  )

  test.each([
    [undefined, "(root): invalid_type"],
    [null, "(root): invalid_type"],
    ["/made-up/workspace", "(root): invalid_type"],
    // The shape a configuration had before it named containers.
    [{ path: "/made-up/workspace" }, "containers: invalid_type; since: invalid_type; options: invalid_type; (root): unrecognized_keys"],
    [configOf({}), "options.path: invalid_type"],
    [configOf({ path: 7 }), "options.path: invalid_type"],
    [configOf({ path: "relative/workspace" }), "options.path: custom"],
    [configOf({ path: "" }), "options.path: custom"],
    [configOf({ path: "/made-up/workspace", batchSize: 0 }), "options.batchSize: too_small"],
    [configOf({ path: "/made-up/workspace", batchSize: 2.5 }), "options.batchSize: invalid_type"],
    [configOf({ path: "/made-up/workspace", batchSize: "10" }), "options.batchSize: invalid_type"],
    [configOf({ path: "/made-up/workspace", depth: 2 }), "options: unrecognized_keys"],
    [{ containers: [], since: null }, "options: invalid_type"],
    [{ containers: "drive", since: null, options: { path: "/made-up/workspace" } }, "containers: invalid_type"],
    [{ containers: [""], since: null, options: { path: "/made-up/workspace" } }, "containers.0: too_small"],
    [{ since: null, options: { path: "/made-up/workspace" } }, "containers: invalid_type"],
    [{ containers: [], since: "yesterday", options: { path: "/made-up/workspace" } }, "since: invalid_format"],
    [{ containers: [], since: "2026-03-02T09:00:00Z", options: { path: "/made-up/workspace" } }, "since: invalid_format"],
    [{ containers: [], options: { path: "/made-up/workspace" } }, "since: invalid_type"],
    [{ containers: [], since: null, options: { path: "/made-up/workspace" }, depth: 2 }, "(root): unrecognized_keys"]
  ])("refuses the fixture config %j, which does not match the schema of a configuration or of the fixture's options", (config, fault) => {
    const { files, opened } = notedFiles()

    const refusal = refusalOf("fixture", config, files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the fixture connector's config is invalid: ${fault}` })
    expect(opened).toEqual([])
  })

  test("its refusal of a config says where the config broke its schema, never what it held", () => {
    const refusal = refusalOf("fixture", configOf({ path: "what a client typed", batchSize: "what else it typed" }), notedFiles().files)

    expect(refusal).toMatchObject({
      message: "the fixture connector's config is invalid: options.path: custom; options.batchSize: invalid_type"
    })
  })
})
