import { describe, expect, test } from "vitest"
import { usageHandlers } from "../../src/server/usage"
import { insertMeeting, insertModelCall, insertSttUsage, type ModelCall, type SttUsage } from "../../src/store/index"
import { openBench } from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

const MEETING_ID = "okapi-meeting-id"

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
    budget: "asked",
    ...change
  }
}

/** A stream as the session's meter keeps one, made up but for what a test says of it. */
function stream(id: string, change: Partial<SttUsage>): SttUsage {
  return {
    id,
    meetingId: MEETING_ID,
    channel: "system",
    provider: "deepgram",
    model: "nova-3",
    openedAt: "2026-12-04T09:00:00.000Z",
    openMs: 60_000,
    audioMs: 45_000,
    keyterms: false,
    costUsd: 0.0036,
    closed: true,
    ...change
  }
}

/** The usage method on a socket, over a store whose meters hold these calls and these streams of one meeting. */
async function metered(calls: ModelCall[], streams: SttUsage[] = []) {
  const bench = openBench()
  for (const kept of calls) insertModelCall(bench.db, kept)
  insertMeeting(bench.db, { id: MEETING_ID, title: null, startedAt: "2026-12-04T09:00:00.000Z", keep: true })
  for (const kept of streams) insertSttUsage(bench.db, kept)
  const { socketPath, logger } = await serveRpc(usageHandlers(bench))
  const peer = await greetedPeer(socketPath)
  return { logs: [logger, bench.logger], summary: (params: object = {}) => peer.request(1, "usage.summary", params) }
}

describe("usage.summary", () => {
  test("answers with no row for a core that has called no model and opened no stream", async () => {
    const { summary } = await metered([])

    expect(await summary()).toEqual(successOf(1, { usage: [], speech: [] }))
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
        ],
        speech: []
      })
    )
  })

  test("totals the streams by day and by provider beside the calls, the earliest day first: their number, their time open, their audio and what they cost", async () => {
    const { summary } = await metered(
      [call("a", {})],
      [
        stream("a", { openedAt: "2026-12-05T08:00:00.000Z" }),
        stream("b", {
          openedAt: "2026-12-04T23:59:59.999Z",
          channel: "microphone",
          openMs: 3_600_000,
          audioMs: 3_540_000,
          costUsd: 0.2832
        }),
        // A stream that was just opened: its row says nothing yet, and counts as a stream all the same.
        stream("c", { openedAt: "2026-12-04T09:00:00.000Z", openMs: 0, audioMs: 0, costUsd: 0, closed: false }),
        stream("d", { openedAt: "2026-12-04T10:00:00.000Z", provider: "assemblyai", model: "assemblyai-stt-3-7-realtime", costUsd: 0.005 })
      ]
    )

    expect(await summary()).toEqual(
      successOf(1, {
        usage: [
          { day: "2026-12-04", role: "answer.fast", calls: 1, inputTokens: 1_000, cachedTokens: 0, outputTokens: 50, costUsd: 0.0025 }
        ],
        speech: [
          { day: "2026-12-04", provider: "assemblyai", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.005 },
          { day: "2026-12-04", provider: "deepgram", streams: 2, openMs: 3_600_000, audioMs: 3_540_000, costUsd: 0.2832 },
          { day: "2026-12-05", provider: "deepgram", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.0036 }
        ]
      })
    )
  })

  test("leaves out the calls made and the streams opened before the time it is given, and takes those of that very time", async () => {
    const { summary } = await metered(
      [
        call("a", { at: "2026-12-04T08:59:59.999Z" }),
        call("b", { at: "2026-12-04T09:00:00.000Z" }),
        call("c", { at: "2026-12-06T09:00:00.000Z" })
      ],
      [
        stream("a", { openedAt: "2026-12-04T08:59:59.999Z" }),
        stream("b", { openedAt: "2026-12-04T09:00:00.000Z" }),
        stream("c", { openedAt: "2026-12-06T09:00:00.000Z" })
      ]
    )

    expect(await summary({ since: "2026-12-04T09:00:00.000Z" })).toMatchObject({
      result: {
        usage: [
          { day: "2026-12-04", calls: 1 },
          { day: "2026-12-06", calls: 1 }
        ],
        speech: [
          { day: "2026-12-04", streams: 1 },
          { day: "2026-12-06", streams: 1 }
        ]
      }
    })
    expect(await summary({ since: "2026-12-07T00:00:00.000Z" })).toEqual(successOf(1, { usage: [], speech: [] }))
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

  test("says that the cost is not known where no stream of a day and provider has a price, and counts only those that have one", async () => {
    const { summary } = await metered(
      [],
      [stream("a", { provider: "assemblyai", costUsd: null }), stream("b", { costUsd: null }), stream("c", { costUsd: 0.004 })]
    )

    expect(await summary()).toMatchObject({
      result: {
        speech: [
          { provider: "assemblyai", streams: 1, costUsd: null },
          { provider: "deepgram", streams: 2, costUsd: 0.004 }
        ]
      }
    })
  })

  test("answers with nothing of what a call was made for, nor of the meeting a stream was opened for, and writes nothing to a log", async () => {
    const { summary, logs } = await metered([call("a", { purposeRef: "okapi-answer-id" })], [stream("quokka-stream-id", {})])

    const answered = await summary()

    expect(answered).toMatchObject({ result: { usage: [{ calls: 1 }], speech: [{ streams: 1 }] } })
    expect(JSON.stringify(answered)).not.toMatch(/okapi|wombat|quokka|nova/)
    for (const log of logs) expect(log.records.filter((record) => record.scope !== "rpc")).toEqual([])
  })
})
