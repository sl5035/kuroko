import { describe, expect, test } from "vitest"
import { createRanker } from "../../src/index/ranking"
import { derivationHandlers } from "../../src/ingest/derive"
import { embedBatch } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { devHandlers } from "../../src/server/dev"
import { readChunk } from "../../src/store/chunks"
import { writeSetting } from "../../src/store/settings"
import { createTestPlatform, MemoryLogger } from "../../src/testing/index"
import { append, at, document, issue } from "../ingest/support"
import { openVectorBench, readWith, WordModels } from "../index/support"
import { greetedPeer, serveRpc } from "./support"

const KEYS = document("doc-keys", { title: "Signing keys", text: "We rotate the signing keys every quarter." }, { occurredAt: at(0) })
const LAUNCH = document("doc-launch", { title: "Launch plan", text: "The rollout starts on Monday." }, { occurredAt: at(0) })
const TICKET = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon." })
const QUESTION = "ENG-142: who rotates the signing keys every quarter?"

/**
 * The development methods on a socket, over a store holding the chunks of these events with their vectors, the launch plan read with a
 * note and the signing keys read with none.
 */
async function ranking(events = [KEYS, LAUNCH, TICKET]) {
  const bench = openVectorBench()
  const models = new WordModels()
  append(bench, events)
  await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
  while ((await embedBatch({ ...bench, models })).more);
  const read = (title: string, sentences: string[]): void => {
    const row = bench.db.get<{ id: string }>("SELECT id FROM chunk WHERE title = ?", title)
    const chunk = row === undefined ? undefined : readChunk(bench.db, row.id)
    if (chunk === undefined) throw new Error(`no chunk is titled ${title}`)
    readWith(bench.db, undefined, chunk, sentences)
  }
  read("Launch plan", ["The rollout starts on Monday."])
  read("Signing keys", [])
  models.calls.length = 0
  const rank = createRanker({ ...bench, models, logger: new MemoryLogger() })
  const handlers = devHandlers({
    ...bench,
    models,
    rank,
    files: createTestPlatform().files,
    extractionModel: () => null,
    verdictModel: () => null,
    wake: () => {}
  })
  const { socketPath, logger } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  const titleOf = (chunkId: string): string => readChunk(bench.db, chunkId)?.title ?? "(gone)"
  return { bench, models, rpcLogger: logger, peer, titleOf }
}

/** What the core answered, as its result, or the whole answer when it is no result. */
function resultOf(answer: unknown): unknown {
  return typeof answer === "object" && answer !== null && "result" in answer ? answer.result : answer
}

describe("dev.rankEvidence", () => {
  test("answers the question's ranking, each hit with why it stands there, and the chunks the evidence was filled with", async () => {
    const { peer, titleOf } = await ranking()

    const ranked = resultOf(await peer.request(1, "dev.rankEvidence", { question: QUESTION }))

    expect(ranked).toEqual({
      hits: [
        expect.objectContaining({ rank: 1, named: true, settled: true, found: ["exact", "keyword", "chunk"], note: null, reserved: false }),
        expect.objectContaining({ rank: 2, named: false, settled: false, found: ["keyword", "chunk"], note: null, reserved: true }),
        expect.objectContaining({ rank: 3, named: false, settled: true, found: ["chunk"], note: null, reserved: true })
      ],
      legs: { exact: "ok", keyword: "ok", vector: "ok" },
      shown: expect.any(Array),
      opened: 3,
      stale: 0,
      rankMs: 0
    })
    const { hits, shown } = ranked as { hits: { chunkId: string; score: number }[]; shown: string[] }
    // Both other chunks are among the first three a hybrid search gives: the signing keys, which settle nothing, lie nearest by
    // meaning and are second by word, and the item is second by meaning and first by word.
    expect(hits.map((hit) => titleOf(hit.chunkId))).toEqual(["ENG-142 Rotate the signing keys", "Signing keys", "Launch plan"])
    expect(shown).toEqual(hits.map((hit) => hit.chunkId))
    expect(hits.map((hit) => hit.score)).toEqual([1 / 62 + 1 / 61, 1 / 61 + 1 / 62, 1 / 63])
  })

  test("ranks a chunk cut from a version that is no longer the document's latest, and shows it not, counting it as stale", async () => {
    const { bench, peer, titleOf } = await ranking()
    append(bench, [document("doc-keys", { title: "Signing keys", text: "We rotate them every month now." }, { occurredAt: at(30) })])

    const ranked = resultOf(await peer.request(1, "dev.rankEvidence", { question: QUESTION })) as {
      hits: { chunkId: string }[]
      shown: string[]
    }

    expect(ranked.hits.map((hit) => titleOf(hit.chunkId))).toContain("Signing keys")
    expect(ranked.shown.map(titleOf)).toEqual(["ENG-142 Rotate the signing keys", "Launch plan"])
    expect(ranked).toMatchObject({ opened: 3, stale: 1 })
  })

  test("shows nothing search by meaning alone found while the words found nothing, and shows it while answer.withdraw is on", async () => {
    const { bench, peer } = await ranking()
    const question = "which weekday begins shipping"

    const before = resultOf(await peer.request(1, "dev.rankEvidence", { question }))
    writeSetting(bench.db, "answer.withdraw", true)
    const withdrawing = resultOf(await peer.request(2, "dev.rankEvidence", { question }))

    expect(before).toMatchObject({ shown: [], opened: 0, legs: { keyword: "ok" } })
    expect((before as { hits: unknown[] }).hits).toHaveLength(3)
    expect(withdrawing).toMatchObject({ opened: 3 })
    expect((withdrawing as { shown: unknown[] }).shown).toHaveLength(3)
  })

  test("asks for nothing but the question's vector, once, and writes nothing of the question or its chunks to the log", async () => {
    const { models, rpcLogger, peer } = await ranking()

    await peer.request(1, "dev.rankEvidence", { question: QUESTION })

    expect(models.calls.map(({ texts, purpose, budget }) => ({ texts, purpose, budget }))).toEqual([
      { texts: [QUESTION], purpose: "query", budget: "asked" }
    ])
    rpcLogger.assertNoContent([QUESTION, "signing keys", "rollout starts"])
  })
})
