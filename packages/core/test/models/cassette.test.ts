import { describe, expect, test } from "vitest"
import { CassetteError, recording, replaying, requestKey } from "../../src/models/cassette"
import { ProviderError, type EmbedRequest, type LlmEvent, type LlmRequest } from "../../src/models/types"
import { FakeClock, hashEmbedding, ScriptedLlm } from "../../src/testing/index"
import { failureOf, reading, textOf } from "./support"

const ASK: LlmRequest = {
  model: "made-up-wombat-2",
  system: "Answer from the evidence alone.",
  cachedContext: "The quokka project ships in spring.",
  messages: [{ role: "user", text: "When does the rollout start?" }],
  effort: "low",
  maxOutputTokens: 300
}
const EMBED: EmbedRequest = {
  model: "made-up-numbat-embedding",
  dimensions: 16,
  texts: ["The rollout starts on Monday.", "Theo owns billing."],
  purpose: "document"
}
const END: LlmEvent = {
  type: "end",
  usage: { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 9 },
  stop: "complete"
}

/** A scripted provider behind a recorder, and the lines the recorder has written. */
function setup() {
  const clock = new FakeClock()
  const provider = new ScriptedLlm({ clock })
  const lines: string[] = []
  return { clock, provider, lines, recorded: recording(provider, (line) => lines.push(line)) }
}

/** Reads a reply to its end and returns its events; rejects with whatever cut it short. */
async function eventsOf(reply: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const events: LlmEvent[] = []
  for await (const event of reply) events.push(event)
  return events
}

describe("requestKey", () => {
  test("is the SHA-256 of the request, in hex", () => {
    expect(requestKey(ASK)).toMatch(/^[0-9a-f]{64}$/)
    expect(requestKey(EMBED)).toMatch(/^[0-9a-f]{64}$/)
  })

  test("is the same for the same request, whatever order its members were written in and whatever its signal", () => {
    const reordered: LlmRequest = {
      maxOutputTokens: 300,
      effort: "low",
      messages: [{ text: "When does the rollout start?", role: "user" }],
      cachedContext: "The quokka project ships in spring.",
      system: "Answer from the evidence alone.",
      model: "made-up-wombat-2"
    }

    expect(requestKey(reordered)).toBe(requestKey(ASK))
    expect(requestKey({ ...ASK, signal: new AbortController().signal })).toBe(requestKey(ASK))
    expect(requestKey({ ...ASK, signal: AbortSignal.abort() })).toBe(requestKey(ASK))
    expect(requestKey({ ...EMBED, signal: new AbortController().signal })).toBe(requestKey(EMBED))
  })

  test("takes a member that is left out and one that is undefined as the same", () => {
    const { cachedContext: _cachedContext, ...bare } = ASK

    expect(requestKey({ ...bare, cachedContext: undefined, jsonSchema: undefined })).toBe(requestKey(bare))
  })

  test("orders the members of every object in the request, a schema's own too", () => {
    const first = {
      ...ASK,
      jsonSchema: { name: "answer", schema: { type: "object", properties: { headline: { type: "string" }, bullets: {} } } }
    }
    const second = {
      ...ASK,
      jsonSchema: { schema: { properties: { bullets: {}, headline: { type: "string" } }, type: "object" }, name: "answer" }
    }

    expect(requestKey(second)).toBe(requestKey(first))
  })

  test.each<[string, Partial<LlmRequest>]>([
    ["another model", { model: "made-up-quoll-mini" }],
    ["other instructions", { system: "Answer from the evidence alone!" }],
    ["another cached context", { cachedContext: "The quokka project ships in summer." }],
    ["no cached context", { cachedContext: undefined }],
    ["another question", { messages: [{ role: "user", text: "When does the rollout end?" }] }],
    ["the question from the other side", { messages: [{ role: "assistant", text: "When does the rollout start?" }] }],
    ["one more message", { messages: [...ASK.messages, { role: "assistant", text: "On Monday." }] }],
    [
      "a picture with the question",
      { messages: [{ role: "user", text: "When does the rollout start?", images: [{ mediaType: "image/png", base64: "bWFkZS11cA==" }] }] }
    ],
    ["another effort", { effort: "high" }],
    ["another limit on the reply", { maxOutputTokens: 301 }],
    ["a schema for the reply", { jsonSchema: { name: "answer", schema: { type: "object" } } }]
  ])("is another for a request with %s", (_label, change) => {
    expect(requestKey({ ...ASK, ...change })).not.toBe(requestKey(ASK))
  })

  test("keeps the order of a list, which says something", () => {
    const [first, second] = EMBED.texts

    expect(requestKey({ ...EMBED, texts: [second ?? "", first ?? ""] })).not.toBe(requestKey(EMBED))
  })

  test.each<[string, Partial<EmbedRequest>]>([
    ["another model", { model: "made-up-other-embedding" }],
    ["vectors of another length", { dimensions: 32 }],
    ["another text", { texts: ["The rollout starts on Monday.", "Maya owns billing."] }],
    ["another purpose", { purpose: "query" }]
  ])("is another for an embedding request with %s", (_label, change) => {
    expect(requestKey({ ...EMBED, ...change })).not.toBe(requestKey(EMBED))
  })
})

describe("recording", () => {
  test("passes a reply through as the provider gave it, and hands the provider the request as it came", async () => {
    const { provider, recorded } = setup()
    provider.reply(["On ", "Monday.", { end: { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 9 } }])
    const signal = new AbortController().signal

    const events = await eventsOf(recorded.stream({ ...ASK, signal }))

    expect(events).toEqual([{ type: "text", text: "On " }, { type: "text", text: "Monday." }, END])
    expect(provider.requests).toEqual([{ ...ASK, signal }])
    expect(recorded.name).toBe("openai")
  })

  test("writes one JSON line for the call, under the request's key, with the model in the open", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", "Monday.", { end: { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 9 } }])

    await eventsOf(recorded.stream(ASK))

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain("\n")
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      kind: "stream",
      key: requestKey(ASK),
      model: "made-up-wombat-2",
      events: [{ type: "text", text: "On " }, { type: "text", text: "Monday." }, END]
    })
  })

  // What reads a reply stops at its end event, and may never ask the stream for anything after it.
  test("has written the line by the time the reader is handed the end of the reply", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On Monday."])
    const written: number[] = []

    for await (const event of recorded.stream(ASK)) {
      written.push(lines.length)
      if (event.type === "end") break
    }

    expect(written).toEqual([0, 1])
    expect(lines).toHaveLength(1)
  })

  test("writes a line for every call, in the order the calls ended", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On Monday."]).reply(["Theo."])

    await eventsOf(recorded.stream(ASK))
    await eventsOf(recorded.stream({ ...ASK, model: "made-up-quoll-mini" }))
    await recorded.embed?.(EMBED)

    expect(lines.map((line) => [JSON.parse(line).kind, JSON.parse(line).model])).toEqual([
      ["stream", "made-up-wombat-2"],
      ["stream", "made-up-quoll-mini"],
      ["embed", "made-up-numbat-embedding"]
    ])
  })

  test("passes an embedding through, and writes its vectors and its tokens as one line", async () => {
    const { provider, recorded, lines } = setup()

    const embedded = await recorded.embed?.(EMBED)

    expect(embedded).toEqual({ vectors: EMBED.texts.map((text) => hashEmbedding(text, 16)), inputTokens: 8 })
    expect(provider.embedRequests).toEqual([EMBED])
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      kind: "embed",
      key: requestKey(EMBED),
      model: "made-up-numbat-embedding",
      vectors: EMBED.texts.map((text) => [...hashEmbedding(text, 16)]),
      inputTokens: 8
    })
  })

  test("keeps a call the provider failed with its failure, after what the reply had brought by then", async () => {
    const { provider, recorded, lines } = setup()
    const limited = new ProviderError("openai", "rate_limited", 429, 1_500)
    provider.reply(["On ", { fail: limited }])

    const failure = await failureOf(eventsOf(recorded.stream(ASK)))

    expect(failure).toBe(limited)
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      kind: "stream",
      key: requestKey(ASK),
      model: "made-up-wombat-2",
      failure: { failure: "rate_limited", status: 429, retryAfterMs: 1_500 },
      events: [{ type: "text", text: "On " }]
    })
  })

  test("keeps an embedding the provider failed with its failure", async () => {
    const { provider, recorded, lines } = setup()
    const down = new ProviderError("openai", "unavailable", 503)
    provider.embedReply([{ fail: down }])

    expect(await failureOf(Promise.resolve(recorded.embed?.(EMBED)))).toBe(down)

    expect(JSON.parse(lines[0] ?? "")).toEqual({
      kind: "embed",
      key: requestKey(EMBED),
      model: "made-up-numbat-embedding",
      failure: { failure: "unavailable", status: 503 },
      vectors: [],
      inputTokens: 0
    })
  })

  test("keeps a reply that closed without its end event as it was", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", { cutOff: true }])

    expect(await eventsOf(recorded.stream(ASK))).toEqual([{ type: "text", text: "On " }])

    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ kind: "stream", events: [{ type: "text", text: "On " }] })
  })

  test("keeps nothing of a reply its reader left before the end", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", "Monday."])

    for await (const event of recorded.stream(ASK)) {
      if (event.type === "text") break
    }

    expect(lines).toEqual([])
  })

  test("keeps nothing of a call that was cancelled: that is the caller's doing, and no answer of the provider's", async () => {
    const { clock, provider, recorded, lines } = setup()
    provider.reply(["On ", { pauseMs: 5_000 }, "Monday."])
    provider.embedReply([{ pauseMs: 5_000 }])
    const caller = new AbortController()

    const reply = reading(recorded.stream({ ...ASK, signal: caller.signal }))
    const embedding = failureOf(Promise.resolve(recorded.embed?.({ ...EMBED, signal: caller.signal })))
    await clock.turn()
    caller.abort()

    expect(await reply.ended).toMatchObject({ failure: "cancelled" })
    expect(await embedding).toMatchObject({ failure: "cancelled" })
    expect(lines).toEqual([])
  })

  test("passes on an error that is not a provider's failure, and keeps nothing of the call", async () => {
    const { provider, recorded, lines } = setup()
    const bug = new TypeError("made-up bug in an adapter")
    provider.reply([{ fail: bug }])
    provider.embedReply([{ fail: bug }])

    expect(await failureOf(eventsOf(recorded.stream(ASK)))).toBe(bug)
    expect(await failureOf(Promise.resolve(recorded.embed?.(EMBED)))).toBe(bug)
    expect(lines).toEqual([])
  })

  test("of a provider that cannot embed makes one that cannot embed either", () => {
    const { provider } = setup()

    const recorded = recording({ name: "anthropic", stream: (request) => provider.stream(request) }, () => {})

    expect(recorded.name).toBe("anthropic")
    expect(recorded.embed).toBeUndefined()
  })
})

describe("replaying", () => {
  /** The lines of a recording of three calls: two replies and an embedding. */
  async function recordedLines(): Promise<string[]> {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", "Monday.", { end: { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 9 } }])
    provider.reply(["Theo Brandt.", { end: { inputTokens: 80, outputTokens: 3, stop: "length" } }])
    await eventsOf(recorded.stream(ASK))
    await eventsOf(recorded.stream({ ...ASK, messages: [{ role: "user", text: "Who owns billing?" }] }))
    await recorded.embed?.(EMBED)
    return lines
  }

  test("answers each recorded request with what the provider answered, and reaches no provider", async () => {
    const replayed = replaying(await recordedLines(), "openai")

    const owner = await eventsOf(replayed.stream({ ...ASK, messages: [{ role: "user", text: "Who owns billing?" }] }))
    const start = await eventsOf(replayed.stream(ASK))
    const embedded = await replayed.embed(EMBED)

    expect(start).toEqual([{ type: "text", text: "On " }, { type: "text", text: "Monday." }, END])
    expect(owner).toEqual([
      { type: "text", text: "Theo Brandt." },
      { type: "end", usage: { inputTokens: 80, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 3 }, stop: "length" }
    ])
    expect(embedded).toEqual({ vectors: EMBED.texts.map((text) => hashEmbedding(text, 16)), inputTokens: 8 })
    expect(embedded.vectors[0]).toBeInstanceOf(Float32Array)
  })

  test("is the provider it is named as", () => {
    expect(replaying([], "anthropic").name).toBe("anthropic")
    expect(replaying([], "openai").name).toBe("openai")
  })

  test("answers a request whatever signal it carries", async () => {
    const replayed = replaying(await recordedLines(), "openai")

    expect(textOf(await eventsOf(replayed.stream({ ...ASK, signal: new AbortController().signal })))).toBe("On Monday.")
  })

  test("answers the same request asked twice with the two replies in the order they were recorded, and has no third", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On Monday."]).reply(["On Tuesday."])
    await eventsOf(recorded.stream(ASK))
    await eventsOf(recorded.stream(ASK))
    const replayed = replaying(lines, "openai")

    const first = replayed.stream(ASK)
    const second = replayed.stream(ASK)
    const third = replayed.stream(ASK)

    // Read out of order: a call has the line it took when it was made.
    expect(textOf(await eventsOf(second))).toBe("On Tuesday.")
    expect(textOf(await eventsOf(first))).toBe("On Monday.")
    expect(await failureOf(eventsOf(third))).toBeInstanceOf(CassetteError)
  })

  test("fails loudly on a request it has no line for, naming the request by its key and its model alone", async () => {
    const replayed = replaying(await recordedLines(), "openai")
    const unrecorded: LlmRequest = { ...ASK, messages: [{ role: "user", text: "What is the cap on webhook retries?" }] }

    const failure = await failureOf(eventsOf(replayed.stream(unrecorded)))

    expect(failure).toBeInstanceOf(CassetteError)
    expect(failure).toMatchObject({
      name: "CassetteError",
      message: `the cassette has no unused line for the stream request ${requestKey(unrecorded)} to the model made-up-wombat-2`
    })
  })

  test("fails as loudly on an embedding it has no line for", async () => {
    const replayed = replaying(await recordedLines(), "openai")
    const unrecorded: EmbedRequest = { ...EMBED, purpose: "query" }

    const failure = await failureOf(replayed.embed(unrecorded))

    expect(failure).toBeInstanceOf(CassetteError)
    expect(failure).toMatchObject({
      message: `the cassette has no unused line for the embed request ${requestKey(unrecorded)} to the model made-up-numbat-embedding`
    })
  })

  test("does not answer a reply's request with an embedding's line, nor the other way about", async () => {
    const { recorded, lines } = setup()
    await recorded.embed?.(EMBED)
    const [line] = lines
    const mislabelled = JSON.stringify({ kind: "stream", key: requestKey(EMBED), model: EMBED.model, events: [END] })

    expect(await failureOf(replaying([mislabelled], "openai").embed(EMBED))).toBeInstanceOf(CassetteError)
    expect(await replaying([line ?? ""], "openai").embed(EMBED)).toMatchObject({ inputTokens: 8 })
  })

  test("fails a call the provider failed as the provider failed it, after what the reply had brought by then", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", { fail: new ProviderError("openai", "rate_limited", 429, 1_500) }])
    provider.embedReply([{ fail: new ProviderError("openai", "unavailable", 503) }])
    await failureOf(eventsOf(recorded.stream(ASK)))
    await failureOf(Promise.resolve(recorded.embed?.(EMBED)))
    const replayed = replaying(lines, "anthropic")

    const reply = reading(replayed.stream(ASK))
    const failure = await reply.ended
    const embedFailure = await failureOf(replayed.embed(EMBED))

    expect(reply.events).toEqual([{ type: "text", text: "On " }])
    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "anthropic", failure: "rate_limited", status: 429, retryAfterMs: 1_500, retryable: true })
    expect(embedFailure).toMatchObject({ provider: "anthropic", failure: "unavailable", status: 503, retryAfterMs: undefined })
  })

  test("fails a call with what the provider had counted of it, so that it is metered as the recorded call was", async () => {
    const { provider, recorded, lines } = setup()
    const spent = { usage: { inputTokens: 3_200, cachedInputTokens: 0, cacheWriteTokens: 1_500, outputTokens: 40 }, billed: false }
    provider.reply(["On ", { fail: new ProviderError("openai", "refused", undefined, undefined, spent) }])
    await failureOf(eventsOf(recorded.stream(ASK)))

    const failure = await reading(replaying(lines, "openai").stream(ASK)).ended

    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ failure: { failure: "refused", spent } })
    expect(failure).toMatchObject({ provider: "openai", failure: "refused", spent })
  })

  test("ends a reply the provider ended without a count the same way, so that it is metered as the recorded call was", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", { end: { uncounted: true, stop: "length" } }])
    await eventsOf(recorded.stream(ASK))

    expect(await eventsOf(replaying(lines, "openai").stream(ASK))).toEqual([
      { type: "text", text: "On " },
      { type: "end", usage: null, stop: "length" }
    ])
  })

  test("closes a reply that was recorded without its end event the same way", async () => {
    const { provider, recorded, lines } = setup()
    provider.reply(["On ", { cutOff: true }])
    await eventsOf(recorded.stream(ASK))

    expect(await eventsOf(replaying(lines, "openai").stream(ASK))).toEqual([{ type: "text", text: "On " }])
  })

  test("takes the lines of a file as they are split, the empty one after the last line end included", async () => {
    const lines = await recordedLines()
    const file = `${lines.join("\n")}\n`

    const replayed = replaying(file.split("\n"), "openai")

    expect(textOf(await eventsOf(replayed.stream(ASK)))).toBe("On Monday.")
  })

  test.each([
    ["text that is not JSON", "On Monday.", "line 2 of the cassette is not JSON"],
    ["JSON that is no call", '{"kind":"note","text":"On Monday."}', "line 2 of the cassette is not a recorded call: kind: invalid_union"],
    [
      "a call under a key that is no hash",
      JSON.stringify({ kind: "stream", key: "made-up-key", model: "made-up-wombat-2", events: [END] }),
      "line 2 of the cassette is not a recorded call: key: invalid_format"
    ],
    [
      "a reply with an event of no known type",
      JSON.stringify({ kind: "stream", key: "0".repeat(64), model: "made-up-wombat-2", events: [{ type: "thought", text: "On Monday." }] }),
      "line 2 of the cassette is not a recorded call: events.0.type: invalid_union"
    ],
    [
      "a reply that ends as refused, which a provider tells as a failure and never as the end of a reply",
      JSON.stringify({ kind: "stream", key: "0".repeat(64), model: "made-up-wombat-2", events: [{ ...END, stop: "refused" }] }),
      "line 2 of the cassette is not a recorded call: events.0.stop: invalid_value"
    ],
    [
      "an embedding with a vector that is not numbers",
      JSON.stringify({ kind: "embed", key: "0".repeat(64), model: "made-up-numbat-embedding", vectors: [["On Monday."]], inputTokens: 1 }),
      "line 2 of the cassette is not a recorded call: vectors.0.0: invalid_type"
    ]
  ])("refuses a cassette that holds %s, naming the line and nothing of what it says", async (_label, bad, message) => {
    const [first] = await recordedLines()

    const failure: unknown = (() => {
      try {
        return replaying([first ?? "", bad], "openai")
      } catch (err) {
        return err
      }
    })()

    expect(failure).toBeInstanceOf(CassetteError)
    expect(failure).toMatchObject({ message })
    expect(failure).not.toHaveProperty("cause")
    expect(String(failure)).not.toContain("Monday")
  })
})
