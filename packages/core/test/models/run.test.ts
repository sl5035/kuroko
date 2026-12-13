import { RpcError } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { ModelCatalog, TextRole } from "../../src/models/config"
import type { ProviderClient } from "../../src/models/registry"
import { EMBED_BATCH, EMBED_LIMIT_MS, FIRST_RETRY_MS, LONG_REPLY_MS, LONGEST_RETRY_MS, ROLE_LIMITS, STALL_MS } from "../../src/models/run"
import {
  ProviderError,
  TurnedAwayError,
  type LlmEvent,
  type LlmReplay,
  type LlmToolCall,
  type LlmToolRound,
  type ProviderFailure,
  type RoleRequest
} from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { BUDGET_CLASSES } from "../../src/store/modelCalls"
import { hashEmbedding, type ReplyStep, type ScriptedLlm } from "../../src/testing/index"
import {
  ASK,
  calls,
  CATALOG,
  elapse,
  eventsOf,
  failureOf,
  openModelBench,
  outcomes,
  reading,
  SECOND,
  textOf,
  TimerCountingClock,
  type ModelBench
} from "./support"

const ROLES = Object.keys(ROLE_LIMITS) as TextRole[]
const HOUR = 3_600 * SECOND
const PLAIN_END: LlmEvent = {
  type: "end",
  usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  stop: "complete"
}
/** The question as a caller sends it that wants its call sent once. */
const ONCE: RoleRequest = { ...ASK, once: true }
/** The question with the tools a deep answer may call; every word of them is made up. */
const WITH_TOOLS: RoleRequest = {
  ...ASK,
  tools: [
    {
      name: "search",
      description: "Searches what the sources hold.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }
    },
    {
      name: "read",
      description: "Reads an excerpt whole.",
      inputSchema: { type: "object", properties: { excerpt: { type: "string" } }, required: ["excerpt"], additionalProperties: false }
    }
  ]
}
/** Two calls a turn may ask for side by side. */
const SEARCH: LlmToolCall = { id: "call_1", name: "search", input: { query: "rollout start" } }
const READ: LlmToolCall = { id: "call_2", name: "read", input: { excerpt: "E2" } }

function down(): ProviderError {
  return new ProviderError("openai", "unavailable", 503)
}

/** Makes three calls for a role whose replies each break off after their first piece: what opens the role's breaker, at once. */
async function breakThrice(bench: ModelBench, role: TextRole): Promise<void> {
  for (let n = 0; n < 3; n++) {
    bench.openai.reply(["It ", { fail: down() }])
    await reading(bench.runner.stream(role, ASK)).ended
  }
}

/** A client that hands its double every request without the signal, as a provider that takes no notice of being cancelled. */
function deafToCancelling(double: ScriptedLlm): ProviderClient {
  return {
    name: double.name,
    stream: ({ signal: _signal, ...request }) => double.stream(request),
    embed: ({ signal: _signal, ...request }) => double.embed(request),
    listModels: (signal) => double.listModels(signal)
  }
}

/** The models the provider was asked for, call by call. */
function modelsAsked(bench: ModelBench): string[] {
  return bench.openai.requests.map((request) => request.model)
}

/** A bench whose clients note, for every request they are sent, the key and the address they were built with. */
function benchThatNotesItsClients(): { bench: ModelBench; sentWith: { apiKey: string; baseUrl: string | undefined }[] } {
  const sentWith: { apiKey: string; baseUrl: string | undefined }[] = []
  const bench = openModelBench({
    client: (double, { apiKey, baseUrl }) => ({
      name: double.name,
      stream(request) {
        sentWith.push({ apiKey, baseUrl })
        return double.stream(request)
      },
      embed(request) {
        sentWith.push({ apiKey, baseUrl })
        return double.embed(request)
      },
      listModels: (signal) => double.listModels(signal)
    })
  })
  return { bench, sentWith }
}

/** Makes two calls for a role whose replies each break off after their first piece: one failed try more opens the role's breaker. */
async function breakTwice(bench: ModelBench, role: TextRole): Promise<void> {
  for (let n = 0; n < 2; n++) {
    bench.openai.reply(["It ", { fail: down() }])
    await reading(bench.runner.stream(role, ASK)).ended
  }
}

/** What goes back from a turn that asked for calls, as its end carried it. */
function replayOf(events: LlmEvent[]): LlmReplay {
  const end = events.at(-1)
  if (end?.type !== "end" || end.replay === undefined) throw new Error("the turn did not end asking for calls")
  return end.replay
}

/** A turn's round as the next turn sends it: the turn as it came back, a result for each of its calls in their order, and a note. */
function roundAfter(events: LlmEvent[], note: string): LlmToolRound {
  const results = events.flatMap((event) => (event.type === "tool_call" ? [{ callId: event.call.id, text: "<excerpts></excerpts>" }] : []))
  return { replay: replayOf(events), results, note }
}

describe("a reply", () => {
  test("is the provider's own, piece by piece, to its end event", async () => {
    const { runner, openai } = openModelBench()
    openai.reply(["On ", "Monday.", { end: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 } }])

    expect(await eventsOf(runner.stream("answer.fast", ASK))).toEqual([
      { type: "text", text: "On " },
      { type: "text", text: "Monday." },
      { type: "end", usage: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 }, stop: "complete" }
    ])
  })

  test.each(ROLES)(
    "for %s is asked of the model that serves the role, at the role's effort, with the request as it came less who it is for",
    async (role) => {
      const { runner, openai } = openModelBench()
      openai.reply(["On Monday."])

      await eventsOf(runner.stream(role, ASK))

      // Who a call is for is the meter's to keep: no provider is sent it.
      const { budget: _budget, ...sent } = ASK
      expect(openai.requests).toEqual([{ ...sent, ...CATALOG.openai.roles[role], signal: expect.any(AbortSignal) }])
    }
  )

  test("carries everything the caller sent but who the call is for, and the caller's effort in place of the role's when it names one", async () => {
    const { runner, openai } = openModelBench()
    openai.replyAlways(["{}"])
    const request = {
      ...ASK,
      cachedContext: "The quokka project ships in spring.",
      messages: [
        { role: "user" as const, text: "What is on screen?", images: [{ mediaType: "image/png" as const, base64: "bWFkZS11cA==" }] }
      ],
      jsonSchema: { name: "answer", schema: { type: "object" } },
      effort: "high" as const
    }

    await eventsOf(runner.stream("answer.fast", request))
    await eventsOf(runner.stream("answer.fast", { ...request, effort: undefined }))

    const { budget: _budget, ...sent } = request
    expect(openai.requests).toEqual([
      { ...sent, model: "made-up-wombat-2", effort: "high", signal: expect.any(AbortSignal) },
      { ...sent, model: "made-up-wombat-2", effort: "low", signal: expect.any(AbortSignal) }
    ])
  })

  test("comes from the provider and model the settings give the role, as soon as they do", async () => {
    const { runner, openai, anthropic, settings } = openModelBench({ keys: ["openai", "anthropic"] })
    openai.replyAlways(["From the wombat."])
    anthropic.replyAlways(["From the bilby."])

    const before = textOf(await eventsOf(runner.stream("classify", ASK)))
    settings["models.roles"].classify = { provider: "anthropic", model: "made-up-bilby-custom", effort: "medium" }
    const after = textOf(await eventsOf(runner.stream("classify", ASK)))
    const otherRole = textOf(await eventsOf(runner.stream("extract", ASK)))

    expect([before, after, otherRole]).toEqual(["From the wombat.", "From the bilby.", "From the wombat."])
    expect(anthropic.requests).toMatchObject([{ model: "made-up-bilby-custom", effort: "medium" }])
  })

  test("is not to be had without a key: the call fails as not configured, reaches no provider and is no call to meter", async () => {
    const { runner, openai, anthropic, db } = openModelBench({ keys: [] })

    const failure = await failureOf(eventsOf(runner.stream("answer.fast", ASK)))

    expect(failure).toBeInstanceOf(RpcError)
    expect(failure).toMatchObject({ code: "not_configured", details: { missing: ["openai.apiKey", "anthropic.apiKey"] } })
    expect([openai.requests, anthropic.requests, calls(db)]).toEqual([[], [], []])
  })

  test("is not to be had over an endpoint that may not be used, and the provider's hosts are allowed only once it is built", async () => {
    const { runner, openai, settings, allowList, db } = openModelBench()
    openai.replyAlways(["On Monday."])
    settings["models.endpoints"].openai = "http://proxy.example.test/v1"

    const refused = await failureOf(eventsOf(runner.stream("answer.fast", ASK)))
    const allowedThen = allowList.hosts()
    delete settings["models.endpoints"].openai
    await eventsOf(runner.stream("answer.fast", ASK))

    expect(refused).toMatchObject({ code: "not_configured", details: { setting: "models.endpoints" } })
    expect(allowedThen).toEqual([])
    expect(allowList.hosts()).toEqual(["wombat.example.test"])
    expect(outcomes(db)).toEqual([["ok", null]])
  })

  test("is handed on without the pieces that hold nothing", async () => {
    const { runner, openai } = openModelBench()
    openai.reply(["", "On ", "", "Monday.", ""])

    expect(await eventsOf(runner.stream("answer.fast", ASK))).toEqual([
      { type: "text", text: "On " },
      { type: "text", text: "Monday." },
      PLAIN_END
    ])
  })

  test("that was cut at its length is handed on as it ended, and metered as a call that went through", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On Mon", { end: { outputTokens: 3, stop: "length" } }])

    const events = await eventsOf(runner.stream("answer.fast", ASK))

    expect(events.at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 3 },
      stop: "length"
    })
    expect(outcomes(db)).toEqual([["ok", null]])
  })

  // A provider tells a refusal as a failure it throws: an end event that could say so too would be a second way, which no adapter takes.
  test("ends as whole, as cut at its length, or as asking for calls, and in no other way", () => {
    expectTypeOf<Extract<LlmEvent, { type: "end" }>["stop"]>().toEqualTypeOf<"complete" | "length" | "tool_calls">()
  })

  test("that the provider refuses after a piece of it came fails as refused, and is metered as a call that failed", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const refusal = new ProviderError("openai", "refused")
    openai.reply(["On Mon", { fail: refusal }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await reply.ended).toBe(refusal)
    expect(reply.events).toEqual([{ type: "text", text: "On Mon" }])
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "refused"]])
  })
})

describe("the limits on a reply", () => {
  test("are 8 and 30 seconds for a fast answer, 20 and 120 for a deep one, 2.5 and 2.5 to classify, 5 and 20 to extract, and 10 seconds of silence", () => {
    expect(ROLE_LIMITS).toEqual({
      "answer.fast": { firstTokenMs: 8_000, totalMs: 30_000 },
      "answer.deep": { firstTokenMs: 20_000, totalMs: 120_000 },
      classify: { firstTokenMs: 2_500, totalMs: 2_500 },
      extract: { firstTokenMs: 5_000, totalMs: 20_000 }
    })
    expect(STALL_MS).toBe(10_000)
  })

  describe.each(ROLES)("for %s", (role) => {
    const { firstTokenMs, totalMs } = ROLE_LIMITS[role]
    // Where both limits fall on one millisecond, the cut is named for the overall one.
    const noFirstToken = firstTokenMs === totalMs ? "overall" : "first_token"

    test("end a call that has brought no text by the first-token deadline, to the millisecond, as timed out", async () => {
      const { runner, openai, clock, db } = openModelBench()
      openai.replyAlways([{ pauseMs: HOUR }, "too late"])

      const reply = reading(runner.stream(role, ASK))
      await clock.turn()
      clock.advance(firstTokenMs - 1)
      await clock.turn()
      const justBefore = calls(db)
      clock.advance(1)
      await clock.turn()

      expect(justBefore).toEqual([])
      expect(calls(db)).toMatchObject([{ role, outcome: "timeout", errorCode: noFirstToken, firstTokenMs: null, totalMs: firstTokenMs }])
      expect(openai.requests[0]?.signal?.aborted).toBe(true)
      // Nothing had been handed on, so the call is tried once more, and ends the same way.
      await elapse(clock, FIRST_RETRY_MS + firstTokenMs)
      const failure = await reply.ended
      expect(failure).toBeInstanceOf(ProviderError)
      expect(failure).toMatchObject({ provider: "openai", failure: "timeout" })
      expect(reply.events).toEqual([])
      expect(outcomes(db)).toEqual([
        ["timeout", noFirstToken],
        ["timeout", noFirstToken]
      ])
    })

    test("take a first piece that comes a millisecond before the deadline", async () => {
      const { runner, openai, clock, db } = openModelBench()
      openai.reply([{ pauseMs: firstTokenMs - 1 }, "just in time"])

      const reply = reading(runner.stream(role, ASK))
      await clock.turn()
      clock.advance(firstTokenMs - 1)

      expect(await reply.ended).toBeUndefined()
      expect(textOf(reply.events)).toBe("just in time")
      expect(calls(db)).toMatchObject([{ outcome: "ok", firstTokenMs: firstTokenMs - 1, totalMs: firstTokenMs - 1 }])
    })

    test("end a call that is still going at the overall limit, to the millisecond, however steadily its text comes", async () => {
      const { runner, openai, clock, db } = openModelBench()
      // A piece every nine seconds: never silent for ten, and never done.
      openai.reply(Array.from({ length: 20 }, (_, n) => [`piece ${n} `, { pauseMs: 9_000 }]).flat())

      const reply = reading(runner.stream(role, ASK))
      await clock.turn()
      await elapse(clock, totalMs - 250)
      clock.advance(249)
      await clock.turn()
      const justBefore = calls(db)
      clock.advance(1)
      await clock.turn()

      expect(justBefore).toEqual([])
      expect(await reply.ended).toMatchObject({ provider: "openai", failure: "timeout" })
      expect(calls(db)).toMatchObject([{ role, outcome: "timeout", errorCode: "overall", firstTokenMs: 0, totalMs }])
      expect(reply.events).toHaveLength(Math.floor(totalMs / 9_000) + 1)
      // Text had been handed on, so the call is not tried again.
      expect(openai.requests).toHaveLength(1)
      expect(openai.requests[0]?.signal?.aborted).toBe(true)
    })
  })

  test("give a reply with room to be long 40 seconds in all where its role's own limit is shorter, to the millisecond", async () => {
    const { runner, openai, clock, db } = openModelBench()
    // A piece every nine seconds: never silent for ten, and never done.
    openai.reply(Array.from({ length: 20 }, (_, n) => [`piece ${n} `, { pauseMs: 9_000 }]).flat())

    const reply = reading(runner.stream("extract", { ...ASK, longReply: true, budget: "unprompted" }))
    await clock.turn()
    await elapse(clock, LONG_REPLY_MS - 250)
    clock.advance(249)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)
    await clock.turn()

    expect(LONG_REPLY_MS).toBe(40_000)
    expect(justBefore).toEqual([])
    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "timeout" })
    expect(calls(db)).toMatchObject([{ role: "extract", outcome: "timeout", errorCode: "overall", totalMs: LONG_REPLY_MS }])
    // What the reply was given room for is the runner's own: the provider is never told.
    expect(openai.requests[0]).not.toHaveProperty("longReply")
  })

  test("give a reply with room to be long no less than its role's own limit where that is longer", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(Array.from({ length: 20 }, (_, n) => [`piece ${n} `, { pauseMs: 9_000 }]).flat())

    const reply = reading(runner.stream("answer.deep", { ...ASK, longReply: true }))
    await clock.turn()
    await elapse(clock, ROLE_LIMITS["answer.deep"].totalMs)

    expect(await reply.ended).toMatchObject({ failure: "timeout" })
    expect(calls(db)).toMatchObject([{ outcome: "timeout", errorCode: "overall", totalMs: ROLE_LIMITS["answer.deep"].totalMs }])
  })

  test("end a reply that has begun and then brings nothing for 10 seconds as stalled, to the millisecond", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ pauseMs: 2_000 }, "On ", { pauseMs: HOUR }, "Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, 2_000)
    clock.advance(9_999)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)

    const failure = await reply.ended
    expect(justBefore).toEqual([])
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "stalled" })
    expect(reply.events).toEqual([{ type: "text", text: "On " }])
    expect(calls(db)).toMatchObject([{ outcome: "stalled", errorCode: null, firstTokenMs: 2_000, totalMs: 12_000 }])
    expect(openai.requests).toHaveLength(1)
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
  })

  test("end the provider's request with the call they end, and leave alone the signal its caller brought", async () => {
    const { runner, openai, clock } = openModelBench()
    const caller = new AbortController()
    openai.reply(["On ", { pauseMs: HOUR }, "Monday."])

    const reply = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }))
    await clock.turn()
    await elapse(clock, STALL_MS)

    expect(await reply.ended).toMatchObject({ failure: "stalled" })
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
    expect(caller.signal.aborted).toBe(false)
  })

  test("count the silence from the last piece: a reply whose pieces come just under 10 seconds apart is not stalled", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["On ", { pauseMs: 9_750 }, "Monday ", { pauseMs: 9_750 }, "at ", { pauseMs: 9_750 }, "nine."])

    const reply = reading(runner.stream("answer.deep", ASK))
    await clock.turn()
    await elapse(clock, 3 * 9_750)

    expect(await reply.ended).toBeUndefined()
    expect(textOf(reply.events)).toBe("On Monday at nine.")
    expect(calls(db)).toMatchObject([{ outcome: "ok", totalMs: 29_250 }])
  })

  test("end a reply as stalled 10 seconds after its last text, though pieces that hold nothing keep coming", async () => {
    const { runner, openai, clock, db } = openModelBench()
    // A piece every nine seconds, and after the first none that holds any text.
    openai.reply(["On ", ...Array.from({ length: 20 }, () => [{ pauseMs: 9_000 }, ""]).flat()])

    const reply = reading(runner.stream("answer.deep", ASK))
    await clock.turn()
    await elapse(clock, 9_750)
    clock.advance(249)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)
    await clock.turn()

    expect(justBefore).toEqual([])
    expect(calls(db)).toMatchObject([{ outcome: "stalled", errorCode: null, firstTokenMs: 0, totalMs: 10_000 }])
    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "stalled" })
    expect(reply.events).toEqual([{ type: "text", text: "On " }])
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
  })

  test("count the silence from the last text through pieces that hold nothing, and none of the wait for the first text", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const quiet = [{ pauseMs: 6_000 }, "", { pauseMs: 3_750 }]
    openai.reply([{ pauseMs: 7_000 }, "", "On ", ...quiet, "Monday ", ...quiet, "at nine."])

    const reply = reading(runner.stream("answer.deep", ASK))
    await clock.turn()
    await elapse(clock, 7_000 + 2 * 9_750)

    expect(await reply.ended).toBeUndefined()
    expect(textOf(reply.events)).toBe("On Monday at nine.")
    expect(calls(db)).toMatchObject([{ outcome: "ok", firstTokenMs: 7_000, totalMs: 26_500 }])
  })

  test("do not count the time a reader takes between two pieces as the reply's silence", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["On ", { pauseMs: 1_000 }, "Monday."])
    const reply = runner.stream("answer.deep", ASK)[Symbol.asyncIterator]()

    const first = await reply.next()
    clock.advance(60_000)
    const second = reply.next()
    await clock.turn()
    clock.advance(1_000)

    expect([first.value, (await second).value]).toEqual([
      { type: "text", text: "On " },
      { type: "text", text: "Monday." }
    ])
    expect((await reply.next()).value).toEqual(PLAIN_END)
    expect(calls(db)).toMatchObject([{ outcome: "ok", totalMs: 61_000 }])
  })

  test("do not count the time a reader takes as silence when the piece that comes after it holds nothing, either", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["On ", "", { pauseMs: 9_750 }, "Monday."])
    const reply = runner.stream("answer.deep", ASK)[Symbol.asyncIterator]()

    const first = await reply.next()
    clock.advance(60_000)
    const second = reply.next()
    await clock.turn()
    clock.advance(9_750)

    expect([first.value, (await second).value]).toEqual([
      { type: "text", text: "On " },
      { type: "text", text: "Monday." }
    ])
    expect((await reply.next()).value).toEqual(PLAIN_END)
    expect(calls(db)).toMatchObject([{ outcome: "ok", totalMs: 69_750 }])
  })

  test("count that time toward the overall limit: a reader that comes back after it gets no more", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["On ", "Monday."])
    const reply = runner.stream("answer.fast", ASK)[Symbol.asyncIterator]()

    await reply.next()
    clock.advance(30_000)
    const failure = await failureOf(reply.next())

    expect(failure).toMatchObject({ failure: "timeout" })
    expect(calls(db)).toMatchObject([{ outcome: "timeout", errorCode: "overall", totalMs: 30_000 }])
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
  })

  test("take a reply that closes without its end event for no reply: what came of it could be anything short of the whole", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On Mon", { cutOff: true }])

    const reply = reading(runner.stream("answer.fast", ASK))

    const failure = await reply.ended
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "unavailable" })
    expect(reply.events).toEqual([{ type: "text", text: "On Mon" }])
    expect(outcomes(db)).toEqual([["error", "incomplete"]])
  })

  test("leave no timer behind, however a call ends", async () => {
    const clock = new TimerCountingClock()
    const { runner, openai } = openModelBench({ clock })
    const caller = new AbortController()
    openai.reply(["On ", { pauseMs: 500 }, "Monday."])
    openai.reply(["On ", { pauseMs: HOUR }, "Monday."])
    openai.reply([{ pauseMs: HOUR }, "Monday."])

    const well = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, 500)
    await well.ended
    const afterOneThatWentWell = clock.pendingTimers
    const stalled = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, STALL_MS)
    await stalled.ended
    const afterOneThatStalled = clock.pendingTimers
    const cancelled = reading(runner.stream("extract", { ...ASK, signal: caller.signal }))
    await clock.turn()
    caller.abort()
    await cancelled.ended

    expect([afterOneThatWentWell, afterOneThatStalled, clock.pendingTimers]).toEqual([0, 0, 0])
  })
})

describe("a call that failed before it brought anything", () => {
  test("is tried once more after a quarter of a second, and the reader gets the second reply without a sign of the first", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ fail: down() }]).reply(["On Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    clock.advance(249)
    await clock.turn()
    const requestsBefore = openai.requests.length
    clock.advance(1)

    expect(await reply.ended).toBeUndefined()
    expect(FIRST_RETRY_MS).toBe(250)
    expect(requestsBefore).toBe(1)
    expect(openai.requests).toHaveLength(2)
    expect(textOf(reply.events)).toBe("On Monday.")
    expect(calls(db)).toMatchObject([
      { outcome: "error", errorCode: "unavailable", totalMs: 0, at: "2026-12-04T09:00:00.000Z" },
      { outcome: "ok", errorCode: null, totalMs: 0, at: "2026-12-04T09:00:00.250Z" }
    ])
  })

  test("waits as long as the provider asked before it is tried again", async () => {
    const { runner, openai, clock } = openModelBench()
    openai.reply([{ fail: new ProviderError("openai", "rate_limited", 429, 1_000) }]).reply(["On Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    clock.advance(999)
    await clock.turn()
    const requestsBefore = openai.requests.length
    clock.advance(1)

    expect(await reply.ended).toBeUndefined()
    expect([requestsBefore, openai.requests.length]).toEqual([1, 2])
  })

  test("waits the 2 seconds a provider asked for, and no retry waits longer", async () => {
    const { runner, openai, clock } = openModelBench()
    openai.reply([{ fail: new ProviderError("openai", "rate_limited", 429, 2_000) }]).reply(["On Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    clock.advance(1_999)
    await clock.turn()
    const requestsBefore = openai.requests.length
    clock.advance(1)

    expect(await reply.ended).toBeUndefined()
    expect(LONGEST_RETRY_MS).toBe(2_000)
    expect([requestsBefore, openai.requests.length]).toEqual([1, 2])
  })

  // A request sent inside the wait a provider has just asked for is refused again, and is one more failed try for the role's breaker.
  test.each([2_001, 90_000])(
    "is not tried again when the provider asked for a wait of %i ms, longer than a retry waits: the failure is the caller's at once, with that wait",
    async (retryAfterMs) => {
      const { runner, openai, clock, db } = openModelBench()
      const limited = new ProviderError("openai", "rate_limited", 429, retryAfterMs)
      openai.reply([{ fail: limited }]).reply(["never asked for"])
      const began = clock.monotonic()
      let endedAfterMs: number | undefined

      const reply = reading(runner.stream("answer.fast", ASK))
      void reply.ended.then(() => (endedAfterMs = clock.monotonic() - began))
      await clock.turn()
      await elapse(clock, 2 * retryAfterMs)

      expect(await reply.ended).toBe(limited)
      expect(endedAfterMs).toBe(0)
      expect(openai.requests).toHaveLength(1)
      expect(outcomes(db)).toEqual([["error", "rate_limited"]])
    }
  )

  test.each<ProviderFailure>(["rate_limited", "unavailable", "timeout"])(
    "is tried again when the provider failed it as %s",
    async (failure) => {
      const { runner, openai, clock } = openModelBench()
      openai.reply([{ fail: new ProviderError("openai", failure) }]).reply(["On Monday."])

      const reply = reading(runner.stream("answer.fast", ASK))
      await clock.turn()
      await elapse(clock, FIRST_RETRY_MS)

      expect(await reply.ended).toBeUndefined()
      expect(openai.requests).toHaveLength(2)
    }
  )

  test.each<ProviderFailure>(["auth", "bad_request", "refused"])(
    "is not tried again when the provider failed it as %s, which trying again cannot mend: the failure is the caller's as it is",
    async (failure) => {
      const { runner, openai, clock, db } = openModelBench()
      const failed = new ProviderError("openai", failure, 400)
      openai.reply([{ fail: failed }]).reply(["never asked for"])

      const reply = reading(runner.stream("answer.fast", ASK))
      await clock.turn()
      await elapse(clock, LONGEST_RETRY_MS)

      expect(await reply.ended).toBe(failed)
      expect(openai.requests).toHaveLength(1)
      expect(outcomes(db)).toEqual([["error", failure]])
    }
  )

  test("is tried once more and no oftener: a second failure is the caller's", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const second = down()
    openai
      .reply([{ fail: down() }])
      .reply([{ fail: second }])
      .reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, 10 * SECOND)

    expect(await reply.ended).toBe(second)
    expect(openai.requests).toHaveLength(2)
    expect(outcomes(db)).toEqual([
      ["error", "unavailable"],
      ["error", "unavailable"]
    ])
  })

  test("is not tried again once any text was handed on: a second reply would not go on from the first", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const failed = down()
    openai.reply(["On ", { fail: failed }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await reply.ended).toBe(failed)
    expect(reply.events).toEqual([{ type: "text", text: "On " }])
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "unavailable"]])
  })

  test("is tried again when its reply closed at once with nothing in it", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ cutOff: true }]).reply(["On Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, FIRST_RETRY_MS)

    expect(await reply.ended).toBeUndefined()
    expect(textOf(reply.events)).toBe("On Monday.")
    expect(outcomes(db)).toEqual([
      ["error", "incomplete"],
      ["ok", null]
    ])
  })

  test("is not tried again when the failure was not the provider's: the error is handed on, and kept by its name alone", async () => {
    const { runner, openai, clock, db, logger } = openModelBench()
    const bug = new TypeError("made-up bug that quotes the zyzzyva question")
    openai.reply([{ fail: bug }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await reply.ended).toBe(bug)
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "TypeError"]])
    logger.assertNoContent(["zyzzyva"])
  })

  test("ends at once, as cancelled, when its caller cancels it while it waits to be tried again", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const caller = new AbortController()
    openai.reply([{ fail: down() }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }))
    await clock.turn()
    clock.advance(100)
    caller.abort()

    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "cancelled" })
    await elapse(clock, LONGEST_RETRY_MS)
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "unavailable"]])
  })

  test("waits twice as long with each retry in a row a role needs, and a quarter of a second again after a call went well", async () => {
    const { runner, openai, clock } = openModelBench()
    const waits: number[] = []
    /** Makes a call whose first try fails, and returns how long it was before the second try was made. */
    const waitBeforeRetry = async (secondTry: "fails" | "goes well"): Promise<number> => {
      openai.embedReply([{ fail: down() }])
      if (secondTry === "fails") openai.embedReply([{ fail: down() }])
      const asked = openai.embedRequests.length
      const startedAt = clock.monotonic()
      const embedding = failureOf(runner.embed(["The rollout starts on Monday."], "document", { budget: "unprompted" }))
      await clock.turn()
      while (openai.embedRequests.length === asked + 1) await elapse(clock, 250)
      await embedding
      return clock.monotonic() - startedAt
    }

    for (let n = 0; n < 5; n++) waits.push(await waitBeforeRetry("fails"))
    waits.push(await waitBeforeRetry("goes well"))
    waits.push(await waitBeforeRetry("fails"))

    expect(waits).toEqual([250, 500, 1_000, 2_000, 2_000, 2_000, 250])
  })
})

describe("a key or an endpoint that changes while a call waits to be tried again", () => {
  test("keeps the retry from being sent once the key is gone: the call fails as not configured, with the one request it made", async () => {
    const { bench, sentWith } = benchThatNotesItsClients()
    const { runner, openai, clock, secrets, db } = bench
    openai.reply([{ fail: down() }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    secrets.set("openai.apiKey", null)
    await elapse(clock, FIRST_RETRY_MS)

    expect(await reply.ended).toBeInstanceOf(RpcError)
    expect(await reply.ended).toMatchObject({ code: "not_configured", details: { missing: ["openai.apiKey"] } })
    expect(sentWith).toEqual([{ apiKey: "made-up-openai-key", baseUrl: undefined }])
    expect(outcomes(db)).toEqual([["error", "unavailable"]])
  })

  test("sends the retry with the key and to the address the provider has by then, and allows no host of the address it left", async () => {
    const { bench, sentWith } = benchThatNotesItsClients()
    const { runner, openai, clock, secrets, settings, allowList } = bench
    openai.reply([{ fail: down() }]).reply(["On Monday."])

    const reply = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    secrets.set("openai.apiKey", "made-up-openai-key-2")
    settings["models.endpoints"] = { openai: "https://proxy.example.test/v1" }
    await elapse(clock, FIRST_RETRY_MS)

    expect(await reply.ended).toBeUndefined()
    expect(textOf(reply.events)).toBe("On Monday.")
    expect(sentWith).toEqual([
      { apiKey: "made-up-openai-key", baseUrl: undefined },
      { apiKey: "made-up-openai-key-2", baseUrl: "https://proxy.example.test/v1" }
    ])
    expect(allowList.hosts()).toEqual(["proxy.example.test"])
  })

  // A trial that was taken and never made would never end: every later call would be kept from the role's own model.
  test("takes no trial of the role's own model for a retry that is not sent: the next call still has it", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, secrets } = bench
    await breakThrice(bench, "answer.fast")
    clock.advance(60_000 - 100)
    openai.reply([{ fail: down() }])

    const call = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    secrets.set("openai.apiKey", null)
    await elapse(clock, FIRST_RETRY_MS)
    const failure = await call.ended
    secrets.set("openai.apiKey", "made-up-openai-key")
    openai.reply(["On Monday."])
    await eventsOf(runner.stream("answer.fast", ASK))

    expect(failure).toMatchObject({ code: "not_configured" })
    expect(modelsAsked(bench).slice(3)).toEqual(["made-up-quoll-mini", "made-up-wombat-2"])
  })
})

describe("the wait before a reply is tried again", () => {
  test("is twice as long when the role's call before it needed a retry too", async () => {
    const { runner, openai, clock } = openModelBench()
    openai.replyAlways([{ fail: down() }])
    const first = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, FIRST_RETRY_MS)
    await first.ended

    const second = reading(runner.stream("extract", ASK))
    let over = false
    void second.ended.then(() => {
      over = true
    })
    await clock.turn()
    clock.advance(2 * FIRST_RETRY_MS - 1)
    await clock.turn()
    const overJustBefore = over
    clock.advance(1)

    // The second call's one try was the role's third failure in a row, so what its wait ended in was the open breaker.
    expect(await second.ended).toMatchObject({ failure: "unavailable" })
    expect(overJustBefore).toBe(false)
    expect(openai.requests).toHaveLength(3)
  })

  test("is a quarter of a second again once a call for the role went well", async () => {
    const { runner, openai, clock } = openModelBench()
    openai
      .reply([{ fail: down() }])
      .reply([{ fail: down() }])
      .reply(["On Monday."])
      .reply([{ fail: down() }])
      .reply(["On Tuesday."])
    const first = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, FIRST_RETRY_MS)
    await first.ended
    await eventsOf(runner.stream("extract", ASK))

    const third = reading(runner.stream("extract", ASK))
    await clock.turn()
    clock.advance(FIRST_RETRY_MS - 1)
    await clock.turn()
    const requestsBefore = openai.requests.length
    clock.advance(1)

    expect(await third.ended).toBeUndefined()
    expect([requestsBefore, openai.requests.length]).toEqual([4, 5])
    expect(textOf(third.events)).toBe("On Tuesday.")
  })
})

describe("a call that is sent once", () => {
  test("for classify takes a reply whose first text comes at 2,499 ms", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ pauseMs: 2_499 }, "just in time"])

    const reply = reading(runner.stream("classify", ONCE))
    await clock.turn()
    clock.advance(2_499)

    expect(await reply.ended).toBeUndefined()
    expect(textOf(reply.events)).toBe("just in time")
    expect(calls(db)).toMatchObject([{ role: "classify", outcome: "ok", firstTokenMs: 2_499, totalMs: 2_499 }])
  })

  test("for classify is cut at 2,500 ms, to the millisecond, and is not sent again", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: 2_500 }, "too late"])
    const began = clock.monotonic()
    let endedAfterMs: number | undefined

    const reply = reading(runner.stream("classify", ONCE))
    void reply.ended.then(() => (endedAfterMs = clock.monotonic() - began))
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)
    await clock.turn()
    await elapse(clock, 10_000)

    const failure = await reply.ended
    expect(justBefore).toEqual([])
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "timeout" })
    expect(endedAfterMs).toBe(2_500)
    expect(calls(db)).toMatchObject([{ role: "classify", outcome: "timeout", errorCode: "overall", firstTokenMs: null, totalMs: 2_500 }])
    expect(openai.requests).toHaveLength(1)
  })

  test.each<[string, ProviderError]>([
    ["unavailable", down()],
    ["rate_limited, with a wait of 1,000 ms", new ProviderError("openai", "rate_limited", 429, 1_000)]
  ])("is not tried again after a failure that a second try could mend, %s: the failure is the caller's at once", async (_what, failed) => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ fail: failed }]).reply(["never asked for"])
    const began = clock.monotonic()
    let endedAfterMs: number | undefined

    const reply = reading(runner.stream("classify", ONCE))
    void reply.ended.then(() => (endedAfterMs = clock.monotonic() - began))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await reply.ended).toBe(failed)
    expect(endedAfterMs).toBe(0)
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", failed.failure]])
  })

  test.each<[string, RoleRequest]>([
    ["no word of it", ASK],
    ["the word that it need not be", { ...ASK, once: false }]
  ])("is its caller's to ask for: with %s, the same late call is sent again after a quarter of a second", async (_what, request) => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: 2_500 }, "too late"])
    const began = clock.monotonic()
    let endedAfterMs: number | undefined

    const reply = reading(runner.stream("classify", request))
    void reply.ended.then(() => (endedAfterMs = clock.monotonic() - began))
    await clock.turn()
    await elapse(clock, 2_500 + 250 + 2_500)

    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "timeout" })
    expect(endedAfterMs).toBe(5_250)
    expect(openai.requests).toHaveLength(2)
    expect(outcomes(db)).toEqual([
      ["timeout", "overall"],
      ["timeout", "overall"]
    ])
  })

  test("is the runner's to know: its provider is sent the request that the same call without the word sends", async () => {
    const { runner, openai } = openModelBench()
    openai.replyAlways(["On Monday."])

    await eventsOf(runner.stream("classify", ONCE))
    await eventsOf(runner.stream("classify", ASK))

    const [sentOnce, sentAsEver] = openai.requests.map(({ signal: _signal, ...request }) => request)
    expect(sentOnce).toStrictEqual(sentAsEver)
    expect(sentOnce).not.toHaveProperty("once")
  })

  test("counts with its role's breaker: three that came late side by side turn the next away for 60 seconds, to the millisecond", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: 2_500 }, "too late"])

    const late = [1, 2, 3].map(() => reading(runner.stream("classify", ONCE)))
    await clock.turn()
    clock.advance(2_500)
    await clock.turn()
    const fourth = await failureOf(eventsOf(runner.stream("classify", ONCE)))
    const afterTheFourth = { requests: openai.requests.length, lastRow: outcomes(db).at(-1) }
    clock.advance(59_999)
    const fifth = await failureOf(eventsOf(runner.stream("classify", ONCE)))
    const requestsJustBefore = openai.requests.length
    clock.advance(1)
    openai.reply(["Back again."])
    const sixth = await eventsOf(runner.stream("classify", ONCE))

    expect(await Promise.all(late.map((reply) => reply.ended))).toMatchObject([
      { failure: "timeout" },
      { failure: "timeout" },
      { failure: "timeout" }
    ])
    expect(fourth).toMatchObject({ provider: "openai", failure: "unavailable" })
    // Told apart from a provider that is away: nothing was sent, so its caller may wait for the breaker instead of counting a failure.
    expect([fourth, fifth].map((failure) => failure instanceof TurnedAwayError)).toEqual([true, true])
    expect(afterTheFourth).toEqual({ requests: 3, lastRow: ["error", "breaker_open"] })
    expect(fifth).toMatchObject({ provider: "openai", failure: "unavailable" })
    expect(requestsJustBefore).toBe(3)
    expect(textOf(sixth)).toBe("Back again.")
    expect(openai.requests).toHaveLength(4)
    expect(outcomes(db)).toEqual([
      ["timeout", "overall"],
      ["timeout", "overall"],
      ["timeout", "overall"],
      ["error", "breaker_open"],
      ["error", "breaker_open"],
      ["ok", null]
    ])
  })
})

describe("a role's breaker", () => {
  test("opens with the third try in a row that failed, and sends the role's calls to its backup model at that model's effort", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, db, logger } = bench
    openai
      .reply([{ fail: down() }])
      .reply([{ fail: down() }])
      .reply([{ fail: down() }])
      .replyAlways(["From the backup."])

    const first = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)
    const second = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)
    const third = await eventsOf(runner.stream("answer.fast", ASK))

    // The first call used up two tries. The second call's first try was the third, and its retry already went to the backup.
    expect(await first.ended).toMatchObject({ failure: "unavailable" })
    expect(await second.ended).toBeUndefined()
    expect([textOf(second.events), textOf(third)]).toEqual(["From the backup.", "From the backup."])
    expect(modelsAsked(bench)).toEqual([
      "made-up-wombat-2",
      "made-up-wombat-2",
      "made-up-wombat-2",
      "made-up-quoll-mini",
      "made-up-quoll-mini"
    ])
    expect(openai.requests.map((request) => request.effort)).toEqual(["low", "low", "low", "none", "none"])
    expect(calls(db).map((call) => [call.model, call.outcome])).toEqual([
      ["made-up-wombat-2", "error"],
      ["made-up-wombat-2", "error"],
      ["made-up-wombat-2", "error"],
      ["made-up-quoll-mini", "ok"],
      ["made-up-quoll-mini", "ok"]
    ])
    expect(logger.records.filter((record) => record.event.startsWith("breaker"))).toEqual([
      {
        level: "warn",
        scope: "models",
        event: "breaker_opened",
        fields: { role: "answer.fast", provider: "openai", model: "made-up-wombat-2" }
      }
    ])
  })

  test("is opened by tries that were slow to the first token, as by tries that failed", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: HOUR }, "too late"])

    const first = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, 2 * 5_000 + 250)
    const second = reading(runner.stream("extract", ASK))
    await clock.turn()
    await elapse(clock, 5_000 + 500)

    expect(await first.ended).toMatchObject({ failure: "timeout" })
    expect(await second.ended).toMatchObject({ failure: "timeout" })
    expect(outcomes(db)).toEqual([
      ["timeout", "first_token"],
      ["timeout", "first_token"],
      ["timeout", "first_token"],
      ["error", "breaker_open"]
    ])
    expect(openai.requests).toHaveLength(3)
  })

  test("tells the call whose failed try opened it how that try failed, and not that its retry was turned away", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, db } = bench
    await breakTwice(bench, "classify")
    const limited = new ProviderError("openai", "rate_limited", 429, 1_000)
    openai.reply([{ fail: limited }]).reply(["never asked for"])

    const third = reading(runner.stream("classify", ASK))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await third.ended).toBe(limited)
    expect(openai.requests).toHaveLength(3)
    expect(outcomes(db).slice(2)).toEqual([
      ["error", "rate_limited"],
      ["error", "breaker_open"]
    ])
  })

  test("tells a call whose retry it turns away how the call's own try failed, when other calls opened it while the retry waited", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, db } = bench
    const failed = down()
    openai.reply([{ fail: failed }])

    const waiting = reading(runner.stream("classify", ASK))
    await clock.turn()
    await breakTwice(bench, "classify")
    await elapse(clock, FIRST_RETRY_MS)

    expect(await waiting.ended).toBe(failed)
    expect(openai.requests).toHaveLength(3)
    expect(outcomes(db)).toEqual([
      ["error", "unavailable"],
      ["error", "unavailable"],
      ["error", "unavailable"],
      ["error", "breaker_open"]
    ])
  })

  test("is not opened by two calls a provider told to wait longer than a retry waits: each made one try, and each is told the limit", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }])

    const first = reading(runner.stream("classify", ASK))
    await clock.turn()
    await elapse(clock, 3 * SECOND)
    const second = reading(runner.stream("classify", ASK))
    await clock.turn()
    await elapse(clock, 3 * SECOND)

    expect(await first.ended).toMatchObject({ failure: "rate_limited", retryAfterMs: 30_000 })
    expect(await second.ended).toMatchObject({ failure: "rate_limited", retryAfterMs: 30_000 })
    expect(openai.requests).toHaveLength(2)
    expect(outcomes(db)).toEqual([
      ["error", "rate_limited"],
      ["error", "rate_limited"]
    ])
  })

  test("of a role that has no backup fails the role's calls fast, as unavailable, without a word to the provider", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, db } = bench
    await breakThrice(bench, "classify")
    clock.advance(30_000)

    const failure = await failureOf(eventsOf(runner.stream("classify", ASK, "answer-9")))

    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "unavailable" })
    expect(openai.requests).toHaveLength(3)
    expect(calls(db).at(-1)).toEqual({
      role: "classify",
      provider: "openai",
      model: "made-up-quoll-mini",
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      firstTokenMs: null,
      totalMs: 0,
      outcome: "error",
      errorCode: "breaker_open",
      at: "2026-12-04T09:00:30.000Z",
      purposeRef: "answer-9",
      budget: "asked"
    })
  })

  test("stays open for 60 seconds, to the millisecond, and then lets one call try the role's own model", async () => {
    const bench = openModelBench()
    const { runner, openai, clock } = bench
    await breakThrice(bench, "classify")
    openai.replyAlways(["Back again."])

    clock.advance(59_999)
    const justBefore = await failureOf(eventsOf(runner.stream("classify", ASK)))
    clock.advance(1)
    const trial = await eventsOf(runner.stream("classify", ASK))

    expect(justBefore).toMatchObject({ failure: "unavailable" })
    expect(textOf(trial)).toBe("Back again.")
    expect(openai.requests).toHaveLength(4)
  })

  test("is closed again by a trial that went well: every call after it goes to the role's own model", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, logger } = bench
    await breakThrice(bench, "answer.fast")
    openai.replyAlways(["On Monday."])

    await eventsOf(runner.stream("answer.fast", ASK))
    clock.advance(60_000)
    await eventsOf(runner.stream("answer.fast", ASK))
    await eventsOf(runner.stream("answer.fast", ASK))

    expect(modelsAsked(bench).slice(3)).toEqual(["made-up-quoll-mini", "made-up-wombat-2", "made-up-wombat-2"])
    expect(logger.records.filter((record) => record.event.startsWith("breaker")).map((record) => [record.level, record.event])).toEqual([
      ["warn", "breaker_opened"],
      ["info", "breaker_closed"]
    ])
  })

  test("is open for another 60 seconds after a trial that failed", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, db } = bench
    await breakThrice(bench, "classify")
    clock.advance(60_000)
    openai.reply(["It ", { fail: down() }]).replyAlways(["Back again."])

    await reading(runner.stream("classify", ASK)).ended
    clock.advance(59_999)
    const stillOpen = await failureOf(eventsOf(runner.stream("classify", ASK)))
    clock.advance(1)
    const secondTrial = await eventsOf(runner.stream("classify", ASK))

    expect(stillOpen).toMatchObject({ failure: "unavailable" })
    expect(textOf(secondTrial)).toBe("Back again.")
    expect(outcomes(db).slice(3)).toEqual([
      ["error", "unavailable"],
      ["error", "breaker_open"],
      ["ok", null]
    ])
  })

  test("keeps every other call from the role's own model while the trial is still going", async () => {
    const bench = openModelBench()
    const { runner, openai, clock } = bench
    await breakThrice(bench, "answer.fast")
    clock.advance(60_000)
    openai.reply([{ pauseMs: 1_000 }, "From the trial."]).replyAlways(["From the other call."])

    const trial = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    const meanwhile = await eventsOf(runner.stream("answer.fast", ASK))
    clock.advance(1_000)
    await trial.ended
    const afterwards = await eventsOf(runner.stream("answer.fast", ASK))

    expect([textOf(trial.events), textOf(meanwhile), textOf(afterwards)]).toEqual([
      "From the trial.",
      "From the other call.",
      "From the other call."
    ])
    expect(modelsAsked(bench).slice(3)).toEqual(["made-up-wombat-2", "made-up-quoll-mini", "made-up-wombat-2"])
  })

  test("is not closed by a call to the backup that went well while the trial was still going", async () => {
    const bench = openModelBench()
    const { runner, openai, clock } = bench
    await breakThrice(bench, "answer.fast")
    clock.advance(60_000)
    openai.reply([{ pauseMs: 1_000 }, "It ", { fail: down() }]).replyAlways(["From the backup."])

    const trial = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await eventsOf(runner.stream("answer.fast", ASK))
    clock.advance(1_000)
    await trial.ended
    await eventsOf(runner.stream("answer.fast", ASK))

    // The trial failed, so the role's own model is left alone again: only the trial itself was sent to it.
    expect(modelsAsked(bench).slice(3)).toEqual(["made-up-wombat-2", "made-up-quoll-mini", "made-up-quoll-mini"])
  })

  test("lets the next call try when the trial was cancelled, which proved nothing", async () => {
    const bench = openModelBench()
    const { runner, openai, clock } = bench
    const caller = new AbortController()
    await breakThrice(bench, "classify")
    clock.advance(60_000)
    openai.reply([{ pauseMs: 1_000 }, "never said"]).replyAlways(["Back again."])

    const trial = reading(runner.stream("classify", { ...ASK, signal: caller.signal }))
    await clock.turn()
    caller.abort()
    await trial.ended

    expect(textOf(await eventsOf(runner.stream("classify", ASK)))).toBe("Back again.")
  })

  test.each<[string, ReplyStep[], [string, string | null]]>([
    ["went well", [], ["ok", null]],
    ["failed", [{ fail: down() }], ["error", "unavailable"]],
    ["was cancelled", ["and more ", { pauseMs: HOUR }], ["cancelled", null]]
  ])(
    "is left on trial by a call that was let in before it opened and %s while the trial was still going: only the trial ends it",
    async (_how, lastSteps, keptAs) => {
      const bench = openModelBench()
      const { runner, openai, clock, db, logger } = bench
      const caller = new AbortController()
      // A piece every nine seconds for 72 seconds: a reply that outlasts the minute its role's breaker stays open.
      openai.reply([...Array.from({ length: 8 }, () => ["piece ", { pauseMs: 9_000 }]).flat(), ...lastSteps])
      const early = reading(runner.stream("answer.deep", { ...ASK, signal: caller.signal }))
      await clock.turn()
      await breakThrice(bench, "answer.deep")
      await elapse(clock, 60_000)
      openai.reply([{ pauseMs: 15_000 }, "Back again."])

      const trial = reading(runner.stream("answer.deep", ASK))
      await clock.turn()
      await elapse(clock, 12_000)
      // Ends the early call when its reply has not ended by itself.
      caller.abort()
      await early.ended
      const meanwhile = await failureOf(eventsOf(runner.stream("answer.deep", ASK)))
      await elapse(clock, 3_000)
      await trial.ended
      openai.reply(["Its own again."])
      const afterwards = reading(runner.stream("answer.deep", ASK))
      await afterwards.ended

      expect(meanwhile).toMatchObject({ failure: "unavailable" })
      expect([textOf(trial.events), textOf(afterwards.events)]).toEqual(["Back again.", "Its own again."])
      expect(outcomes(db).slice(3)).toEqual([keptAs, ["error", "breaker_open"], ["ok", null], ["ok", null]])
      expect(logger.records.filter((record) => record.event.startsWith("breaker")).map((record) => record.event)).toEqual([
        "breaker_opened",
        "breaker_closed"
      ])
    }
  )

  test("is left on trial by the trial of a breaker the role had before its model was changed and changed back", async () => {
    const bench = openModelBench()
    const { runner, openai, clock, settings, logger } = bench
    await breakThrice(bench, "answer.deep")
    clock.advance(60_000)
    // The first trial: a piece every nine seconds for 72 seconds, and then it fails.
    openai.reply([...Array.from({ length: 8 }, () => ["piece ", { pauseMs: 9_000 }]).flat(), { fail: down() }])
    const earlier = reading(runner.stream("answer.deep", ASK))
    await clock.turn()
    settings["models.roles"]["answer.deep"] = { provider: "openai", model: "made-up-other-model", effort: "low" }
    openai.reply(["From the other model."])
    await eventsOf(runner.stream("answer.deep", ASK))
    settings["models.roles"]["answer.deep"] = null
    await breakThrice(bench, "answer.deep")
    await elapse(clock, 60_000)
    openai.reply([{ pauseMs: 15_000 }, "Back again."])

    const trial = reading(runner.stream("answer.deep", ASK))
    await clock.turn()
    await elapse(clock, 15_000)
    const earlierEnded = await earlier.ended
    await trial.ended
    openai.reply(["Its own again."])
    const afterwards = reading(runner.stream("answer.deep", ASK))
    await afterwards.ended

    // The earlier trial failed three seconds before the later one went well, and was no trial of the breaker the role has now.
    expect(earlierEnded).toMatchObject({ failure: "unavailable" })
    expect([textOf(trial.events), textOf(afterwards.events)]).toEqual(["Back again.", "Its own again."])
    expect(logger.records.filter((record) => record.event.startsWith("breaker")).map((record) => record.event)).toEqual([
      "breaker_opened",
      "breaker_opened",
      "breaker_closed"
    ])
  })

  test("counts tries in a row only: one that went well starts the count again", async () => {
    const bench = openModelBench()
    const { runner, openai } = bench
    for (const reply of [
      ["It ", { fail: down() }],
      ["It ", { fail: down() }],
      ["On Monday."],
      ["It ", { fail: down() }],
      ["It ", { fail: down() }]
    ]) {
      openai.reply(reply)
      await reading(runner.stream("classify", ASK)).ended
    }
    openai.reply(["Still its own."])

    expect(textOf(await eventsOf(runner.stream("classify", ASK)))).toBe("Still its own.")
    expect(openai.requests).toHaveLength(6)
  })

  test.each<ProviderFailure>(["auth", "bad_request", "refused"])(
    "takes no notice of calls the provider failed as %s: that is about the key or the request, and the model may be well",
    async (failure) => {
      const { runner, openai, db, logger } = openModelBench()
      openai.replyAlways([{ fail: new ProviderError("openai", failure, 400) }])

      for (let n = 0; n < 5; n++) await reading(runner.stream("classify", ASK)).ended

      expect(openai.requests).toHaveLength(5)
      expect(outcomes(db)).toEqual(Array.from({ length: 5 }, () => ["error", failure]))
      expect(logger.records.filter((record) => record.event.startsWith("breaker"))).toEqual([])
    }
  )

  test("takes no notice of calls their caller cancelled", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: 1_000 }, "never said"])

    for (let n = 0; n < 5; n++) {
      const caller = new AbortController()
      const reply = reading(runner.stream("classify", { ...ASK, signal: caller.signal }))
      await clock.turn()
      caller.abort()
      await reply.ended
    }

    expect(openai.requests).toHaveLength(5)
    expect(outcomes(db)).toEqual(Array.from({ length: 5 }, () => ["cancelled", null]))
  })

  test("is the role's own: another role goes on being served, by the very model that is being kept from this one", async () => {
    const bench = openModelBench()
    const { runner, openai } = bench
    await breakThrice(bench, "classify")
    openai.replyAlways(["Extracted."])

    const sameModel = await eventsOf(runner.stream("extract", ASK))
    const thisRole = await failureOf(eventsOf(runner.stream("classify", ASK)))

    expect(textOf(sameModel)).toBe("Extracted.")
    expect(openai.requests.at(-1)).toMatchObject({ model: "made-up-quoll-mini" })
    expect(thisRole).toMatchObject({ failure: "unavailable" })
  })

  test("is about one model: a role that the settings give another model starts with a breaker that knows nothing", async () => {
    const bench = openModelBench()
    const { runner, openai, settings } = bench
    await breakThrice(bench, "classify")
    openai.replyAlways(["From the other model."])

    settings["models.roles"].classify = { provider: "openai", model: "made-up-other-model", effort: "low" }

    expect(textOf(await eventsOf(runner.stream("classify", ASK)))).toBe("From the other model.")
    expect(openai.requests.at(-1)).toMatchObject({ model: "made-up-other-model" })
  })

  test("never sends a role to a backup that is the very model being kept from it", async () => {
    const bench = openModelBench()
    const { runner, openai, settings } = bench
    settings["models.roles"]["answer.fast"] = { provider: "openai", model: "made-up-quoll-mini", effort: "none" }
    await breakThrice(bench, "answer.fast")
    openai.replyAlways(["never asked for"])

    expect(await failureOf(eventsOf(runner.stream("answer.fast", ASK)))).toMatchObject({ failure: "unavailable" })
    expect(openai.requests).toHaveLength(3)
  })

  test("goes by the backup of the role's own provider, and never sends a call to the other provider", async () => {
    const bench = openModelBench({ keys: ["openai", "anthropic"] })
    const { runner, anthropic, settings } = bench
    settings["models.roles"]["answer.deep"] = { provider: "anthropic", model: "made-up-bilby-5-large", effort: "high" }
    for (let n = 0; n < 3; n++) {
      anthropic.reply(["It ", { fail: new ProviderError("anthropic", "unavailable", 529) }])
      await reading(runner.stream("answer.deep", ASK)).ended
    }
    anthropic.replyAlways(["From the bilby's backup."])

    expect(textOf(await eventsOf(runner.stream("answer.deep", ASK)))).toBe("From the bilby's backup.")
    expect(anthropic.requests.at(-1)).toMatchObject({ model: "made-up-bilby-5", effort: "low" })
    expect(bench.openai.requests).toEqual([])
    expect(calls(bench.db).at(-1)).toMatchObject({ provider: "anthropic", model: "made-up-bilby-5", outcome: "ok" })
    expect(bench.priced.at(-1)?.slice(0, 2)).toEqual(["anthropic", "made-up-bilby-5"])
  })

  test("is not told how calls to the backup went: a backup that fails leaves the trial due when it was", async () => {
    const bench = openModelBench()
    const { runner, openai, clock } = bench
    await breakThrice(bench, "answer.fast")
    for (let n = 0; n < 4; n++) {
      openai.reply(["It ", { fail: down() }])
      await reading(runner.stream("answer.fast", ASK)).ended
    }
    openai.replyAlways(["On Monday."])

    clock.advance(60_000)
    await eventsOf(runner.stream("answer.fast", ASK))

    expect(modelsAsked(bench).slice(3)).toEqual([
      "made-up-quoll-mini",
      "made-up-quoll-mini",
      "made-up-quoll-mini",
      "made-up-quoll-mini",
      "made-up-wombat-2"
    ])
  })
})

describe("a call its caller cancels", () => {
  test("stops at once in the middle of a reply, and is kept as cancelled with what it had come to by then", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const caller = new AbortController()
    openai.reply(["On ", { pauseMs: 5_000 }, "Monday."]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }, "answer-3"))
    await clock.turn()
    clock.advance(2_000)
    caller.abort()

    const failure = await reply.ended
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(reply.events).toEqual([{ type: "text", text: "On " }])
    expect(calls(db)).toMatchObject([{ outcome: "cancelled", errorCode: null, firstTokenMs: 0, totalMs: 2_000, purposeRef: "answer-3" }])
    expect(openai.requests).toHaveLength(1)
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
  })

  test("stops at once before the reply has begun, and is not tried again", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const caller = new AbortController()
    openai.reply([{ pauseMs: 5_000 }, "never said"]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }))
    await clock.turn()
    clock.advance(1_000)
    caller.abort()

    expect(await reply.ended).toMatchObject({ failure: "cancelled" })
    await elapse(clock, LONGEST_RETRY_MS)
    expect(calls(db)).toMatchObject([{ outcome: "cancelled", firstTokenMs: null, totalMs: 1_000 }])
    expect(openai.requests).toHaveLength(1)
  })

  // A provider that goes on regardless must not keep the caller waiting: the runner ends the call itself.
  test("stops at once even when the provider takes no notice of being cancelled", async () => {
    const { runner, openai, clock, db } = openModelBench({ client: deafToCancelling })
    const caller = new AbortController()
    openai.reply(["On ", { pauseMs: 5_000 }, "Monday."])

    const reply = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }))
    await clock.turn()
    clock.advance(2_000)
    caller.abort()

    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(calls(db)).toMatchObject([{ outcome: "cancelled", totalMs: 2_000 }])
  })

  test("has its request to the provider ended the moment it is cancelled, though its reader is not reading just then", async () => {
    const { runner, openai, db } = openModelBench()
    const caller = new AbortController()
    openai.reply(["On ", { pauseMs: 5_000 }, "Monday."])
    const reply = runner.stream("answer.fast", { ...ASK, signal: caller.signal })[Symbol.asyncIterator]()

    await reply.next()
    const before = openai.requests[0]?.signal?.aborted
    caller.abort()
    const atOnce = openai.requests[0]?.signal?.aborted

    expect([before, atOnce]).toEqual([false, true])
    expect(await failureOf(reply.next())).toMatchObject({ failure: "cancelled" })
    expect(outcomes(db)).toEqual([["cancelled", null]])
  })

  test("never reaches the provider when it was cancelled before it was made", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["never asked for"])

    const failure = await failureOf(eventsOf(runner.stream("answer.fast", { ...ASK, signal: AbortSignal.abort() })))

    expect(failure).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(openai.requests).toEqual([])
    expect(calls(db)).toMatchObject([{ outcome: "cancelled", totalMs: 0 }])
  })

  test("is what a reader makes of a call by leaving the reply: the provider's request is ended, and the call kept so", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On ", { pauseMs: HOUR }, "Monday."])

    for await (const event of runner.stream("answer.fast", ASK)) {
      if (event.type === "text") break
    }

    expect(outcomes(db)).toEqual([["cancelled", null]])
    expect(openai.requests[0]?.signal?.aborted).toBe(true)
  })

  test("is not what a reader makes of a call by leaving at the end of the reply: that call went well, and is kept once", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On Monday."])

    for await (const event of runner.stream("answer.fast", ASK)) {
      if (event.type === "end") break
    }

    expect(outcomes(db)).toEqual([["ok", null]])
    expect(openai.requests[0]?.signal?.aborted).toBe(false)
  })
})

describe("the meter's row for a reply", () => {
  test("holds what the call used and cost, how long it took to its first piece and in all, when it began and what it was for", async () => {
    const { runner, openai, clock, db, priced } = openModelBench()
    openai.reply([
      { pauseMs: 750 },
      "On ",
      { pauseMs: 500 },
      "Monday.",
      { end: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 } }
    ])
    clock.advance(90_000)

    const reply = reading(runner.stream("answer.fast", ASK, "answer-7"))
    await clock.turn()
    await elapse(clock, 1_250)
    await reply.ended

    expect(calls(db)).toEqual([
      {
        role: "answer.fast",
        provider: "openai",
        model: "made-up-wombat-2",
        inputTokens: 1_200,
        cachedTokens: 1_000,
        outputTokens: 80,
        // What the catalog was asked for, and said: here a made-up dollar for every thousand tokens in or out.
        costUsd: 1.28,
        firstTokenMs: 750,
        totalMs: 1_250,
        outcome: "ok",
        errorCode: null,
        at: "2026-12-04T09:01:30.000Z",
        purposeRef: "answer-7",
        budget: "asked"
      }
    ])
    expect(priced).toEqual([
      ["openai", "made-up-wombat-2", { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 }]
    ])
  })

  test("holds what the provider counted of a reply it refused or cut short, and what that costs", async () => {
    const { runner, openai, db, priced } = openModelBench()
    const usage = { inputTokens: 3_200, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 }
    openai.reply(["The rollout ", { fail: new ProviderError("openai", "refused", undefined, undefined, { usage, billed: true }) }])

    await reading(runner.stream("answer.fast", ASK)).ended

    expect(calls(db)).toMatchObject([
      { inputTokens: 3_200, cachedTokens: 0, outputTokens: 40, costUsd: 3.24, outcome: "error", errorCode: "refused" }
    ])
    expect(priced).toEqual([["openai", "made-up-wombat-2", usage]])
  })

  test("holds the tokens of a refusal the provider counts and does not bill, at a cost of nothing", async () => {
    const { runner, openai, db, priced } = openModelBench()
    const usage = { inputTokens: 412, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
    openai.reply([{ fail: new ProviderError("openai", "refused", undefined, undefined, { usage, billed: false }) }])

    await reading(runner.stream("answer.fast", ASK)).ended

    expect(calls(db)).toMatchObject([{ inputTokens: 412, outputTokens: 0, costUsd: 0, outcome: "error", errorCode: "refused" }])
    expect(priced).toEqual([])
  })

  test("has no cost, which is not a cost of nothing, for a reply the provider ended without a count: whole, or cut at its length", async () => {
    const { runner, openai, db, priced } = openModelBench()
    openai.reply(["It starts on Monday.", { end: { uncounted: true } }])
    openai.reply(["It starts on", { end: { uncounted: true, stop: "length" } }])

    const whole = reading(runner.stream("answer.fast", ASK))
    await whole.ended
    const cut = reading(runner.stream("answer.fast", ASK))
    await cut.ended

    expect([whole.events.at(-1), cut.events.at(-1)]).toEqual([
      { type: "end", usage: null, stop: "complete" },
      { type: "end", usage: null, stop: "length" }
    ])
    expect(calls(db).map((call) => [call.outcome, call.errorCode, call.inputTokens, call.outputTokens, call.costUsd])).toEqual([
      ["ok", null, 0, 0, null],
      ["ok", null, 0, 0, null]
    ])
    expect(priced).toEqual([])
  })

  test("has no cost, which is not a cost of nothing, for a call that reached the provider and ended with no count of what it used", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const caller = new AbortController()
    openai.reply(["It ", { fail: down() }])
    openai.reply([{ fail: new ProviderError("openai", "bad_request", 400) }])
    openai.reply(["It ", { pauseMs: HOUR }])
    openai.reply(["It ", { pauseMs: HOUR }])
    openai.reply(["It ", "goes on."])

    await reading(runner.stream("answer.fast", ASK)).ended
    await reading(runner.stream("answer.fast", ASK)).ended
    const stalled = reading(runner.stream("answer.fast", ASK))
    await clock.turn()
    await elapse(clock, STALL_MS)
    await stalled.ended
    const cancelled = reading(runner.stream("answer.fast", { ...ASK, signal: caller.signal }))
    await clock.turn()
    caller.abort()
    await cancelled.ended
    const left = runner.stream("answer.fast", ASK)[Symbol.asyncIterator]()
    await left.next()
    await left.return?.()

    expect(calls(db).map((call) => [call.outcome, call.errorCode, call.inputTokens, call.outputTokens, call.costUsd])).toEqual([
      ["error", "unavailable", 0, 0, null],
      ["error", "bad_request", 0, 0, null],
      ["stalled", null, 0, 0, null],
      ["cancelled", null, 0, 0, null],
      // Its reader left it after the first piece.
      ["cancelled", null, 0, 0, null]
    ])
  })

  test("holds a cost of nothing for a call that was cancelled before it reached the provider", async () => {
    const { runner, openai, db } = openModelBench()

    await reading(runner.stream("answer.fast", { ...ASK, signal: AbortSignal.abort() })).ended

    expect(openai.requests).toEqual([])
    expect(calls(db)).toMatchObject([{ outcome: "cancelled", inputTokens: 0, outputTokens: 0, costUsd: 0 }])
  })

  test("is there by the time the reader is handed the end of the reply", async () => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On Monday."])
    const kept: number[] = []

    for await (const event of runner.stream("answer.fast", ASK)) kept.push(event.type === "end" ? calls(db).length : 0)

    expect(kept).toEqual([0, 1])
  })

  test("has no cost when the settings name a model Kuroko has no price for, and no purpose when the caller named none", async () => {
    const { runner, openai, settings, db } = openModelBench()
    settings["models.roles"].extract = { provider: "openai", model: "made-up-unlisted", effort: "low" }
    openai.reply(["Extracted.", { end: { inputTokens: 900, outputTokens: 30 } }])

    await eventsOf(runner.stream("extract", ASK))

    expect(calls(db)).toMatchObject([{ model: "made-up-unlisted", inputTokens: 900, outputTokens: 30, costUsd: null, purposeRef: null }])
  })

  test("is one for every try, each under the model that was tried", async () => {
    const bench = openModelBench()
    const { runner, openai, db } = bench
    await breakThrice(bench, "answer.fast")
    openai.reply(["From the backup.", { end: { inputTokens: 4_000 } }])

    await eventsOf(runner.stream("answer.fast", ASK))

    expect(calls(db).map((call) => [call.model, call.outcome, call.costUsd])).toEqual([
      // Each of the three broke off after its first piece, with no count from the provider: what it cost cannot be told.
      ["made-up-wombat-2", "error", null],
      ["made-up-wombat-2", "error", null],
      ["made-up-wombat-2", "error", null],
      ["made-up-quoll-mini", "ok", 4]
    ])
  })

  test.each(BUDGET_CLASSES)("holds who the call was for, as its caller named it: %s", async (budget) => {
    const { runner, openai, db } = openModelBench()
    openai.reply(["On Monday."])

    await eventsOf(runner.stream("answer.fast", { ...ASK, budget }))

    expect(calls(db).map((call) => call.budget)).toEqual([budget])
  })

  test("holds who the call was for when the open breaker turned the call away", async () => {
    const bench = openModelBench()
    const { runner, db } = bench
    await breakThrice(bench, "classify")

    await reading(runner.stream("classify", { ...ASK, budget: "unprompted" })).ended

    expect(calls(db).map((call) => [call.errorCode, call.budget])).toEqual([
      ["unavailable", "asked"],
      ["unavailable", "asked"],
      ["unavailable", "asked"],
      ["breaker_open", "unprompted"]
    ])
  })

  test("holds who the call was for on each try of a call that came late and was tried again", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ pauseMs: 2_500 }, "too late"]).reply(["On Monday."])

    const reply = reading(runner.stream("classify", { ...ASK, budget: "unprompted" }))
    await clock.turn()
    await elapse(clock, 2_500 + 250)

    expect(await reply.ended).toBeUndefined()
    expect(calls(db).map((call) => [call.outcome, call.errorCode, call.budget])).toEqual([
      ["timeout", "overall", "unprompted"],
      ["ok", null, "unprompted"]
    ])
  })

  test("holds who the call was for when the call was cancelled before it reached the provider", async () => {
    const { runner, openai, db } = openModelBench()

    await reading(runner.stream("extract", { ...ASK, budget: "unprompted", signal: AbortSignal.abort() })).ended

    expect(openai.requests).toEqual([])
    expect(calls(db).map((call) => [call.outcome, call.budget])).toEqual([["cancelled", "unprompted"]])
  })

  test("holds nothing of what was asked or answered, and neither does the log", async () => {
    const { runner, openai, clock, db, logger } = openModelBench()
    const caller = new AbortController()
    const said = ["zyzzyva", "quetzal", "ocelot", "axolotl", "narwhal", "pangolin", "tamandua", "bWFkZS11cC1waWN0dXJl"]
    const request = {
      system: "Answer the zyzzyva question from the evidence alone.",
      cachedContext: "The quetzal project ships in spring.",
      messages: [
        {
          role: "user" as const,
          text: "Where does the ocelot sleep?",
          images: [{ mediaType: "image/png" as const, base64: "bWFkZS11cC1waWN0dXJl" }]
        }
      ],
      jsonSchema: { name: "tamandua", schema: { type: "object", properties: { pangolin: { type: "string" } } } },
      maxOutputTokens: 300,
      budget: "asked" as const
    }
    openai.reply(["The axolotl ", "sleeps in the reeds.", { end: { inputTokens: 40, outputTokens: 9 } }])
    openai.reply(["The axolotl ", { fail: new Error("the narwhal reply could not be read") }])
    openai.reply(["The axolotl ", { pauseMs: HOUR }])
    openai.reply(["The axolotl ", { pauseMs: HOUR }])

    await eventsOf(runner.stream("answer.fast", request, "answer-1"))
    await reading(runner.stream("answer.fast", request, "answer-2")).ended
    const stalled = reading(runner.stream("answer.fast", request, "answer-3"))
    await clock.turn()
    await elapse(clock, STALL_MS)
    await stalled.ended
    const cancelled = reading(runner.stream("answer.fast", { ...request, signal: caller.signal }, "answer-4"))
    await clock.turn()
    caller.abort()
    await cancelled.ended
    await runner.embed(["The ocelot sleeps where the quetzal sings."], "document", { purposeRef: "batch-1", budget: "unprompted" })

    const kept = JSON.stringify(db.all("SELECT * FROM model_call")).toLowerCase()
    expect(outcomes(db)).toEqual([
      ["ok", null],
      ["error", "Error"],
      ["stalled", null],
      ["cancelled", null],
      ["ok", null]
    ])
    expect(said.filter((word) => kept.includes(word.toLowerCase()))).toEqual([])
    logger.assertNoContent(said)
  })

  // The reader has the whole reply by then: it must not be told the call failed because its row could not be written.
  test("that cannot be written does not fail the call: the reply ends as it ended, and the log says the row is missing", async () => {
    const { runner, openai, db, logger } = openModelBench()
    openai.reply(["On Monday."])
    const reply = runner.stream("answer.fast", ASK)[Symbol.asyncIterator]()

    const first = await reply.next()
    db.close()
    const rest = [await reply.next(), await reply.next()]

    expect([first.value, ...rest.map((next) => next.value)]).toEqual([{ type: "text", text: "On Monday." }, PLAIN_END, undefined])
    expect(logger.records.filter((record) => record.level === "error")).toMatchObject([
      { scope: "models", event: "meter_failed", fields: { role: "answer.fast", provider: "openai", model: "made-up-wombat-2" } }
    ])
  })
})

describe("a reply that asks for calls", () => {
  test("hands on each call as it comes, then the end with what goes back, and is metered once as a call that went through", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ pauseMs: 1_500 }, { call: SEARCH }, { call: READ }, { end: { inputTokens: 900, outputTokens: 60 } }])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    await elapse(clock, 1_500)

    expect(await reply.ended).toBeUndefined()
    expect(reply.events).toEqual([
      { type: "tool_call", call: SEARCH },
      { type: "tool_call", call: READ },
      {
        type: "end",
        usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 60 },
        stop: "tool_calls",
        replay: { provider: "openai", items: [SEARCH, READ] }
      }
    ])
    expect(calls(db)).toMatchObject([
      {
        role: "answer.deep",
        inputTokens: 900,
        outputTokens: 60,
        costUsd: 0.96,
        firstTokenMs: 1_500,
        totalMs: 1_500,
        outcome: "ok",
        errorCode: null
      }
    ])
  })

  test("takes a first call that comes at 19,999 ms, a millisecond before the first-token deadline", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ pauseMs: 19_999 }, { call: SEARCH }])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    clock.advance(19_999)

    expect(await reply.ended).toBeUndefined()
    expect(reply.events.map((event) => event.type)).toEqual(["tool_call", "end"])
    expect(calls(db)).toMatchObject([{ outcome: "ok", errorCode: null, firstTokenMs: 19_999, totalMs: 19_999 }])
  })

  test("cuts a reply whose first call has not come by 20,000 ms, to the millisecond", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.replyAlways([{ pauseMs: HOUR }, { call: SEARCH }])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    clock.advance(19_999)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)
    await clock.turn()

    expect(justBefore).toEqual([])
    expect(calls(db)).toMatchObject([
      { role: "answer.deep", outcome: "timeout", errorCode: "first_token", firstTokenMs: null, totalMs: 20_000 }
    ])
    // Nothing had been handed on, so the call is tried once more, and ends the same way.
    await elapse(clock, FIRST_RETRY_MS + 20_000)
    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "timeout" })
    expect(reply.events).toEqual([])
    expect(outcomes(db)).toEqual([
      ["timeout", "first_token"],
      ["timeout", "first_token"]
    ])
  })

  test("counts the silence from the last call: a call 9,999 ms after a piece of text, and an end 9,999 ms after the call, is no stall", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["Let me look.", { pauseMs: 9_999 }, { call: SEARCH }, { pauseMs: 9_999 }, { end: {} }])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    clock.advance(9_999)
    await clock.turn()
    clock.advance(9_999)

    expect(await reply.ended).toBeUndefined()
    expect(reply.events.map((event) => event.type)).toEqual(["text", "tool_call", "end"])
    expect(calls(db)).toMatchObject([{ outcome: "ok", errorCode: null, firstTokenMs: 0, totalMs: 19_998 }])
  })

  test("ends the silence of empty pieces at a call, as at a piece of text: an end 9,999 ms after the call is no stall", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply(["Let me look.", { pauseMs: 6_000 }, "", { pauseMs: 3_000 }, { call: SEARCH }, { pauseMs: 9_999 }, { end: {} }])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    clock.advance(6_000)
    await clock.turn()
    clock.advance(3_000)
    await clock.turn()
    clock.advance(9_999)

    expect(await reply.ended).toBeUndefined()
    expect(reply.events.map((event) => event.type)).toEqual(["text", "tool_call", "end"])
    expect(calls(db)).toMatchObject([{ outcome: "ok", errorCode: null, firstTokenMs: 0, totalMs: 18_999 }])
  })

  test("ends a reply as stalled 10,000 ms after its last call, to the millisecond", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.reply([{ call: SEARCH }, { pauseMs: HOUR }, "late"])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    clock.advance(9_999)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)

    expect(await reply.ended).toMatchObject({ provider: "openai", failure: "stalled" })
    expect(justBefore).toEqual([])
    expect(reply.events).toEqual([{ type: "tool_call", call: SEARCH }])
    expect(calls(db)).toMatchObject([{ outcome: "stalled", errorCode: null, firstTokenMs: 0, totalMs: 10_000 }])
    expect(openai.requests).toHaveLength(1)
  })

  test("does not try a turn again once a call was handed on: a failure after it is the caller's", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const failed = new ProviderError("openai", "unavailable")
    openai.reply([{ call: SEARCH }, { fail: failed }]).reply(["never asked for"])

    const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await reply.ended).toBe(failed)
    expect(reply.events).toEqual([{ type: "tool_call", call: SEARCH }])
    expect(openai.requests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "unavailable"]])
  })

  test("runs two rounds of calls and an answer as three calls of the role, each sent with the rounds before it as they came back", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai
      .reply([{ pauseMs: 1_000 }, "Let me look.", { call: SEARCH }, { call: READ }, { end: { inputTokens: 900, outputTokens: 60 } }])
      .reply([{ pauseMs: 2_000 }, { call: { id: "call_3", name: "read", input: { excerpt: "E5" } } }])
      .reply([{ pauseMs: 500 }, "On Monday.", { end: { inputTokens: 1_600, outputTokens: 20 } }])
    const runTurn = async (request: RoleRequest, waitMs: number): Promise<LlmEvent[]> => {
      const reply = reading(runner.stream("answer.deep", request))
      await clock.turn()
      await elapse(clock, waitMs)
      expect(await reply.ended).toBeUndefined()
      return reply.events
    }

    const first = await runTurn({ ...WITH_TOOLS, cacheTurns: true }, 1_000)
    const roundOne = roundAfter(first, "Two rounds are left.")
    const second = await runTurn({ ...WITH_TOOLS, toolRounds: [roundOne], cacheTurns: true }, 2_000)
    const roundTwo = roundAfter(second, "One round is left.")
    const third = await runTurn({ ...WITH_TOOLS, toolRounds: [roundOne, roundTwo], cacheTurns: false }, 500)

    expect(openai.requests.map((request) => request.toolRounds)).toEqual([undefined, [roundOne], [roundOne, roundTwo]])
    expect(openai.requests[1]?.toolRounds?.[0]?.replay).toEqual(replayOf(first))
    expect(openai.requests[2]?.toolRounds?.[1]?.replay).toEqual(replayOf(second))
    expect(textOf(third)).toBe("On Monday.")
    expect(calls(db)).toMatchObject([
      { role: "answer.deep", outcome: "ok", firstTokenMs: 1_000, totalMs: 1_000 },
      { role: "answer.deep", outcome: "ok", firstTokenMs: 2_000, totalMs: 2_000 },
      { role: "answer.deep", outcome: "ok", firstTokenMs: 500, totalMs: 500 }
    ])
  })

  test("fails a turn with tools at once for a role Anthropic serves: a bad request, not tried again, metered as costing nothing, and no count against the role's breaker", async () => {
    const { runner, anthropic, clock, db } = openModelBench({ keys: ["anthropic"] })
    anthropic.replyAlways(["On Monday."])
    const sentAfterEach: number[] = []

    for (let turn = 0; turn < 3; turn += 1) {
      const reply = reading(runner.stream("answer.deep", WITH_TOOLS))
      await clock.turn()
      await elapse(clock, LONGEST_RETRY_MS)
      expect(await reply.ended).toMatchObject({ provider: "anthropic", failure: "bad_request" })
      sentAfterEach.push(anthropic.requests.length)
    }
    const answer = await eventsOf(runner.stream("answer.deep", ASK))

    expect(sentAfterEach).toEqual([1, 2, 3])
    expect(textOf(answer)).toBe("On Monday.")
    // The role's backup is a model on the same double: had the refusals counted, the breaker would have sent the answer there.
    expect(anthropic.requests.map((request) => request.model)).toEqual(Array<string>(4).fill("made-up-bilby-5-large"))
    const refused = {
      role: "answer.deep",
      provider: "anthropic",
      model: "made-up-bilby-5-large",
      costUsd: 0,
      firstTokenMs: null,
      totalMs: 0,
      outcome: "error",
      errorCode: "bad_request"
    }
    expect(calls(db)).toMatchObject([refused, refused, refused, { model: "made-up-bilby-5-large", outcome: "ok", errorCode: null }])
  })
})

describe("embedding", () => {
  const texts = (count: number): string[] => Array.from({ length: count }, (_, n) => `made-up text number ${n}`)

  test("sends at most 64 texts in a request, and gives a request 20 seconds", () => {
    expect(EMBED_BATCH).toBe(64)
    expect(EMBED_LIMIT_MS).toBe(20_000)
  })

  test("gives one vector for each text, in order, however many requests the texts took", async () => {
    const { runner, openai } = openModelBench()
    const many = texts(130)

    const vectors = await runner.embed(many, "document", { budget: "unprompted" })

    expect(vectors).toEqual(many.map((text) => hashEmbedding(text, 16)))
    expect(openai.embedRequests.map((request) => request.texts)).toEqual([many.slice(0, 64), many.slice(64, 128), many.slice(128)])
  })

  test.each([
    [0, []],
    [1, [1]],
    [64, [64]],
    [65, [64, 1]],
    [128, [64, 64]]
  ])("sends %i texts as requests of %j", async (count, sizes) => {
    const { runner, openai } = openModelBench()

    expect(await runner.embed(texts(count), "document", { budget: "unprompted" })).toHaveLength(count)
    expect(openai.embedRequests.map((request) => request.texts.length)).toEqual(sizes)
  })

  test("asks the embedding model in use for vectors of its length, for the purpose the caller names", async () => {
    const { runner, openai, settings } = openModelBench()
    const ask = { model: "made-up-numbat-embedding", dimensions: 16, texts: ["Who owns billing?"], purpose: "query" }
    const store = { model: "made-up-other-embedding", dimensions: 32, texts: ["Theo owns billing."], purpose: "document" }

    await runner.embed(["Who owns billing?"], "query", { budget: "asked" })
    settings["models.embedding"] = { provider: "openai", model: "made-up-other-embedding", dimensions: 32 }
    const [vector] = await runner.embed(["Theo owns billing."], "document", { budget: "unprompted" })

    expect(openai.embedRequests).toEqual([
      { ...ask, signal: expect.any(AbortSignal) },
      { ...store, signal: expect.any(AbortSignal) }
    ])
    expect(vector).toHaveLength(32)
    expect(openai.embedRequests.map((request) => request.signal?.aborted)).toEqual([false, false])
  })

  test("ends a request that has not answered in 20 seconds, to the millisecond, and the provider's request with it", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.embedReply([{ pauseMs: HOUR }]).embedReply([{ pauseMs: HOUR }])

    const embedding = failureOf(runner.embed(texts(3), "document", { purposeRef: "batch-4", budget: "unprompted" }))
    await clock.turn()
    clock.advance(EMBED_LIMIT_MS - 1)
    await clock.turn()
    const justBefore = calls(db)
    clock.advance(1)
    await clock.turn()

    expect(justBefore).toEqual([])
    expect(calls(db)).toMatchObject([
      {
        role: "embed",
        outcome: "timeout",
        errorCode: "overall",
        totalMs: 20_000,
        inputTokens: 0,
        firstTokenMs: null,
        purposeRef: "batch-4"
      }
    ])
    expect(openai.embedRequests[0]?.signal?.aborted).toBe(true)
    // Like any request that failed for a while, it is tried once more, and its failure is the caller's when that ends the same.
    await elapse(clock, FIRST_RETRY_MS + EMBED_LIMIT_MS)
    const failure = await embedding
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "timeout" })
    expect(outcomes(db)).toEqual([
      ["timeout", "overall"],
      ["timeout", "overall"]
    ])
  })

  test("takes an answer that comes a millisecond before the limit, and leaves no timer behind", async () => {
    const clock = new TimerCountingClock()
    const { runner, openai, db } = openModelBench({ clock })
    openai.embedReply([{ pauseMs: EMBED_LIMIT_MS - 1 }])

    const embedding = runner.embed(texts(3), "document", { budget: "unprompted" })
    await clock.turn()
    clock.advance(EMBED_LIMIT_MS - 1)

    expect(await embedding).toHaveLength(3)
    expect(calls(db)).toMatchObject([{ outcome: "ok", totalMs: EMBED_LIMIT_MS - 1 }])
    expect(openai.embedRequests[0]?.signal?.aborted).toBe(false)
    expect(clock.pendingTimers).toBe(0)
  })

  test("is metered once for every request: the tokens sent, their cost, how long it took and what it was for", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.embedReply([{ pauseMs: 250 }])

    const embedding = runner.embed(texts(65), "document", { purposeRef: "batch-9", budget: "unprompted" })
    await clock.turn()
    await elapse(clock, 250)
    await embedding

    const row = {
      role: "embed",
      provider: "openai",
      model: "made-up-numbat-embedding",
      cachedTokens: 0,
      outputTokens: 0,
      firstTokenMs: null
    }
    expect(calls(db)).toEqual([
      // Five words to a text, each counted as a token, at a made-up dollar for every thousand.
      {
        ...row,
        inputTokens: 320,
        costUsd: 0.32,
        totalMs: 250,
        outcome: "ok",
        errorCode: null,
        at: "2026-12-04T09:00:00.000Z",
        purposeRef: "batch-9",
        budget: "unprompted"
      },
      {
        ...row,
        inputTokens: 5,
        costUsd: 0.005,
        totalMs: 0,
        outcome: "ok",
        errorCode: null,
        at: "2026-12-04T09:00:00.250Z",
        purposeRef: "batch-9",
        budget: "unprompted"
      }
    ])
  })

  test.each(BUDGET_CLASSES)("keeps who it was for on the row of each request, as its caller named it: %s", async (budget) => {
    const { runner, db } = openModelBench()

    await runner.embed(texts(65), "document", { budget })

    expect(calls(db).map((call) => [call.role, call.inputTokens, call.budget])).toEqual([
      ["embed", 320, budget],
      ["embed", 5, budget]
    ])
  })

  test("tries a request that failed once more, as a reply is tried again, and goes on with the texts that are left", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const many = texts(70)
    openai.embedReply([]).embedReply([{ fail: new ProviderError("openai", "rate_limited", 429, 1_000) }])

    const embedding = runner.embed(many, "document", { budget: "unprompted" })
    await clock.turn()
    clock.advance(999)
    await clock.turn()
    const requestsBefore = openai.embedRequests.length
    clock.advance(1)

    expect(await embedding).toEqual(many.map((text) => hashEmbedding(text, 16)))
    expect([requestsBefore, openai.embedRequests.length]).toEqual([2, 3])
    expect(outcomes(db)).toEqual([
      ["ok", null],
      ["error", "rate_limited"],
      ["ok", null]
    ])
  })

  test("makes one try when the caller asks for one: a request the provider may yet answer is not sent again", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const limited = new ProviderError("openai", "rate_limited", 429)
    openai.embedReply([{ fail: limited }]).embedReply([])

    const embedding = failureOf(runner.embed(texts(3), "query", { once: true, budget: "asked" }))
    await clock.turn()
    await elapse(clock, LONGEST_RETRY_MS)

    expect(await embedding).toBe(limited)
    expect(openai.embedRequests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "rate_limited"]])
  })

  test("makes a second try at the same request when the caller does not ask for one, once the wait is over", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.embedReply([{ fail: new ProviderError("openai", "rate_limited", 429) }]).embedReply([])

    const embedding = runner.embed(texts(3), "query", { budget: "asked" })
    await clock.turn()
    clock.advance(FIRST_RETRY_MS - 1)
    await clock.turn()
    const requestsBefore = openai.embedRequests.length
    clock.advance(1)

    expect(await embedding).toEqual(texts(3).map((text) => hashEmbedding(text, 16)))
    expect([requestsBefore, openai.embedRequests.length]).toEqual([1, 2])
    expect(outcomes(db)).toEqual([
      ["error", "rate_limited"],
      ["ok", null]
    ])
  })

  test.each<ProviderFailure>(["auth", "bad_request"])(
    "gives up on a request the provider failed as %s, and sends none of the texts that are left",
    async (failure) => {
      const { runner, openai, clock, db } = openModelBench()
      const failed = new ProviderError("openai", failure, 400)
      openai.embedReply([{ fail: failed }])

      const embedding = failureOf(runner.embed(texts(130), "document", { budget: "unprompted" }))
      await clock.turn()
      await elapse(clock, LONGEST_RETRY_MS)

      expect(await embedding).toBe(failed)
      expect(openai.embedRequests).toHaveLength(1)
      expect(outcomes(db)).toEqual([["error", failure]])
    }
  )

  test("gives up at once on a request whose provider asked for a longer wait than a retry waits, and hands that wait on", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const limited = new ProviderError("openai", "rate_limited", 429, 30_000)
    openai.embedReply([{ fail: limited }])

    const embedding = failureOf(runner.embed(texts(3), "document", { budget: "unprompted" }))
    await clock.turn()
    await elapse(clock, 60 * SECOND)

    expect(await embedding).toBe(limited)
    expect(openai.embedRequests).toHaveLength(1)
    expect(outcomes(db)).toEqual([["error", "rate_limited"]])
  })

  test("sends none of the texts that are left once the key is gone: the call fails as not configured", async () => {
    const { bench, sentWith } = benchThatNotesItsClients()
    const { runner, openai, clock, secrets } = bench
    openai.embedReply([{ pauseMs: SECOND }])

    const embedding = failureOf(runner.embed(texts(100), "document", { budget: "unprompted" }))
    await clock.turn()
    secrets.set("openai.apiKey", null)
    await elapse(clock, SECOND)

    expect(await embedding).toMatchObject({ code: "not_configured", details: { missing: ["openai.apiKey"] } })
    expect(openai.embedRequests.map((request) => request.texts.length)).toEqual([64])
    expect(sentWith).toEqual([{ apiKey: "made-up-openai-key", baseUrl: undefined }])
  })

  test("sends each request with the key and to the address the provider has by then: a retry, and the texts that are left", async () => {
    const { bench, sentWith } = benchThatNotesItsClients()
    const { runner, openai, clock, secrets, settings } = bench
    const many = texts(70)
    const before = { apiKey: "made-up-openai-key", baseUrl: undefined }
    const after = { apiKey: "made-up-openai-key-2", baseUrl: "https://proxy.example.test/v1" }
    openai.embedReply([{ fail: down() }])

    const embedding = runner.embed(many, "document", { budget: "unprompted" })
    await clock.turn()
    secrets.set("openai.apiKey", after.apiKey)
    settings["models.endpoints"] = { openai: after.baseUrl }
    await elapse(clock, FIRST_RETRY_MS)

    expect(await embedding).toEqual(many.map((text) => hashEmbedding(text, 16)))
    expect(openai.embedRequests.map((request) => [request.model, request.texts.length])).toEqual([
      ["made-up-numbat-embedding", 64],
      ["made-up-numbat-embedding", 64],
      ["made-up-numbat-embedding", 6]
    ])
    expect(sentWith).toEqual([before, after, after])
  })

  test("gives up on a request that failed twice", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const second = down()
    openai.embedReply([{ fail: down() }]).embedReply([{ fail: second }])

    const embedding = failureOf(runner.embed(texts(3), "document", { budget: "unprompted" }))
    await clock.turn()
    await elapse(clock, FIRST_RETRY_MS)

    expect(await embedding).toBe(second)
    expect(outcomes(db)).toEqual([
      ["error", "unavailable"],
      ["error", "unavailable"]
    ])
  })

  test("stops at once when its caller cancels it, and is kept as cancelled", async () => {
    const { runner, openai, clock, db } = openModelBench()
    const caller = new AbortController()
    openai.embedReply([{ pauseMs: 400 }])

    const embedding = failureOf(runner.embed(texts(130), "query", { signal: caller.signal, purposeRef: "answer-5", budget: "asked" }))
    await clock.turn()
    clock.advance(100)
    caller.abort()

    const failure = await embedding
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(calls(db)).toMatchObject([{ role: "embed", outcome: "cancelled", errorCode: null, totalMs: 100, purposeRef: "answer-5" }])
    expect(openai.embedRequests).toHaveLength(1)
    expect(openai.embedRequests[0]?.signal?.aborted).toBe(true)
  })

  test("stops at once even when the provider takes no notice of being cancelled", async () => {
    const { runner, openai, clock, db } = openModelBench({ client: deafToCancelling })
    const caller = new AbortController()
    openai.embedReply([{ pauseMs: 400 }])

    const embedding = failureOf(runner.embed(texts(3), "query", { signal: caller.signal, budget: "asked" }))
    await clock.turn()
    clock.advance(100)
    caller.abort()

    expect(await embedding).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(calls(db)).toMatchObject([{ role: "embed", outcome: "cancelled", totalMs: 100 }])
  })

  test("never reaches the provider when it was cancelled before it was made", async () => {
    const { runner, openai, db } = openModelBench()

    const failure = await failureOf(runner.embed(texts(3), "query", { signal: AbortSignal.abort(), budget: "asked" }))

    expect(failure).toMatchObject({ failure: "cancelled" })
    expect(openai.embedRequests).toEqual([])
    expect(outcomes(db)).toEqual([["cancelled", null]])
  })

  test("is not to be had while no provider with an embedding model has a key: no model is in use, and nothing is sent", async () => {
    const { runner, openai, anthropic, db } = openModelBench({ keys: ["anthropic"] })

    const failure = await failureOf(runner.embed(texts(3), "document", { budget: "unprompted" }))

    expect(runner.embedding()).toBeNull()
    expect(failure).toBeInstanceOf(RpcError)
    expect(failure).toMatchObject({ code: "not_configured" })
    expect([openai.embedRequests, anthropic.embedRequests, calls(db)]).toEqual([[], [], []])
  })

  test("says which model is in use, and how long its vectors are, as the keys and the settings stand at that moment", () => {
    const { runner, settings, secrets } = openModelBench()

    const asNew = runner.embedding()
    settings["models.embedding"] = { provider: "openai", model: "made-up-other-embedding", dimensions: 32 }
    const asSet = runner.embedding()
    secrets.set("openai.apiKey", null)

    expect(asNew).toEqual({ model: "made-up-numbat-embedding", dimensions: 16 })
    expect(asSet).toEqual({ model: "made-up-other-embedding", dimensions: 32 })
    expect(runner.embedding()).toBeNull()
  })

  test("fails by name when the catalog lists an embedding model for a provider whose adapter cannot embed", async () => {
    const { runner, db } = openModelBench({
      client: (double) => ({
        name: double.name,
        stream: (request) => double.stream(request),
        listModels: (signal) => double.listModels(signal)
      })
    })

    const failure = await failureOf(runner.embed(texts(3), "document", { budget: "unprompted" }))

    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ message: "the catalog lists an embedding model for openai, whose adapter cannot embed" })
    expect(calls(db)).toEqual([])
  })

  test("has no breaker: after any number of failed requests the next one is still sent", async () => {
    const { runner, openai, clock } = openModelBench()
    for (let n = 0; n < 8; n++) openai.embedReply([{ fail: down() }])

    for (let n = 0; n < 4; n++) {
      const embedding = failureOf(runner.embed(texts(1), "document", { budget: "unprompted" }))
      await clock.turn()
      await elapse(clock, LONGEST_RETRY_MS)
      await embedding
    }

    expect(await runner.embed(texts(1), "document", { budget: "unprompted" })).toHaveLength(1)
    expect(openai.embedRequests).toHaveLength(9)
  })
})

describe("the meter's row for an embedding call that did not end well", () => {
  test("has no cost when the call was sent and failed or ran out of time: what it cost cannot be told", async () => {
    const { runner, openai, clock, db } = openModelBench()
    openai.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])
    openai.embedReply([{ pauseMs: HOUR }])
    openai.embedReply([{ pauseMs: HOUR }])

    await failureOf(runner.embed(["the rollout starts on Monday"], "document", { budget: "unprompted" }))
    const slow = failureOf(runner.embed(["the rollout starts on Monday"], "document", { budget: "unprompted" }))
    await clock.turn()
    await elapse(clock, EMBED_LIMIT_MS + LONGEST_RETRY_MS + EMBED_LIMIT_MS)
    await slow

    expect(calls(db).map((call) => [call.outcome, call.errorCode, call.inputTokens, call.costUsd])).toEqual([
      ["error", "bad_request", 0, null],
      ["timeout", "overall", 0, null],
      ["timeout", "overall", 0, null]
    ])
  })

  test("holds a cost of nothing when the call was cancelled before it was sent", async () => {
    const { runner, openai, db } = openModelBench()

    await failureOf(runner.embed(["the rollout starts on Monday"], "document", { signal: AbortSignal.abort(), budget: "unprompted" }))

    expect(openai.embedRequests).toEqual([])
    expect(calls(db).map((call) => [call.outcome, call.inputTokens, call.costUsd])).toEqual([["cancelled", 0, 0]])
  })

  test("holds who the call was for, when it failed and when it was cancelled before it was sent", async () => {
    const { runner, openai, db } = openModelBench()
    openai.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])

    await failureOf(runner.embed(["the rollout starts on Monday"], "query", { budget: "asked" }))
    await failureOf(runner.embed(["the rollout starts on Monday"], "document", { budget: "unprompted", signal: AbortSignal.abort() }))

    expect(calls(db).map((call) => [call.outcome, call.errorCode, call.budget])).toEqual([
      ["error", "bad_request", "asked"],
      ["cancelled", null, "unprompted"]
    ])
  })
})

describe("a catalog that names no backups", () => {
  test.each<[string, ModelCatalog["openai"]["backups"]]>([
    ["at all", undefined],
    ["for any role", {}]
  ])("%s leaves every open breaker to fail fast", async (_label, backups) => {
    const bare: ModelCatalog = { openai: { ...CATALOG.openai, backups }, anthropic: { ...CATALOG.anthropic, backups } }
    const bench = openModelBench({ catalog: bare })
    await breakThrice(bench, "answer.fast")

    expect(await failureOf(eventsOf(bench.runner.stream("answer.fast", ASK)))).toMatchObject({ failure: "unavailable" })
    expect(bench.openai.requests).toHaveLength(3)
  })
})
