import { describe, expect, expectTypeOf, test } from "vitest"
import type { ExtractContext } from "../../src/ingest/extractContext"
import { extractRequest } from "../../src/ingest/extractPrompt"
import { noteRequest, readNoteReply } from "../../src/ingest/notes"
import { readVerdictReply, verdictRequest, type DecisionPair } from "../../src/ingest/verdictPrompt"
import {
  ProviderError,
  type EmbedRequest,
  type ListedModel,
  type LlmEvent,
  type LlmReplay,
  type LlmRequest,
  type LlmTool,
  type LlmToolCall,
  type LlmToolRound
} from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import {
  confirming,
  FakeClock,
  hashEmbedding,
  isExtraction,
  isLineCheck,
  isNoteReading,
  isVerdict,
  ScriptedLlm,
  UnscriptedCallError,
  type ModelListStep
} from "../../src/testing/index"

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
/** A request as the reading of a unit makes one: what tells it from every other is the name of the schema its reply is asked under. */
const EXTRACTION: LlmRequest = {
  ...ASK,
  model: "made-up-quoll-mini",
  effort: "none",
  system: "List what the lines state.",
  messages: [{ role: "user", text: "[1] Wed 2026-11-04 | Ravi Menon | I'll take OPS-88 by Friday." }],
  jsonSchema: { name: "extract_claims", schema: { type: "object" } }
}
const NO_STATEMENT = '{"claims":[]}'
/** A request as a verdict on two decisions makes one: what tells it from every other is the name of the schema its reply is asked under. */
const VERDICT: LlmRequest = {
  ...ASK,
  model: "made-up-quoll-mini",
  system: "Say whether both decisions can be in force at once.",
  messages: [{ role: "user", text: "QUESTION\nHow often do signing keys rotate?\nOLD\nEvery 90 days.\nNEW\nDecision: every 30 days." }],
  jsonSchema: { name: "judge_decisions", schema: { type: "object" } }
}
const COMPATIBLE = '{"new_quote":"","old_quote":"","basis":"","verdict":"compatible"}'
/** A request as the reading of a chunk for search makes one: what tells it from every other is the name of its reply's schema. */
const NOTE_READING: LlmRequest = {
  ...ASK,
  model: "made-up-quoll-mini",
  effort: "none",
  system: "List what the excerpt settles.",
  messages: [{ role: "user", text: "#platform\nRavi Menon (2026-11-04 09:00): Signing keys rotate every 30 days." }],
  jsonSchema: { name: "indexed_excerpt", schema: { type: "object" } }
}
const SETTLES_NOTHING = '{"statements":[]}'
/** Two calls a turn may ask for side by side; every word of them is made up. */
const SEARCH: LlmToolCall = { id: "call_1", name: "search", input: { query: "rollout start" } }
const READ: LlmToolCall = { id: "call_2", name: "read", input: { excerpt: "E2" } }
/** What a provider would need back from a turn of one call, as it wrote it: sealed reasoning, and the call. */
const SEALED: LlmReplay = {
  provider: "openai",
  items: [
    { type: "reasoning", id: "rs_1", encrypted_content: "bWFkZS11cA==", summary: [] },
    { type: "function_call", call_id: "call_1", name: "search", arguments: '{"query":"rollout start"}' }
  ]
}
const ROUND: LlmToolRound = { replay: SEALED, results: [{ callId: "call_1", text: "<excerpts></excerpts>" }], note: "Two rounds are left." }
const TOOL: LlmTool = {
  name: "search",
  description: "Searches what the sources hold.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }
}
/** Three made-up models as a provider's adapter lists them. */
const LISTED: ListedModel[] = [
  { id: "made-up-wombat-2", name: "Made-up Wombat 2", kind: "answer", deprecated: false },
  { id: "made-up-quoll-mini", name: "made-up-quoll-mini", kind: null, deprecated: true },
  { id: "made-up-numbat-embedding", name: "made-up-numbat-embedding", kind: "embedding", deprecated: false }
]
/** The question asking for tools in each of the four ways a request can, one way each. */
const ASKING_FOR_TOOLS: LlmRequest[] = [
  { ...ASK, tools: [TOOL] },
  { ...ASK, toolChoice: "auto" },
  { ...ASK, toolRounds: [ROUND] },
  { ...ASK, cacheTurns: false }
]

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

/** What a call throws at once; fails the test when it returns. */
function thrownBy(call: () => unknown): unknown {
  try {
    call()
  } catch (err) {
    return err
  }
  throw new Error("the call returned where it was expected to throw")
}

/** The text of a reply, read to its end. */
async function textOf(reply: AsyncIterable<LlmEvent>): Promise<string> {
  const events = await eventsOf(reply)
  return events.map((event) => (event.type === "text" ? event.text : "")).join("")
}

/** The calls among a reply's events, in order. */
function callsOf(events: LlmEvent[]): LlmToolCall[] {
  return events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []))
}

/** The end event of a reply, read to its end. */
async function endOf(reply: AsyncIterable<LlmEvent>): Promise<Extract<LlmEvent, { type: "end" }>> {
  const end = (await eventsOf(reply)).at(-1)
  if (end?.type !== "end") throw new Error("the reply closed without an end event")
  return end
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

describe("ScriptedLlm, scripting a turn of calls", () => {
  test("tells two scripted calls side by side as two call events, in their place among the pieces of text", async () => {
    const { llm } = setup()
    llm.reply(["Let me look.", { call: SEARCH }, { call: READ }])

    const events = await eventsOf(llm.stream(ASK))

    expect(events.map((event) => event.type)).toEqual(["text", "tool_call", "tool_call", "end"])
    expect(events.slice(0, 3)).toEqual([
      { type: "text", text: "Let me look." },
      { type: "tool_call", call: SEARCH },
      { type: "tool_call", call: READ }
    ])
    const [search, read] = callsOf(events)
    expect(search).toBe(SEARCH)
    expect(read).toBe(READ)
  })

  test("ends a turn that told of calls as asking for them, with a copy of each call, in order, as what goes back", async () => {
    const { llm } = setup()
    llm.reply([{ call: SEARCH }, { call: READ }])
    llm.reply([{ call: SEARCH }, { call: READ }, { end: {} }])

    const ranOut = await endOf(llm.stream(ASK))
    const scripted = await endOf(llm.stream(ASK))

    expect(ranOut).toStrictEqual({
      type: "end",
      usage: PLAIN_END.usage,
      stop: "tool_calls",
      replay: { provider: "openai", items: [SEARCH, READ] }
    })
    expect(scripted).toStrictEqual(ranOut)
    const [search, read] = ranOut.replay?.items ?? []
    expect(search).toEqual(SEARCH)
    expect(search).not.toBe(SEARCH)
    expect(read).toEqual(READ)
    expect(read).not.toBe(READ)
  })

  test("ends a turn as its script says: a length end after a call carries nothing to send back, and a replay the script gives goes back as given, beside the usage and never in it", async () => {
    const { llm } = setup()
    llm.reply([{ call: SEARCH }, { end: { outputTokens: 40, stop: "length" } }])
    llm.reply([{ call: SEARCH }, { end: { inputTokens: 900, stop: "tool_calls", replay: SEALED } }])

    const cut = await endOf(llm.stream(ASK))
    const given = await endOf(llm.stream(ASK))

    expect(cut).toEqual({
      type: "end",
      usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 },
      stop: "length"
    })
    expect(cut).not.toHaveProperty("replay")
    expect(given).toStrictEqual({
      type: "end",
      usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      stop: "tool_calls",
      replay: SEALED
    })
    expect(given.replay).toBe(SEALED)
  })

  test("carries nothing to send back from an end that stops for any other reason, though the script gives one", async () => {
    const { llm } = setup()
    llm.reply([{ call: SEARCH }, { end: { stop: "complete", replay: SEALED } }])
    llm.reply(["Theo Bra", { end: { uncounted: true, stop: "length", replay: SEALED } }])

    const ends = [await endOf(llm.stream(ASK)), await endOf(llm.stream(ASK))]

    expect(ends).toStrictEqual([
      { type: "end", usage: PLAIN_END.usage, stop: "complete" },
      { type: "end", usage: null, stop: "length" }
    ])
  })

  test("keeps each turn's calls to its own end", async () => {
    const { llm } = setup()
    llm.reply([{ call: SEARCH }]).reply([{ call: READ }])

    // Read side by side, so that calls kept anywhere but in their own turn would reach the other's end.
    const ends = await Promise.all([endOf(llm.stream(ASK)), endOf(llm.stream(ASK))])

    expect(ends.map((end) => end.replay)).toEqual([
      { provider: "openai", items: [SEARCH] },
      { provider: "openai", items: [READ] }
    ])
  })

  test("names itself in what goes back", async () => {
    const llm = new ScriptedLlm({ clock: new FakeClock(), name: "anthropic" })
    llm.reply([{ call: SEARCH }])

    expect((await endOf(llm.stream(ASK))).replay).toEqual({ provider: "anthropic", items: [SEARCH] })
  })

  test("keeps every request as it was sent, with its tools and its rounds", async () => {
    const { llm } = setup()
    const request: LlmRequest = {
      ...ASK,
      tools: [
        {
          name: "search",
          description: "Searches what the sources hold.",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }
        }
      ],
      toolChoice: "auto",
      toolRounds: [ROUND],
      cacheTurns: true
    }
    llm.reply(["On Monday."])

    await eventsOf(llm.stream(request))

    expect(llm.requests).toEqual([request])
    expect(llm.requests[0]).toBe(request)
    expect(llm.requests[0]?.toolRounds?.[0]?.replay).toBe(SEALED)
  })

  test("tells a call without an input as it was scripted", async () => {
    const { llm } = setup()
    llm.reply([{ call: { id: "call_3", name: "search" } }])

    const events = await eventsOf(llm.stream(ASK))

    expect(events[0]).toStrictEqual({ type: "tool_call", call: { id: "call_3", name: "search" } })
    expect(events.at(-1)).toStrictEqual({
      type: "end",
      usage: PLAIN_END.usage,
      stop: "tool_calls",
      replay: { provider: "openai", items: [{ id: "call_3", name: "search" }] }
    })
  })
})

describe("ScriptedLlm, asked for tools", () => {
  test("named for a provider that takes no tools, refuses a request that asks for them as that provider's adapter does, and keeps it", () => {
    const llm = new ScriptedLlm({ clock: new FakeClock(), name: "anthropic" })
    llm.replyAlways(["never said"])

    const refusals = ASKING_FOR_TOOLS.map((request) => thrownBy(() => llm.stream(request)))

    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(ProviderError)
      expect(refusal).toMatchObject({ provider: "anthropic", failure: "bad_request", message: "anthropic call failed: bad_request" })
    }
    expect(llm.requests).toEqual(ASKING_FOR_TOOLS)
  })

  test("takes no scripted reply for a request it refused: the next call gets it", async () => {
    const llm = new ScriptedLlm({ clock: new FakeClock(), name: "anthropic" })
    llm.reply(["On Monday."])

    thrownBy(() => llm.stream({ ...ASK, tools: [TOOL] }))

    expect(await textOf(llm.stream(ASK))).toBe("On Monday.")
    expect(llm.requests).toHaveLength(2)
  })

  test("named OpenAI's, takes such a request", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."])

    const texts: string[] = []
    for (const request of ASKING_FOR_TOOLS) texts.push(await textOf(llm.stream(request)))

    expect(texts).toEqual(["On Monday.", "On Monday.", "On Monday.", "On Monday."])
    expect(llm.requests).toEqual(ASKING_FOR_TOOLS)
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

describe("ScriptedLlm, asked to read a unit", () => {
  test("answers a reading that nothing was scripted for with no statement, then a plain end event", async () => {
    const { llm } = setup()

    expect(await eventsOf(llm.stream(EXTRACTION))).toEqual([{ type: "text", text: NO_STATEMENT }, PLAIN_END])
  })

  test("gives one reading the reply scripted for a reading, the first that has none: the reading after it lists no statement again", async () => {
    const { llm } = setup()
    llm.extractReply(['{"claims":', "[]} once"])

    const first = await eventsOf(llm.stream(EXTRACTION))
    const second = await textOf(llm.stream(EXTRACTION))

    expect(first).toEqual([{ type: "text", text: '{"claims":' }, { type: "text", text: "[]} once" }, PLAIN_END])
    expect(second).toBe(NO_STATEMENT)
  })

  test("gives every reading that has no reply of its own the reply scripted for all readings, which is handed the request", async () => {
    const { llm } = setup()
    llm.extractReplyAlways((request) => [`read by ${request.model}`])
    llm.extractReply(["just once"])

    const texts = []
    for (const model of ["made-up-quoll-mini", "made-up-potoroo-5", "made-up-quoll-mini"]) {
      texts.push(await textOf(llm.stream({ ...EXTRACTION, model })))
    }

    expect(texts).toEqual(["just once", "read by made-up-potoroo-5", "read by made-up-quoll-mini"])
  })

  test("takes no reply scripted for one call: it lists no statement, and the answer after it still takes that reply", async () => {
    const { llm } = setup()
    llm.reply(["On Monday."])

    const reading = await textOf(llm.stream(EXTRACTION))
    const answer = await textOf(llm.stream(ASK))

    expect([reading, answer]).toEqual([NO_STATEMENT, "On Monday."])
  })

  test.each<[string, LlmRequest[], string[]]>([
    ["the reading is made first", [EXTRACTION, ASK], ["R", "A"]],
    ["the other call is made first", [ASK, EXTRACTION], ["A", "R"]]
  ])("hands no reply across from a reading to another call, or back, when %s", async (_order, requests, replies) => {
    const { llm } = setup()
    llm.reply(["A"]).extractReply(["R"])

    const texts = []
    for (const request of requests) texts.push(await textOf(llm.stream(request)))
    const secondOtherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect(texts).toEqual(replies)
    expect(secondOtherCall).toBeInstanceOf(UnscriptedCallError)
    expect(secondOtherCall).toMatchObject({ message: "no reply is scripted for call 2 to stream" })
  })

  test("gives a reading neither the reply scripted for every call nor the one scripted for every check", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."]).checkReplyAlways(["V"])

    const texts = []
    for (const request of [EXTRACTION, ASK, CHECK]) texts.push(await textOf(llm.stream(request)))

    expect(texts).toEqual([NO_STATEMENT, "On Monday.", "V"])
  })

  test("gives no other call and no check the reply scripted for every reading: a check is not stated, and another call fails as unscripted", async () => {
    const { llm } = setup()
    llm.extractReplyAlways(["R"]).extractReply(["R once"])

    const check = await textOf(llm.stream(CHECK))
    const otherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect(check).toBe(NOT_STATED)
    expect(otherCall).toBeInstanceOf(UnscriptedCallError)
    expect([await textOf(llm.stream(EXTRACTION)), await textOf(llm.stream(EXTRACTION))]).toEqual(["R once", "R"])
  })

  test("keeps every reading apart from the other requests, in the order the readings came, and none of them among the requests", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."])
    const another: LlmRequest = { ...EXTRACTION, model: "made-up-potoroo-5" }

    for (const request of [ASK, EXTRACTION, CHECK, another, ASK]) await eventsOf(llm.stream(request))

    expect(llm.requests).toEqual([ASK, CHECK, ASK])
    expect(llm.extractRequests).toEqual([EXTRACTION, another])
    expect(llm.extractRequests[1]).toBe(another)
  })
})

describe("ScriptedLlm, asked for a verdict", () => {
  test("answers a verdict that nothing was scripted for as compatible, quoting nothing, then a plain end event", async () => {
    const { llm } = setup()

    expect(await eventsOf(llm.stream(VERDICT))).toEqual([{ type: "text", text: COMPATIBLE }, PLAIN_END])
  })

  test("answers it with a reply the verdict's own reading takes as compatible", () => {
    expect(readVerdictReply(COMPATIBLE)).toEqual({ new_quote: "", old_quote: "", basis: "", verdict: "compatible" })
  })

  test("gives one verdict the reply scripted for a verdict, the first that has none: the verdict after it is compatible again", async () => {
    const { llm } = setup()
    llm.verdictReply(['{"verdict":', '"same"} once'])

    const first = await eventsOf(llm.stream(VERDICT))
    const second = await textOf(llm.stream(VERDICT))

    expect(first).toEqual([{ type: "text", text: '{"verdict":' }, { type: "text", text: '"same"} once' }, PLAIN_END])
    expect(second).toBe(COMPATIBLE)
  })

  test("gives every verdict that has no reply of its own the reply scripted for all verdicts, which is handed the request", async () => {
    const { llm } = setup()
    llm.verdictReplyAlways((request) => [`judged by ${request.model}`])
    llm.verdictReply(["just once"])

    const texts = []
    for (const model of ["made-up-quoll-mini", "made-up-potoroo-5", "made-up-quoll-mini"]) {
      texts.push(await textOf(llm.stream({ ...VERDICT, model })))
    }

    expect(texts).toEqual(["just once", "judged by made-up-potoroo-5", "judged by made-up-quoll-mini"])
  })

  test("takes no reply scripted for one call: it is compatible, and the answer after it still takes that reply", async () => {
    const { llm } = setup()
    llm.reply(["On Monday."])

    const verdict = await textOf(llm.stream(VERDICT))
    const answer = await textOf(llm.stream(ASK))

    expect([verdict, answer]).toEqual([COMPATIBLE, "On Monday."])
  })

  test.each<[string, LlmRequest[], string[]]>([
    ["the verdict is asked first", [VERDICT, ASK], ["J", "A"]],
    ["the other call is made first", [ASK, VERDICT], ["A", "J"]]
  ])("hands no reply across from a verdict to another call, or back, when %s", async (_order, requests, replies) => {
    const { llm } = setup()
    llm.reply(["A"]).verdictReply(["J"])

    const texts = []
    for (const request of requests) texts.push(await textOf(llm.stream(request)))
    const secondOtherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect(texts).toEqual(replies)
    expect(secondOtherCall).toBeInstanceOf(UnscriptedCallError)
    expect(secondOtherCall).toMatchObject({ message: "no reply is scripted for call 2 to stream" })
  })

  test("gives a verdict none of the replies scripted for every call, every check and every reading", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."]).checkReplyAlways(["V"]).extractReplyAlways(["R"])

    const texts = []
    for (const request of [VERDICT, ASK, CHECK, EXTRACTION]) texts.push(await textOf(llm.stream(request)))

    expect(texts).toEqual([COMPATIBLE, "On Monday.", "V", "R"])
  })

  test("gives no other call, no check and no reading the replies scripted for verdicts: each keeps to its own lane", async () => {
    const { llm } = setup()
    llm.verdictReplyAlways(["J"]).verdictReply(["J once"])

    const check = await textOf(llm.stream(CHECK))
    const reading = await textOf(llm.stream(EXTRACTION))
    const otherCall = await failureOf(eventsOf(llm.stream(ASK)))

    expect([check, reading]).toEqual([NOT_STATED, NO_STATEMENT])
    expect(otherCall).toBeInstanceOf(UnscriptedCallError)
    expect([await textOf(llm.stream(VERDICT)), await textOf(llm.stream(VERDICT))]).toEqual(["J once", "J"])
  })

  test("keeps every verdict apart from the other requests and the readings, in the order the verdicts came, and none of them among the requests", async () => {
    const { llm } = setup()
    llm.replyAlways(["On Monday."])
    const another: LlmRequest = { ...VERDICT, model: "made-up-potoroo-5" }

    for (const request of [ASK, VERDICT, CHECK, EXTRACTION, another, ASK]) await eventsOf(llm.stream(request))

    expect(llm.requests).toEqual([ASK, CHECK, ASK])
    expect(llm.extractRequests).toEqual([EXTRACTION])
    expect(llm.verdictRequests).toEqual([VERDICT, another])
    expect(llm.verdictRequests[1]).toBe(another)
  })
})

describe("ScriptedLlm, asked to read a chunk for search", () => {
  test("answers a reading that nothing was scripted for with no statement, which the reading takes as settling nothing", async () => {
    const { llm } = setup()

    const events = await eventsOf(llm.stream(NOTE_READING))

    expect(events).toEqual([{ type: "text", text: SETTLES_NOTHING }, PLAIN_END])
    expect(readNoteReply(SETTLES_NOTHING)).toEqual([])
  })

  test("gives one reading the reply scripted for a reading, and every other the reply scripted for all, which is handed the request", async () => {
    const { llm } = setup()
    llm.noteReplyAlways((request) => [`read by ${request.model}`]).noteReply(["just once"])

    const texts = []
    for (const model of ["made-up-quoll-mini", "made-up-potoroo-5"]) texts.push(await textOf(llm.stream({ ...NOTE_READING, model })))

    expect(texts).toEqual(["just once", "read by made-up-potoroo-5"])
  })

  test("keeps readings to their own lane: none takes another call's reply, none of theirs goes to another, and none is among the requests", async () => {
    const { llm } = setup()
    llm.reply(["A"]).extractReplyAlways(["R"]).verdictReplyAlways(["J"]).noteReply(["N"])

    const texts = []
    for (const request of [ASK, NOTE_READING, EXTRACTION, VERDICT, NOTE_READING]) texts.push(await textOf(llm.stream(request)))

    expect(texts).toEqual(["A", "N", "R", "J", SETTLES_NOTHING])
    expect(llm.noteRequests).toEqual([NOTE_READING, NOTE_READING])
    expect(llm.requests).toEqual([ASK])
    expect([llm.extractRequests, llm.verdictRequests]).toEqual([[EXTRACTION], [VERDICT]])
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

describe("isExtraction", () => {
  /** A thread with nothing in it, as the reading of a unit is handed one. */
  const EMPTY_THREAD: ExtractContext = {
    unit: { accountId: "acct-work", source: "slack", unitKey: "thread:m1" },
    kind: "thread",
    title: "#platform: Signing keys go out on Thursday.",
    memberEventIds: [],
    lines: [],
    before: [],
    people: [],
    items: [],
    facts: [],
    sent: [],
    decisions: null
  }

  test("is true of a request that asks for its reply under the schema named extract_claims, and of no other", () => {
    expect(isExtraction({ jsonSchema: { name: "extract_claims", schema: {} } })).toBe(true)
    expect(isExtraction({})).toBe(false)
    expect(isExtraction({ jsonSchema: { name: "made_up", schema: {} } })).toBe(false)
    expect(isExtraction(ASK)).toBe(false)
    expect(isExtraction(CHECK)).toBe(false)
  })

  test("is true of the request that puts a unit to the extraction model", () => {
    expect(isExtraction(extractRequest(EMPTY_THREAD, "unprompted"))).toBe(true)
  })
})

describe("isVerdict", () => {
  /** Two made-up decisions on one question, the earlier first. */
  const PAIR: DecisionPair = {
    question: "How often do signing keys rotate?",
    older: { line: "Signing keys rotate every 90 days.", day: "2026-10-05" },
    newer: { line: "Decision: rotate signing keys every 30 days.", day: "2026-10-28" }
  }

  test("is true of a request that asks for its reply under the schema named judge_decisions, and of no other", () => {
    expect(isVerdict({ jsonSchema: { name: "judge_decisions", schema: {} } })).toBe(true)
    expect(isVerdict({})).toBe(false)
    expect(isVerdict({ jsonSchema: { name: "made_up", schema: {} } })).toBe(false)
    expect(isVerdict(ASK)).toBe(false)
    expect(isVerdict(CHECK)).toBe(false)
    expect(isVerdict(EXTRACTION)).toBe(false)
  })

  test("is true of the request that puts a pair of decisions to the verdict's model, whichever class it is counted under", () => {
    expect(isVerdict(verdictRequest(PAIR, "unprompted"))).toBe(true)
    expect(isVerdict(verdictRequest(PAIR, "asked"))).toBe(true)
  })
})

describe("isNoteReading", () => {
  test("is true of a request that asks for its reply under the schema named indexed_excerpt, and of no other", () => {
    expect(isNoteReading({ jsonSchema: { name: "indexed_excerpt", schema: {} } })).toBe(true)
    expect([{}, ASK, CHECK, EXTRACTION, VERDICT].map((request) => isNoteReading(request))).toEqual([false, false, false, false, false])
  })

  test("is true of the request that puts a chunk to the reading's model", () => {
    expect(isNoteReading(noteRequest({ title: "#platform", text: "Signing keys rotate every 30 days." }, 600))).toBe(true)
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

  test("answers one call with the count it is scripted to report in place of the words it was sent, and counts the words of the next", async () => {
    const { llm } = setup()
    const texts = ["The rollout starts on Monday.", "Theo owns billing."]
    llm.embedReply([{ inputTokens: 250_000_000 }])

    const counted = await llm.embed({ ...EMBED, texts })

    expect(counted).toEqual({ vectors: texts.map((text) => hashEmbedding(text, 16)), inputTokens: 250_000_000 })
    expect(await llm.embed({ ...EMBED, texts })).toEqual({ vectors: texts.map((text) => hashEmbedding(text, 16)), inputTokens: 8 })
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

describe("ScriptedLlm, listing the models", () => {
  test("answers a listing nothing was scripted for with no model, and keeps it apart from the other kinds of request", async () => {
    const { llm } = setup()

    expect(await llm.listModels(new AbortController().signal)).toEqual([])
    expect(llm.listings).toHaveLength(1)
    expect([llm.requests, llm.embedRequests]).toEqual([[], []])
  })

  test("answers every listing after the script with a copy of the scripted models, and none before it", async () => {
    const { llm } = setup()

    const before = await llm.listModels(new AbortController().signal)
    llm.listReply(LISTED)
    const first = await llm.listModels(new AbortController().signal)
    const second = await llm.listModels(new AbortController().signal)

    expect([before, first, second]).toEqual([[], LISTED, LISTED])
    expect(first).not.toBe(LISTED)
    expect(second).not.toBe(first)
    expect(first.some((model, place) => model === LISTED[place] || model === second[place])).toBe(false)
  })

  test("keeps the signal each listing was handed, in order", async () => {
    const { llm } = setup()
    const signals = [new AbortController().signal, new AbortController().signal]

    for (const signal of signals) await llm.listModels(signal)

    expect(llm.listings).toHaveLength(2)
    expect(llm.listings[0]).toBe(signals[0])
    expect(llm.listings[1]).toBe(signals[1])
  })

  test("holds a listing at a pause until the test has moved the clock past it, and not a millisecond sooner", async () => {
    const { clock, llm } = setup()
    llm.listReply(LISTED, [{ pauseMs: 5_000 }])
    let answered: ListedModel[] | undefined

    const listing = llm.listModels(new AbortController().signal).then((models) => {
      answered = models
    })
    await clock.turn()
    clock.advance(4_999)
    await clock.turn()
    const duringThePause = answered
    clock.advance(1)
    await listing

    expect([duringThePause, answered]).toEqual([undefined, LISTED])
  })

  test("ends a listing that is cancelled during a pause at once, as the provider's own failure, and one cancelled before it began", async () => {
    const { clock, llm } = setup()
    const caller = new AbortController()
    llm.listReply(LISTED, [{ pauseMs: 5_000 }])

    const listing = failureOf(llm.listModels(caller.signal))
    await clock.turn()
    caller.abort()
    const failure = await listing

    expect(failure).toBeInstanceOf(ProviderError)
    expect(failure).toMatchObject({ provider: "openai", failure: "cancelled" })
    expect(await failureOf(llm.listModels(caller.signal))).toMatchObject({ provider: "openai", failure: "cancelled" })
  })

  test("fails every listing after the script with the scripted failure", async () => {
    const { llm } = setup()
    const refused = new ProviderError("openai", "auth", 401)
    llm.listReply(LISTED, [{ fail: refused }])

    expect(await failureOf(llm.listModels(new AbortController().signal))).toBe(refused)
    expect(await failureOf(llm.listModels(new AbortController().signal))).toBe(refused)
    expect(llm.listings).toHaveLength(2)
  })

  // The name is imported from the testing entry: one that the entry no longer exports fails the typecheck here.
  test("is scripted in steps of a type that the testing entry exports by name", () => {
    expectTypeOf<Parameters<ScriptedLlm["listReply"]>>().toEqualTypeOf<[models: ListedModel[], steps?: ModelListStep[]]>()
    expectTypeOf<ModelListStep>().toEqualTypeOf<{ pauseMs: number } | { fail: Error }>()
  })
})
