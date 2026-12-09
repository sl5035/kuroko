import { describe, expect, test } from "vitest"
import { ProviderError, type EmbedRequest, type LlmEvent, type LlmRequest } from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { confirming, FakeClock, hashEmbedding, isLineCheck, ScriptedLlm, UnscriptedCallError } from "../../src/testing/index"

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
/** The segments of three made-up excerpts as a check is sent them: each excerpt opens with its label line. */
const SEGMENTS = [
  "<evidence>",
  "[E1] source: linear · title: ENG-101 Migrate billing to the new ledger service · date: 2026-11-03 · visibility: public",
  "[E1.1] Migrate billing to the new ledger service",
  "[E1.2] Status: In Review · Assignee: Theo Brandt",
  "",
  "[E2] source: slack · title: #billing-migration, 2026-10-10 09:00 · date: 2026-10-10 · visibility: public",
  "[E2.1] Jonas Reiter (2026-10-10 09:00): Maya Okafor is leading it.",
  "",
  "[E3] source: gdrive · title: Billing migration design · date: 2026-10-10 · visibility: public",
  "[E3.1] Dual-write runs for two weeks before the cutover.",
  "</evidence>"
].join("\n")
/** A request as the check of a line makes one: what tells it from every other is the name of the schema its reply is asked under. */
const CHECK: LlmRequest = {
  ...ASK,
  model: "made-up-quoll-mini",
  effort: "none",
  cachedContext: SEGMENTS,
  messages: [{ role: "user", text: "Question: Who owns the billing migration now?\nLine: Theo Brandt owns it.\nCites: E1, E3" }],
  jsonSchema: { name: "line_check", schema: { type: "object" } }
}
const NOT_STATED = '{"support":[],"against":[],"verdict":"NOT_STATED"}'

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

/** The text of a reply, read to its end. */
async function textOf(reply: AsyncIterable<LlmEvent>): Promise<string> {
  const events = await eventsOf(reply)
  return events.map((event) => (event.type === "text" ? event.text : "")).join("")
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

describe("ScriptedLlm, asked to check a line", () => {
  test("answers a check that nothing was scripted for as not stated, pointing at nothing, then a plain end event", async () => {
    const { llm } = setup()

    expect(await eventsOf(llm.stream(CHECK))).toEqual([{ type: "text", text: NOT_STATED }, PLAIN_END])
  })

  test("gives one check the reply scripted for a check, the first that has none: the check after it is not stated again", async () => {
    const { llm } = setup()
    llm.checkReply(["supported, ", "once"])

    const first = await eventsOf(llm.stream(CHECK))
    const second = await textOf(llm.stream(CHECK))

    expect(first).toEqual([{ type: "text", text: "supported, " }, { type: "text", text: "once" }, PLAIN_END])
    expect(second).toBe(NOT_STATED)
  })

  test("gives every check that has no reply of its own the reply scripted for all checks, which may be made from the request", async () => {
    const { llm } = setup()
    llm.checkReplyAlways((request) => [`asked of ${request.model}`])
    llm.checkReply(["just once"])

    const texts = []
    for (const model of ["made-up-quoll-mini", "made-up-potoroo-5", "made-up-quoll-mini"]) {
      texts.push(await textOf(llm.stream({ ...CHECK, model })))
    }

    expect(texts).toEqual(["just once", "asked of made-up-potoroo-5", "asked of made-up-quoll-mini"])
  })

  test.each<[string, LlmRequest[], string[]]>([
    ["the check is made first", [CHECK, ASK], ["V", "A"]],
    ["the other call is made first", [ASK, CHECK], ["A", "V"]]
  ])("hands no reply across from a check to another call, or back, when %s", async (_order, requests, replies) => {
    const { llm } = setup()
    llm.reply(["A"]).checkReply(["V"])

    const texts = []
    for (const request of requests) texts.push(await textOf(llm.stream(request)))
    const secondOtherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect(texts).toEqual(replies)
    expect(secondOtherCall).toBeInstanceOf(UnscriptedCallError)
    expect(secondOtherCall).toMatchObject({ message: "no reply is scripted for call 3 to stream" })
  })

  test("gives a check no reply that was scripted for every call: with none of its own it is not stated", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."])

    expect([await textOf(llm.stream(CHECK)), await textOf(llm.stream(ASK))]).toEqual([NOT_STATED, "On Monday."])
  })

  test("gives no other call the reply that was scripted for every check: with none of its own it fails as unscripted", async () => {
    const { llm } = setup()
    llm.checkReplyAlways(["V"])

    const otherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect(otherCall).toBeInstanceOf(UnscriptedCallError)
    expect(await textOf(llm.stream(CHECK))).toBe("V")
  })

  test("keeps the requests of both kinds in the order they came, and the checks among them are told by isLineCheck", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."])
    const another: LlmRequest = { ...CHECK, model: "made-up-potoroo-5" }

    for (const request of [ASK, CHECK, ASK, another]) await eventsOf(llm.stream(request))

    expect(llm.requests).toEqual([ASK, CHECK, ASK, another])
    expect(llm.requests.filter(isLineCheck)).toEqual([CHECK, another])
  })
})

describe("isLineCheck", () => {
  test("is true of a request that asks for its reply under the schema named line_check, and of no other", () => {
    expect(isLineCheck({ jsonSchema: { name: "line_check", schema: {} } })).toBe(true)
    expect(isLineCheck({})).toBe(false)
    expect(isLineCheck({ jsonSchema: { name: "made_up", schema: {} } })).toBe(false)
    expect(isLineCheck(ASK)).toBe(false)
  })
})

describe("confirming", () => {
  /** A check whose message is this one, over the segments or over those given. */
  const checkOf = (message: string, cachedContext = SEGMENTS): LlmRequest => ({
    ...CHECK,
    cachedContext,
    messages: [{ role: "user", text: message }]
  })
  const supportedBy = (support: string[]): string => JSON.stringify({ support, against: [], verdict: "SUPPORTED" })

  test("calls the line supported by every segment of the excerpts it cites, and by none of an excerpt it does not cite", () => {
    expect(confirming(CHECK)).toEqual(['{"support":["E1.1","E1.2","E3.1"],"against":[],"verdict":"SUPPORTED"}'])
  })

  test("points at nothing when the message has no line that says what is cited", () => {
    const uncited = checkOf("Question: Who owns the billing migration now?\nLine: Theo Brandt owns it.")

    expect(confirming(uncited)).toEqual([supportedBy([])])
  })

  test("takes an id only where it opens a line: one that stands inside a segment's text is none", () => {
    const segments = SEGMENTS.replace("[E3.1] Dual-write runs", "[E3.1] As [E3.7] has it, dual-write runs")

    expect(confirming(checkOf("Question: How long is the dual-write?\nLine: Two weeks.\nCites: E3", segments))).toEqual([
      supportedBy(["E3.1"])
    ])
  })

  test("is a reply to script every check with: each check then confirms the line it is asked about", async () => {
    const { llm } = setup()
    llm.checkReplyAlways(confirming)

    const first = await textOf(llm.stream(checkOf("Question: Who leads it?\nLine: Maya Okafor is leading it.\nCites: E2")))
    const second = await textOf(llm.stream(checkOf("Question: How long is the dual-write?\nLine: Two weeks.\nCites: E3")))

    expect([first, second]).toEqual([supportedBy(["E2.1"]), supportedBy(["E3.1"])])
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
