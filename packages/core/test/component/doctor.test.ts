import { describe, expect, test } from "vitest"
import { memorySecrets } from "../../src/platform/secrets"
import { MIGRATIONS } from "../../src/store/index"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const KEY = "made-up-openai-key-0123456789"

describe("doctor.run, called on a whole core over its socket", () => {
  test("checks the database, then search by meaning, which no key gives a model, then the clock, which no server has told", async () => {
    const { client } = await ownTestCore()

    const { checks } = await client.call("doctor.run", {})

    expect(checks).toEqual([
      {
        id: "store",
        status: "ok",
        code: "store_ok",
        fields: { schemaVersion: MIGRATIONS.length, databaseBytes: expect.any(Number), logBytes: expect.any(Number) }
      },
      { id: "vectors", status: "warn", code: "no_embedding_model", fields: {} },
      { id: "clock", status: "unknown", code: "no_server_time", fields: {} }
    ])
  })

  test("says search by meaning is off on a core started without the vector extension, though its key gives a model", async () => {
    const { client } = await ownTestCore({ vecExtensionPath: null, secrets: memorySecrets({ "openai.apiKey": KEY }) })

    const { checks } = await client.call("doctor.run", {})

    expect(checks[1]).toEqual({ id: "vectors", status: "warn", code: "vectors_off", fields: {} })
  })

  test("counts the vectors of the model in use as health does, while the chunks of a loaded workspace wait for theirs", async () => {
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const { client, providers } = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
    // The first embedding is held until the clock moves, which it does not here: nothing is embedded while the counts are read.
    providers.openai.embedReply([{ pauseMs: 60_000 }])
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    const { vectors } = await client.call("health", {})
    const { checks } = await client.call("doctor.run", {})

    expect(vectors.waiting).toBeGreaterThan(0)
    expect(checks[1]).toEqual({ id: "vectors", status: "ok", code: "vectors_ok", fields: { model: "text-embedding-3-small", ...vectors } })
  })
})
