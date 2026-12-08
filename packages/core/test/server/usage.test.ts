import type { SettingChanges } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createBudget } from "../../src/models/budget"
import { CATALOG, costOf } from "../../src/models/catalog"
import { memorySecrets } from "../../src/platform/secrets"
import { usageHandlers } from "../../src/server/usage"
import {
  insertMeeting,
  insertModelCall,
  insertSttUsage,
  type ModelCall,
  readSettings,
  type SttUsage,
  writeSettings
} from "../../src/store/index"
import { FakeClock } from "../../src/testing/index"
import { openBench } from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

const MEETING_ID = "okapi-meeting-id"
// When the calls and the streams the builders below make began, unless a test says otherwise; the clock starts there.
const T = Date.parse("2026-12-04T09:00:00.000Z")
/** Where the cap stands on a core that holds a key for OpenAI and has spent nothing in the last 24 hours. */
const NOTHING_SPENT = { capUsd: 5, unpromptedUsd: 0, unpricedCalls: 0, askedUsd: 0, speechUsd: 0, paused: null }
// The embedding of chunks, the work Kuroko does by itself, on the model a key for OpenAI gives.
const EMBEDDING = { role: "embed", model: "text-embedding-3-small", outputTokens: 0, firstTokenMs: null, budget: "unprompted" } as const
// A made-up embedding model, which no catalog will ever price.
const NUMBAT = { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 } as const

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

/**
 * The usage methods on a socket, over a store whose meters hold these calls and these streams of one meeting, and the cap of
 * a core that holds a key for OpenAI; the clock stands at T until a test moves it.
 */
async function metered(calls: ModelCall[], streams: SttUsage[] = []) {
  const bench = openBench(new FakeClock(T))
  for (const kept of calls) insertModelCall(bench.db, kept)
  insertMeeting(bench.db, { id: MEETING_ID, title: null, startedAt: "2026-12-04T09:00:00.000Z", keep: true })
  for (const kept of streams) insertSttUsage(bench.db, kept)
  const secrets = memorySecrets({ "openai.apiKey": "made-up-openai-key" })
  const settings = (): ReturnType<typeof readSettings> => readSettings(bench.db, bench.logger)
  const budget = createBudget({ ...bench, secrets, settings, catalog: CATALOG, costOf })
  const { socketPath, logger } = await serveRpc(usageHandlers({ ...bench, budget }))
  const peer = await greetedPeer(socketPath)
  return {
    clock: bench.clock,
    logs: [logger, bench.logger],
    /** Stores new values for some of the settings, which the cap reads at each call as a core's does. */
    change(changes: SettingChanges): void {
      writeSettings(bench.db, changes, bench.logger)
    },
    summary: (params: object = {}) => peer.request(1, "usage.summary", params),
    standing: () => peer.request(2, "usage.budget", {})
  }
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

describe("usage.budget", () => {
  test("answers for a core that has spent nothing with a cap of five dollars, nothing counted toward it or beside it, and nothing paused", async () => {
    const { standing } = await metered([])

    expect(await standing()).toEqual(successOf(2, NOTHING_SPENT))
  })

  test("gives an unprompted call, an asked one and a stream each its own member until 24 hours after they began, and none from then on", async () => {
    const { clock, standing } = await metered(
      [call("a", { ...EMBEDDING, costUsd: 1 }), call("b", { costUsd: 2 })],
      [stream("a", { costUsd: 0.5 })]
    )

    clock.advance(86_399_999)
    const lastMillisecond = await standing()
    clock.advance(1)

    expect(lastMillisecond).toEqual(successOf(2, { ...NOTHING_SPENT, unpromptedUsd: 1, askedUsd: 2, speechUsd: 0.5 }))
    expect(await standing()).toEqual(successOf(2, NOTHING_SPENT))
  })

  test("says that the work the cap holds is paused once the unprompted calls of the last 24 hours come to the cap", async () => {
    const { standing } = await metered([call("a", { ...EMBEDDING, costUsd: 5 })])

    expect(await standing()).toEqual(successOf(2, { ...NOTHING_SPENT, unpromptedUsd: 5, paused: "over_cap" }))
  })

  test("answers with the cap the settings hold at each call: lowered below what the work cost it pauses that work, raised past it lets it go", async () => {
    const { change, standing } = await metered([call("a", { ...EMBEDDING, costUsd: 2 })])

    change({ "cost.dailyCapUsd": 1 })
    const lowered = await standing()
    change({ "cost.dailyCapUsd": 10 })

    expect(lowered).toEqual(successOf(2, { ...NOTHING_SPENT, capUsd: 1, unpromptedUsd: 2, paused: "over_cap" }))
    expect(await standing()).toEqual(successOf(2, { ...NOTHING_SPENT, capUsd: 10, unpromptedUsd: 2 }))
  })

  test("counts an unprompted call whose cost is not known apart, and leaves out one an open breaker turned away", async () => {
    const nothingKnown = { ...EMBEDDING, inputTokens: 0, costUsd: null } as const
    const cutOff = await metered([call("a", { ...nothingKnown, outcome: "timeout", errorCode: "overall" })])
    const turnedAway = await metered([call("a", { ...nothingKnown, outcome: "error", errorCode: "breaker_open" })])

    expect(await cutOff.standing()).toEqual(successOf(2, { ...NOTHING_SPENT, unpricedCalls: 1 }))
    expect(await turnedAway.standing()).toEqual(successOf(2, NOTHING_SPENT))
  })

  test("says that the work the cap holds is paused while the embedding model in use has no price", async () => {
    const { change, standing } = await metered([])

    change({ "models.embedding": NUMBAT })

    expect(await standing()).toEqual(successOf(2, { ...NOTHING_SPENT, paused: "unpriced_model" }))
  })

  test("answers with no model's name, and writes neither an amount nor a model's name to a log", async () => {
    const { change, standing, logs } = await metered(
      [call("a", { ...EMBEDDING, costUsd: 1.2345 }), call("b", { costUsd: 2.3456 })],
      [stream("quokka-stream-id", { costUsd: 0.6789 })]
    )
    change({ "models.embedding": NUMBAT })

    const answered = await standing()

    expect(answered).toEqual(
      successOf(2, { ...NOTHING_SPENT, unpromptedUsd: 1.2345, askedUsd: 2.3456, speechUsd: 0.6789, paused: "unpriced_model" })
    )
    expect(JSON.stringify(answered)).not.toMatch(/numbat|wombat|embedding|nova|quokka/)
    for (const log of logs) {
      expect(log.records.filter((record) => record.scope !== "rpc")).toEqual([])
      log.assertNoContent(["1.2345", "2.3456", "0.6789", "made-up-numbat-embedding", "text-embedding-3-small", "made-up-wombat-2"])
    }
  })
})
