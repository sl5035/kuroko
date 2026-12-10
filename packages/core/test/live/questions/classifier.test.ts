import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { classify, type ClassifierResult } from "../../../src/live/questions/classifier"
import { TRIGGER_PROMPT, triggerMessage, type TriggerMessageParts } from "../../../src/live/questions/prompt"
import { ProviderError } from "../../../src/models/types"
import type { ReplyStep } from "../../../src/testing/index"
import { calls, elapse, openModelBench, outcomes, type ModelBench } from "../../models/support"

/** A line of the other side, with the two lines said before it. */
const PARTS: TriggerMessageParts = {
  heard: "Who is reviewing the tide table importer?",
  before: [
    { channel: "system", text: "Morning, everyone." },
    { channel: "microphone", text: "Morning! I pushed the importer last night." }
  ]
}
const CANDIDATE = "candidate-tide-1"

/** A reply as the model is asked to write it. */
function reply(verdict: string, kind: string): string {
  return JSON.stringify({ verdict, kind })
}

/** Puts the made-up line to the bench's classifier, under the candidate's id and a signal that nobody aborts unless given. */
function classifyOn(bench: ModelBench, signal = new AbortController().signal): Promise<ClassifierResult> {
  return classify(bench.runner, bench.clock, PARTS, { signal, purposeRef: CANDIDATE })
}

/** Whether a promise has settled, read whenever the test asks. */
function watched(promise: Promise<unknown>): () => boolean {
  let settled = false
  void promise.then(
    () => (settled = true),
    () => (settled = true)
  )
  return () => settled
}

describe("classify", () => {
  test("asks the classify role once, with the instructions, the message, the schema, a cap of 64 tokens and the signal, under the candidate's id", async () => {
    const bench = openModelBench()
    bench.openai.reply([reply("ask", "owner")])
    const caller = new AbortController()

    await classifyOn(bench, caller.signal)

    const [request] = bench.openai.requests
    expect(bench.openai.requests).toHaveLength(1)
    expect(request).toEqual({
      model: "made-up-quoll-mini",
      effort: "none",
      system: TRIGGER_PROMPT.instructions,
      messages: [{ role: "user", text: triggerMessage(PARTS) }],
      maxOutputTokens: 64,
      jsonSchema: TRIGGER_PROMPT.schema,
      signal: expect.any(AbortSignal)
    })
    expect(request).not.toHaveProperty("cachedContext")
    expect(calls(bench.db)).toMatchObject([
      { role: "classify", model: "made-up-quoll-mini", outcome: "ok", purposeRef: CANDIDATE, budget: "unprompted" }
    ])
    // The provider's request ends with the caller's signal.
    const endedBefore = request?.signal?.aborted
    caller.abort()
    expect([endedBefore, request?.signal?.aborted]).toEqual([false, true])
  })

  test("leaves the effort to the model that serves the role", async () => {
    const bench = openModelBench()
    bench.settings["models.roles"].classify = { provider: "openai", model: "made-up-quoll-mini", effort: "low" }
    bench.openai.reply([reply("ask", "owner")])

    await classifyOn(bench)

    expect(bench.openai.requests.map(({ effort }) => effort)).toEqual(["low"])
  })

  test("has put its request to the provider by the time it returns, so that what its caller does next comes out of the role's 2,500 ms", async () => {
    const bench = openModelBench()
    bench.openai.reply([reply("ask", "owner")])

    const result = classifyOn(bench)
    const requestsOnReturn = bench.openai.requests.length

    expect(requestsOnReturn).toBe(1)
    expect(await result).toMatchObject({ outcome: "judged" })
  })

  test.each(["owner", "status", "date", "decision", "location", "quantity", "other"])("takes an ask for %s with its kind", async (kind) => {
    const bench = openModelBench()
    bench.openai.reply([reply("ask", kind)])

    expect(await classifyOn(bench)).toEqual({ outcome: "judged", verdict: "ask", kind, tookMs: 0 })
  })

  test.each([
    ["no", "other"],
    ["unfinished", "other"],
    ["no", "owner"],
    ["unfinished", "date"]
  ])("takes %s without a kind, when it comes with %s", async (verdict, kind) => {
    const bench = openModelBench()
    bench.openai.reply([reply(verdict, kind)])

    expect(await classifyOn(bench)).toEqual({ outcome: "judged", verdict, kind: null, tookMs: 0 })
  })

  test("takes a reply whose text comes at 2,499 ms", async () => {
    const bench = openModelBench()
    bench.openai.reply([{ pauseMs: 2_499 }, reply("ask", "owner")])

    const result = classifyOn(bench)
    bench.clock.advance(2_499)

    expect(await result).toEqual({ outcome: "judged", verdict: "ask", kind: "owner", tookMs: 2_499 })
  })

  test("calls late a reply that has not come by 2,500 ms, to the millisecond, and does not ask again", async () => {
    const bench = openModelBench()
    bench.openai.replyAlways([{ pauseMs: 2_500 }, reply("ask", "owner")])

    const result = classifyOn(bench)
    const settled = watched(result)
    bench.clock.advance(2_499)
    await bench.clock.turn()
    const settledAt2499 = settled()
    bench.clock.advance(1)
    await bench.clock.turn()
    await elapse(bench.clock, 10_000)

    expect(settledAt2499).toBe(false)
    expect(await result).toEqual({ outcome: "late", failure: "timeout", tookMs: 2_500 })
    expect(bench.openai.requests).toHaveLength(1)
    expect(outcomes(bench.db)).toEqual([["timeout", "overall"]])
  })

  test.each<[string, ReplyStep[]]>([
    ["a reply that is no JSON", ["It asks who reviews the importer."]],
    ["a reply with another verdict", [reply("maybe", "owner")]],
    ["a reply with another kind", [reply("ask", "person")]],
    ["a reply with a member too many", [JSON.stringify({ verdict: "ask", kind: "owner", why: "it names a reviewer" })]],
    ["a reply with a member too few", [JSON.stringify({ verdict: "no" })]],
    ["a reply cut off by its length, though what came of it reads as a whole verdict", [reply("ask", "owner"), { end: { stop: "length" } }]]
  ])("calls failed, as unreadable, %s", async (_what, steps) => {
    const bench = openModelBench()
    bench.openai.reply(steps)

    expect(await classifyOn(bench)).toEqual({ outcome: "failed", failure: "unreadable", tookMs: 0 })
    expect(bench.openai.requests).toHaveLength(1)
  })

  test.each<[string, ProviderError]>([
    ["a call its provider refused", new ProviderError("openai", "refused", 400)],
    [
      "a call its provider could not serve, which the runner would try again were it not sent once",
      new ProviderError("openai", "unavailable", 503)
    ],
    ["a call its provider calls cancelled while the caller's signal stands", new ProviderError("openai", "cancelled")]
  ])("calls failed, by the provider's own failure, %s, and does not ask again", async (_what, error) => {
    const bench = openModelBench()
    bench.openai.reply([{ fail: error }]).replyAlways([reply("ask", "owner")])

    const result = classifyOn(bench)
    await bench.clock.turn()
    await elapse(bench.clock, 2_500)

    expect(await result).toEqual({ outcome: "failed", failure: error.failure, tookMs: 0 })
    expect(bench.openai.requests).toHaveLength(1)
  })

  test.each<[string, (bench: ModelBench) => void]>([
    ["no provider holds a key", () => {}],
    [
      "the role is set to a provider that holds none",
      (bench) => (bench.settings["models.roles"].classify = { provider: "anthropic", model: "made-up-potoroo-5", effort: "none" })
    ]
  ])("calls failed, as not configured, a role no key serves, and sends nothing: here %s", async (_how, arrange) => {
    const bench = openModelBench({ keys: [] })
    arrange(bench)
    bench.openai.replyAlways([reply("ask", "owner")])
    bench.anthropic.replyAlways([reply("ask", "owner")])

    expect(await classifyOn(bench)).toEqual({ outcome: "failed", failure: "not_configured", tookMs: 0 })
    expect([bench.openai.requests, bench.anthropic.requests, calls(bench.db)]).toEqual([[], [], []])
  })

  test("is cancelled with its signal before the reply begins, and reaches no provider", async () => {
    const bench = openModelBench()
    bench.openai.replyAlways([reply("ask", "owner")])
    const caller = new AbortController()
    caller.abort()

    expect(await classifyOn(bench, caller.signal)).toEqual({ outcome: "cancelled", tookMs: 0 })
    expect(bench.openai.requests).toEqual([])
    expect(outcomes(bench.db)).toEqual([["cancelled", null]])
  })

  test("is cancelled with its signal while it waits for the reply", async () => {
    const bench = openModelBench()
    bench.openai.reply([{ pauseMs: 2_000 }, reply("ask", "owner")])
    const caller = new AbortController()

    const result = classifyOn(bench, caller.signal)
    bench.clock.advance(1_000)
    await bench.clock.turn()
    caller.abort()

    expect(await result).toEqual({ outcome: "cancelled", tookMs: 1_000 })
    expect(bench.openai.requests).toHaveLength(1)
    expect(outcomes(bench.db)).toEqual([["cancelled", null]])
  })

  test.each<[string, Error]>([
    ["a fault that is no provider's", new TypeError("made-up fault")],
    ["a refusal of the core's that is not of a missing key", new RpcError("internal", "made-up refusal")]
  ])("throws %s as it came", async (_what, error) => {
    const bench = openModelBench()
    bench.openai.reply([{ fail: error }])

    await expect(classifyOn(bench)).rejects.toBe(error)
  })
})

describe("classify and the breaker of the classify role", () => {
  test("opens the role's breaker after three late replies in a row, and the fourth is turned away with no request", async () => {
    const bench = openModelBench()
    bench.openai.replyAlways([{ pauseMs: 2_500 }, reply("ask", "owner")])
    const late: ClassifierResult[] = []

    for (let call = 1; call <= 3; call += 1) {
      const result = classifyOn(bench)
      bench.clock.advance(2_499)
      await bench.clock.turn()
      bench.clock.advance(1)
      late.push(await result)
    }
    const fourth = await classifyOn(bench)

    expect(late).toEqual(Array.from({ length: 3 }, () => ({ outcome: "late", failure: "timeout", tookMs: 2_500 })))
    expect(fourth).toEqual({ outcome: "failed", failure: "unavailable", tookMs: 0 })
    expect(bench.openai.requests).toHaveLength(3)
    expect(outcomes(bench.db)).toEqual([
      ["timeout", "overall"],
      ["timeout", "overall"],
      ["timeout", "overall"],
      ["error", "breaker_open"]
    ])
  })

  test("says nothing to the breaker of a call its caller cancels: after three, a fourth is asked", async () => {
    const bench = openModelBench()
    bench.openai
      .reply([{ pauseMs: 2_000 }])
      .reply([{ pauseMs: 2_000 }])
      .reply([{ pauseMs: 2_000 }])
      .reply([reply("ask", "owner")])
    const cancelled: ClassifierResult[] = []

    for (let call = 1; call <= 3; call += 1) {
      const caller = new AbortController()
      const result = classifyOn(bench, caller.signal)
      bench.clock.advance(1_000)
      await bench.clock.turn()
      caller.abort()
      cancelled.push(await result)
    }
    const fourth = await classifyOn(bench)

    expect(cancelled.map(({ outcome }) => outcome)).toEqual(["cancelled", "cancelled", "cancelled"])
    expect(fourth).toEqual({ outcome: "judged", verdict: "ask", kind: "owner", tookMs: 0 })
    expect(bench.openai.requests).toHaveLength(4)
  })
})
