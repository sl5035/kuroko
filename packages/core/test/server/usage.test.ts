import { describe, expect, test } from "vitest"
import { usageHandlers } from "../../src/server/usage"
import { insertModelCall, type ModelCall } from "../../src/store/index"
import { openBench } from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

/** A call as the meter keeps one, made up but for what a test says of it. */
function call(id: string, change: Partial<ModelCall>): ModelCall {
  return {
    id,
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    inputTokens: 1_000,
    cachedTokens: 0,
    outputTokens: 50,
    costUsd: 0.0025,
    firstTokenMs: 400,
    totalMs: 900,
    outcome: "ok",
    errorCode: null,
    at: "2026-12-04T09:00:00.000Z",
    purposeRef: null,
    ...change
  }
}

/** The usage method on a socket, over a store whose meter holds these calls. */
async function metered(calls: ModelCall[]) {
  const bench = openBench()
  for (const kept of calls) insertModelCall(bench.db, kept)
  const { socketPath, logger } = await serveRpc(usageHandlers(bench))
  const peer = await greetedPeer(socketPath)
  return { logs: [logger, bench.logger], summary: (params: object = {}) => peer.request(1, "usage.summary", params) }
}

describe("usage.summary", () => {
  test("answers with no row for a core that has called no model", async () => {
    const { summary } = await metered([])

    expect(await summary()).toEqual(successOf(1, { usage: [] }))
  })

  test("totals the calls by day and by role, the earliest day first: their number, their tokens and what they cost", async () => {
    const { summary } = await metered([
      call("a", { at: "2026-12-05T08:00:00.000Z" }),
      call("b", { at: "2026-12-04T23:59:59.999Z", cachedTokens: 600, costUsd: 0.001 }),
      call("c", {
        at: "2026-12-04T09:00:00.000Z",
        outcome: "error",
        errorCode: "rate_limited",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0
      }),
      call("d", {
        at: "2026-12-04T10:00:00.000Z",
        role: "embed",
        model: "made-up-numbat-embedding",
        inputTokens: 5_000,
        outputTokens: 0,
        costUsd: 0.0001
      })
    ])

    expect(await summary()).toEqual(
      successOf(1, {
        usage: [
          { day: "2026-12-04", role: "answer.fast", calls: 2, inputTokens: 1_000, cachedTokens: 600, outputTokens: 50, costUsd: 0.001 },
          { day: "2026-12-04", role: "embed", calls: 1, inputTokens: 5_000, cachedTokens: 0, outputTokens: 0, costUsd: 0.0001 },
          { day: "2026-12-05", role: "answer.fast", calls: 1, inputTokens: 1_000, cachedTokens: 0, outputTokens: 50, costUsd: 0.0025 }
        ]
      })
    )
  })

  test("leaves out the calls made before the time it is given, and takes the one made at that very time", async () => {
    const { summary } = await metered([
      call("a", { at: "2026-12-04T08:59:59.999Z" }),
      call("b", { at: "2026-12-04T09:00:00.000Z" }),
      call("c", { at: "2026-12-06T09:00:00.000Z" })
    ])

    expect(await summary({ since: "2026-12-04T09:00:00.000Z" })).toMatchObject({
      result: {
        usage: [
          { day: "2026-12-04", calls: 1 },
          { day: "2026-12-06", calls: 1 }
        ]
      }
    })
    expect(await summary({ since: "2026-12-07T00:00:00.000Z" })).toEqual(successOf(1, { usage: [] }))
  })

  test("says that the cost is not known where no call of a day and role has a price, and counts only those that have one", async () => {
    const { summary } = await metered([
      call("a", { role: "classify", model: "made-up-unlisted", costUsd: null }),
      call("b", { costUsd: null }),
      call("c", { costUsd: 0.004 })
    ])

    expect(await summary()).toMatchObject({
      result: {
        usage: [
          { role: "answer.fast", calls: 2, costUsd: 0.004 },
          { role: "classify", calls: 1, costUsd: null }
        ]
      }
    })
  })

  test("answers with nothing of what a call was made for, and writes nothing to a log", async () => {
    const { summary, logs } = await metered([call("a", { purposeRef: "okapi-answer-id" })])

    expect(JSON.stringify(await summary())).not.toMatch(/okapi|wombat/)
    for (const log of logs) expect(log.records.filter((record) => record.scope !== "rpc")).toEqual([])
  })
})
