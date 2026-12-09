import { describe, expect, test } from "vitest"
import { ProviderError, type EmbedRequest, type LlmEvent, type LlmRequest } from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { FakeClock, hashEmbedding, ScriptedLlm, UnscriptedCallError } from "../../src/testing/index"

const ASK: LlmRequest = {
  model: "made-up-wombat-2",
  system: "Answer from the evidence alone.",
  messages: [{ role: "user", text: "When does the rollout start?" }],
  effort: "low",
  maxOutputTokens: 300
}
const EMBED: EmbedRequest = {
  model: "made-up-numbat-embedding",
  dimensions: 16,
  texts: ["The rollout starts on Monday."],
  purpose: "query"
}
const PLAIN_END: LlmEvent = {
  type: "end",
  usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  stop: "complete"
}

function setup(): { clock: FakeClock; llm: ScriptedLlm } {
  const clock = new FakeClock()
  return { clock, llm: new ScriptedLlm({ clock }) }
}

/** A reply as it is being read: the events so far, and `ended`, which resolves to what cut the reply short or to undefined. */
function reading(reply: AsyncIterable<LlmEvent>): { events: LlmEvent[]; ended: Promise<unknown> } {
  const events: LlmEvent[] = []
  const read = async (): Promise<void> => {
    for await (const event of reply) events.push(event)
  }
  return {
    events,
    ended: read().then(
      () => undefined,
      (err: unknown) => err
    )
  }
}

async function eventsOf(reply: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const { events, ended } = reading(reply)
  const failure = await ended
  if (failure !== undefined) throw failure
  return events
}

function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("ScriptedLlm", () => {
  test("is named OpenAI's unless it is given another provider's name", () => {
    const clock = new FakeClock()

    expect(new ScriptedLlm({ clock }).name).toBe("openai")
    expect(new ScriptedLlm({ clock, name: "anthropic" }).name).toBe("anthropic")
  })

  test("streams a scripted text in the pieces it was given, then a plain end event", async () => {
    const { llm } = setup()
    llm.reply(["The rollout ", "starts ", "on Monday."])

    expect(await eventsOf(llm.stream(ASK))).toEqual([
      { type: "text", text: "The rollout " },
      { type: "text", text: "starts " },
      { type: "text", text: "on Monday." },
      PLAIN_END
    ])
  })

  test("makes a reply from the request when the script is a function of it", async () => {
    const { llm } = setup()
    llm.reply((request) => [`${request.model} was asked: `, request.messages.map((message) => message.text).join(" / ")])

    const events = await eventsOf(llm.stream(ASK))

    expect(events.slice(0, 2)).toEqual([
      { type: "text", text: "made-up-wombat-2 was asked: " },
      { type: "text", text: "When does the rollout start?" }
    ])
  })

  test("gives each call the next reply of the script, in the order the calls were made and not the order they were read in", async () => {
    const { llm } = setup()
    llm.reply(["first"]).reply(["second"]).reply(["third"])

    const [first, second, third] = [llm.stream(ASK), llm.stream(ASK), llm.stream(ASK)]

    expect(await eventsOf(third)).toEqual([{ type: "text", text: "third" }, PLAIN_END])
    expect(await eventsOf(first)).toEqual([{ type: "text", text: "first" }, PLAIN_END])
    expect(await eventsOf(second)).toEqual([{ type: "text", text: "second" }, PLAIN_END])
  })

  test("fails a call no reply was scripted for when its reply is read, naming the call's place and nothing it asked", async () => {
    const { llm } = setup()
    llm.reply(["only this"])
    await eventsOf(llm.stream(ASK))

    const failure = await failureOf(eventsOf(llm.stream(ASK)))

    expect(failure).toBeInstanceOf(UnscriptedCallError)
    expect(failure).toBeInstanceOf(KurokoError)
    expect(failure).toMatchObject({ name: "UnscriptedCallError", message: "no reply is scripted for call 2 to stream" })
  })

  test("gives every call that has no reply of its own the reply scripted for all", async () => {
    const { llm } = setup()
    llm.replyAlways((request) => [`to ${request.model}`])
    llm.reply(["just once"])

    const texts = []
    for (const model of ["made-up-wombat-2", "made-up-quoll-mini", "made-up-bilby-5"]) {
      texts.push((await eventsOf(llm.stream({ ...ASK, model })))[0])
    }

    expect(texts).toEqual([
      { type: "text", text: "just once" },
      { type: "text", text: "to made-up-quoll-mini" },
      { type: "text", text: "to made-up-bilby-5" }
    ])
  })

  test("fails with the scripted failure, after the pieces that stand before it", async () => {
    const { llm } = setup()
    const limited = new ProviderError("openai", "rate_limited", 429, 2_000)
    llm.reply(["The rollout ", { fail: limited }, "never said"])

    const reply = reading(llm.stream(ASK))

    expect(await reply.ended).toBe(limited)
    expect(reply.events).toEqual([{ type: "text", text: "The rollout " }])
  })

  test("holds a reply at a pause until the test has moved the clock past it, and not a millisecond sooner", async () => {
    const { clock, llm } = setup()
    llm.reply(["The rollout ", { pauseMs: 3_000 }, "starts on Monday."])

    const reply = reading(llm.stream(ASK))
    await clock.turn()
    const beforeThePause = reply.events.length
    clock.advance(2_999)
    await clock.turn()
    const duringThePause = reply.events.length
    clock.advance(1)

    expect(await reply.ended).toBeUndefined()
    expect([beforeThePause, duringThePause, reply.events.length]).toEqual([1, 1, 3])
  })

  test("ends a call with no count when its end event is scripted as uncounted, as a provider's own can come", async () => {
    const { llm } = setup()
    llm.reply(["Theo Bra", { end: { uncounted: true, stop: "length" } }])
    llm.reply([{ end: { uncounted: true } }])

    expect(await eventsOf(llm.stream(ASK))).toEqual([
      { type: "text", text: "Theo Bra" },
      { type: "end", usage: null, stop: "length" }
    ])
    expect(await eventsOf(llm.stream(ASK))).toEqual([{ type: "end", usage: null, stop: "complete" }])
  })

  test("ends a call with the end event it was scripted, and what that reports", async () => {
    const { llm } = setup()
    llm.reply(["Theo.", { end: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 2 } }])
    llm.reply([{ end: { stop: "length" } }])
    llm.reply(["Theo Bra", { end: { outputTokens: 4, stop: "length" } }, "never said"])

    expect((await eventsOf(llm.stream(ASK))).at(-1)).toEqual({
      type: "end",
      usage: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 2 },
      stop: "complete"
    })
    expect(await eventsOf(llm.stream(ASK))).toEqual([{ type: "end", usage: PLAIN_END.usage, stop: "length" }])
    expect(await eventsOf(llm.stream(ASK))).toEqual([
      { type: "text", text: "Theo Bra" },
      { type: "end", usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 4 }, stop: "length" }
    ])
  })

  test("closes a reply that is cut off without an end event, as a lost connection can", async () => {
    const { llm } = setup()
    llm.reply(["The rollout ", { cutOff: true }, "never said"])

    expect(await eventsOf(llm.stream(ASK))).toEqual([{ type: "text", text: "The rollout " }])
  })

  test("keeps every request it was sent, in order, the unscripted ones too", async () => {
    const { llm } = setup()
    const signal = new AbortController().signal
    const second: LlmRequest = { ...ASK, model: "made-up-quoll-mini", signal }
    llm.reply(["On Monday."])

    await eventsOf(llm.stream(ASK))
    await failureOf(eventsOf(llm.stream(second)))

    expect(llm.requests).toEqual([ASK, second])
    expect(llm.requests[1]).toBe(second)
    expect(llm.embedRequests).toEqual([])
  })

  test("ends a call that is cancelled during a pause at once, as a provider's own failure of that kind", async () => {
    const { clock, llm } = setup()
    const caller = new AbortController()
    llm.reply(["The rollout ", { pauseMs: 3_000 }, "starts on Monday."])

    const reply = reading(llm.stream({ ...ASK, signal: caller.signal }))
    await clock.turn()
    caller.abort()
    const failure = await reply.ended

    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(reply.events).toEqual([{ type: "text", text: "The rollout " }])
  })

  test("says nothing at all to a call that was cancelled before it was read", async () => {
    const { llm } = setup()
    llm.reply(["never said"])

    const reply = reading(llm.stream({ ...ASK, signal: AbortSignal.abort() }))

    expect(await reply.ended).toMatchObject({ failure: "cancelled" })
    expect(reply.events).toEqual([])
    expect(llm.requests).toHaveLength(1)
  })
})

describe("ScriptedLlm, embedding", () => {
  test("answers with the vectors a HashEmbedder gives, and keeps the request", async () => {
    const { llm } = setup()
    const texts = ["The rollout starts on Monday.", "Theo owns billing."]

    const embedded = await llm.embed({ ...EMBED, texts })

    expect(embedded).toEqual({ vectors: texts.map((text) => hashEmbedding(text, 16)), inputTokens: 8 })
    expect(llm.embedRequests).toEqual([{ ...EMBED, texts }])
    expect(llm.requests).toEqual([])
  })

  test("fails one call with a scripted failure, and answers the next", async () => {
    const { llm } = setup()
    const down = new ProviderError("openai", "unavailable", 503)
    llm.embedReply([{ fail: down }])

    expect(await failureOf(llm.embed(EMBED))).toBe(down)
    expect(await llm.embed(EMBED)).toMatchObject({ inputTokens: 5 })
    expect(llm.embedRequests).toHaveLength(2)
  })

  test("answers one call with vectors of the length scripted for it in place of the one asked for, and the next as asked", async () => {
    const { llm } = setup()
    const texts = ["The rollout starts on Monday.", "Theo owns billing."]
    llm.embedReply([{ dimensions: 8 }])

    const embedded = await llm.embed({ ...EMBED, texts })

    expect(embedded).toEqual({ vectors: texts.map((text) => hashEmbedding(text, 8)), inputTokens: 8 })
    expect((await llm.embed(EMBED)).vectors.map((vector) => vector.length)).toEqual([16])
    expect(llm.embedRequests.map(({ dimensions }) => dimensions)).toEqual([16, 16])
  })

  test("holds a call at a pause until the test has moved the clock past it", async () => {
    const { clock, llm } = setup()
    llm.embedReply([{ pauseMs: 400 }])
    let answered = false

    const embedding = llm.embed(EMBED).then(() => {
      answered = true
    })
    await clock.turn()
    clock.advance(399)
    await clock.turn()
    const duringThePause = answered
    clock.advance(1)
    await embedding

    expect([duringThePause, answered]).toEqual([false, true])
  })

  test("ends a call that is cancelled during a pause at once, and one that was cancelled before it began", async () => {
    const { clock, llm } = setup()
    const caller = new AbortController()
    llm.embedReply([{ pauseMs: 400 }])

    const embedding = failureOf(llm.embed({ ...EMBED, signal: caller.signal }))
    await clock.turn()
    caller.abort()

    expect(await embedding).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(await failureOf(llm.embed({ ...EMBED, signal: caller.signal }))).toMatchObject({ failure: "cancelled" })
  })
})
