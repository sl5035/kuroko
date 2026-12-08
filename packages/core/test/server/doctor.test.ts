import fs from "node:fs"
import { type DoctorCheck, JSON_RPC_SUCCESS_RESPONSE_SCHEMA, METHODS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { ProviderName } from "../../src/models/types"
import { doctorHandlers } from "../../src/server/doctor"
import { MIGRATIONS, queueUnit, truncateLog, writeChunk } from "../../src/store/index"
import { chunkOf, embedded, openVectorBench, wordIndex } from "../index/support"
import { at, openBench, type Bench } from "../ingest/support"
import { greetedPeer, modelsOver, serveRpc } from "./support"

// The embedding model the OpenAI key gives a core whose settings choose none.
const OPENAI_EMBEDDING = { model: "text-embedding-3-small", dimensions: 512 }

/**
 * The doctor's method on a socket, over a bench's store, with the models a bench builds: they hold a made-up key for each
 * provider named. Each call of what it answers with runs the checks once.
 */
async function doctorOver(bench: Bench, keys: readonly ProviderName[] = []): Promise<() => Promise<DoctorCheck[]>> {
  const { models } = modelsOver(bench, keys)
  const { socketPath } = await serveRpc(doctorHandlers({ ...bench, vectorSearch: bench.db.vectorSearch, models }))
  const peer = await greetedPeer(socketPath)
  return async () => {
    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request(1, "doctor.run", {}))
    return METHODS["doctor.run"].result.parse(result).checks
  }
}

describe("doctor.run, on the database", () => {
  test("answers ok with its schema's version, its size and a log file of nothing while SQLite keeps none beside it", async () => {
    const bench = openBench()
    // Out of the write-ahead mode, SQLite folds its log into the database file and removes it.
    bench.db.get("PRAGMA journal_mode = DELETE")
    const run = await doctorOver(bench)

    const [store] = await run()

    expect(fs.existsSync(`${bench.db.file}-wal`)).toBe(false)
    expect(store).toEqual({
      id: "store",
      status: "ok",
      code: "store_ok",
      fields: { schemaVersion: MIGRATIONS.length, databaseBytes: fs.statSync(bench.db.file).size, logBytes: 0 }
    })
  })

  test("counts the pages still in the log file as the database's, and gives the size that file has", async () => {
    const bench = openBench()
    truncateLog(bench.db)
    writeChunk(bench.db, chunkOf(`heron ${"count ".repeat(2_000)}`))
    const run = await doctorOver(bench)
    const logged = fs.statSync(`${bench.db.file}-wal`).size
    const before = fs.statSync(bench.db.file).size

    const [store] = await run()
    truncateLog(bench.db)

    // Once the log is folded in, the file holds every page the check counted, which is more than it held while some were in the log.
    const folded = fs.statSync(bench.db.file).size
    expect(store?.fields).toEqual({ schemaVersion: MIGRATIONS.length, databaseBytes: folded, logBytes: logged })
    expect(logged).toBeGreaterThan(0)
    expect(before).toBeLessThan(folded)
  })
})

describe("doctor.run, on search by meaning", () => {
  test("says it is off when the vector extension did not load, though a key gives a model that embeds", async () => {
    const run = await doctorOver(openBench(), ["openai"])

    const [, vectors] = await run()

    expect(vectors).toEqual({ id: "vectors", status: "warn", code: "vectors_off", fields: {} })
  })

  test.each<[string, ProviderName[]]>([
    ["no key at all", []],
    ["only the key of a provider that has no model that embeds", ["anthropic"]]
  ])("says that no model embeds while the core holds %s", async (_label, keys) => {
    const run = await doctorOver(openVectorBench(), keys)

    const [, vectors] = await run()

    expect(vectors).toEqual({ id: "vectors", status: "warn", code: "no_embedding_model", fields: {} })
  })

  test("names the model in use and counts its chunks that have their vector and those that wait, as health does, and no other model's", async () => {
    const bench = openVectorBench()
    const run = await doctorOver(bench, ["openai"])
    const [, noIndexYet] = await run()
    const index = wordIndex(bench.db, OPENAI_EMBEDDING)
    for (const name of ["heron", "egret"]) embedded(bench.db, index, chunkOf(`${name} count`))
    const waiting = chunkOf("bittern count")
    writeChunk(bench.db, waiting)
    queueUnit(bench.db, index, waiting, at(0))
    embedded(bench.db, wordIndex(bench.db), chunkOf("grebe count"))

    const [, counted] = await run()

    expect(noIndexYet).toEqual({
      id: "vectors",
      status: "ok",
      code: "vectors_ok",
      fields: { model: "text-embedding-3-small", embedded: 0, waiting: 0 }
    })
    expect(counted).toEqual({
      id: "vectors",
      status: "ok",
      code: "vectors_ok",
      fields: { model: "text-embedding-3-small", embedded: 2, waiting: 1 }
    })
  })
})

describe("doctor.run, in the log", () => {
  test("logs each check once as it ends, by its id, status and code and how long it took, and nothing it found", async () => {
    const bench = openVectorBench()
    const run = await doctorOver(bench, ["openai"])
    embedded(bench.db, wordIndex(bench.db, OPENAI_EMBEDDING), chunkOf("heron count"))
    bench.clock.advance(250)

    await run()

    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([
      { level: "info", scope: "doctor", event: "checked", fields: { id: "store", status: "ok", code: "store_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "vectors", status: "ok", code: "vectors_ok", ms: 0 } }
    ])
    bench.logger.assertNoContent(["heron count", "text-embedding-3-small", "A made-up workspace"])
  })
})
