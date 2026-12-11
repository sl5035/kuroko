import type { EventParams } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import { startCore } from "../../src/main"
import { memorySecrets } from "../../src/platform/secrets"
import { createTestPlatform, type RecordedExchange, type TestPlatform } from "../../src/testing/index"
import { answered, answeredGet, streamed } from "../models/recordings"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, SMALL_WORKSPACE } from "../server/support"

type Line = EventParams<"answer.line">["line"]

const KEY = "made-up-key-0123456789"
const CHUNKS = 34
const DIMENSIONS = 512
// It asks why as well, which only a model can answer: the record answers a plain question about one issue with no model.
const QUESTION = "What is the status of ENG-101, and why?"
const HEADLINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
// The question names the ticket by its key, so the ticket's chunk is the first excerpt whatever else the search finds.
const REPLY = `${HEADLINE} [E1]\n`
const OPENAI_REPLIES = "https://api.openai.com/v1/responses"
const OPENAI_EMBEDDINGS = "https://api.openai.com/v1/embeddings"
const OPENAI_MODELS = "https://api.openai.com/v1/models"
const ANTHROPIC_REPLIES = "https://api.anthropic.com/v1/messages"
// The most models Anthropic lists on one page, which is the one page the adapter asks for.
const ANTHROPIC_MODELS = "https://api.anthropic.com/v1/models?limit=1000"
// What the checker replies of the answer's line. A verdict that pointed at segments would hold the tests to the workspace's text.
const NOT_STATED = JSON.stringify({ support: [], against: [], verdict: "NOT_STATED" })

/** An embeddings response as OpenAI sends one: so many vectors, each pointing its own way, as 32-bit floats in base64. */
function openAiEmbeddings(count: number): RecordedExchange {
  const data = Array.from({ length: count }, (_, index) => {
    const vector = new Float32Array(DIMENSIONS)
    vector[index] = 1
    return { object: "embedding", index, embedding: Buffer.from(vector.buffer).toString("base64") }
  })
  return answered(OPENAI_EMBEDDINGS, 200, {
    object: "list",
    data,
    model: "text-embedding-3-small",
    usage: { prompt_tokens: 19, total_tokens: 19 }
  })
}

/** The reply as OpenAI streams one: its text, then the response as it stands at the end, with what it used. */
function openAiReply(): RecordedExchange {
  const usage = { input_tokens: 1_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, total_tokens: 1_050 }
  return streamed(OPENAI_REPLIES, [
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: REPLY },
    { type: "response.completed", response: { status: "completed", usage } }
  ])
}

/** The checker's reply as OpenAI streams one. */
function openAiVerdict(): RecordedExchange {
  const usage = { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12, total_tokens: 912 }
  return streamed(OPENAI_REPLIES, [
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: NOT_STATED },
    { type: "response.completed", response: { status: "completed", usage } }
  ])
}

/** How Anthropic ends a reply it refuses to go on with: under no policy it names here. */
const REFUSED = { stop_reason: "refusal", stop_details: { type: "refusal", category: null, explanation: null } }

/** The reply as Anthropic streams one: the message begins, its one block of text arrives, and the message ends with what it used. */
function anthropicReply(stopped: Record<string, unknown> = { stop_reason: "end_turn" }): RecordedExchange {
  return streamed(ANTHROPIC_REPLIES, [
    {
      type: "message_start",
      message: { id: "msg_made_up", type: "message", role: "assistant", content: [], usage: { input_tokens: 1_000, output_tokens: 1 } }
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: REPLY } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { ...stopped, stop_sequence: null }, usage: { output_tokens: 50 } },
    { type: "message_stop" }
  ])
}

/** The checker's reply as Anthropic streams one. */
function anthropicVerdict(): RecordedExchange {
  return streamed(ANTHROPIC_REPLIES, [
    {
      type: "message_start",
      message: { id: "msg_made_up_2", type: "message", role: "assistant", content: [], usage: { input_tokens: 900, output_tokens: 1 } }
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: NOT_STATED } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: "message_stop" }
  ])
}

/**
 * A core as it ships, holding the one key: started with no adapters of the test's own, so the ones its own table names are
 * built. Its network is the double that plays the recordings back.
 */
async function startedCore(key: "openai.apiKey" | "anthropic.apiKey", recordings: RecordedExchange[]) {
  const platform = createTestPlatform({ clock: clockAfter(SMALL_WORKSPACE), secrets: memorySecrets({ [key]: KEY }), recordings })
  const core = await startCore({ home: ownTempHome().home, platform, devMethods: true })
  onTestFinished(() => core.stop())
  const client = await connectCore({ socketPath: core.socketPath, client: "test" })
  onTestFinished(() => client.close())
  return { client, platform }
}

/** A core as it ships, which has loaded the small workspace. */
async function shippedCore(key: "openai.apiKey" | "anthropic.apiKey", recordings: RecordedExchange[]) {
  const { client, platform } = await startedCore(key, recordings)
  const lines: Line[] = []
  const done: EventParams<"answer.done">[] = []
  client.on("answer.line", ({ line }) => void lines.push(line))
  client.on("answer.done", (end) => void done.push(end))
  await client.subscribe(["answer.line", "answer.done"])
  const seeded = await client.call("dev.seed", { path: SMALL_WORKSPACE })
  expect(seeded.chunks).toBe(CHUNKS)
  return { client, platform, lines, done }
}

/** Lets the core's background work and its answers go on, without passing any time, until `finished` says so. */
async function until(platform: TestPlatform, finished: () => boolean | Promise<boolean>): Promise<void> {
  for (let turns = 0; turns < 2_000; turns++) {
    if (await finished()) return
    platform.clock.advance(0)
    await eventLoopTurn()
  }
  throw new Error("what the test waits for did not come about")
}

/** What the core asked of the network: each request's host and path, and the model its body names. */
function asked(platform: TestPlatform): { host: string; path: string; model: unknown }[] {
  return platform.http.requests.map(({ url, body }) => {
    const { host, pathname } = new URL(url)
    const sent: unknown = JSON.parse(body)
    return { host, path: pathname, model: typeof sent === "object" && sent !== null && "model" in sent ? sent.model : undefined }
  })
}

describe("a core started with the adapters it ships with", () => {
  test("holding an OpenAI key, embeds its chunks and answers through OpenAI's own adapter, at OpenAI's host alone", async () => {
    const recordings = [openAiEmbeddings(CHUNKS), openAiEmbeddings(1), openAiReply(), openAiVerdict()]
    const { client, platform, lines, done } = await shippedCore("openai.apiKey", recordings)
    await until(platform, async () => (await client.call("health", {})).vectors.embedded === CHUNKS)

    await client.call("answer.ask", { question: QUESTION })
    await until(platform, () => done.length > 0)

    expect(done).toMatchObject([{ outcome: "cited", legs: { exact: "ok", keyword: "ok", vector: "ok" } }])
    expect(lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: HEADLINE,
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "checking",
        reason: null,
        confirmed: false
      }
    ])
    expect(asked(platform)).toEqual([
      { host: "api.openai.com", path: "/v1/embeddings", model: "text-embedding-3-small" },
      { host: "api.openai.com", path: "/v1/embeddings", model: "text-embedding-3-small" },
      { host: "api.openai.com", path: "/v1/responses", model: "gpt-6.2-sol" },
      { host: "api.openai.com", path: "/v1/responses", model: "gpt-6-luna" }
    ])
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual(Array(4).fill(`Bearer ${KEY}`))
    expect(platform.allowList.hosts()).toEqual(["api.openai.com"])
    platform.http.assertAllUsed()
    expect(platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })

  test("holding an OpenAI key, keeps a reply the provider cut at its length without a count as a call whose cost is not known", async () => {
    const cutOff = streamed(OPENAI_REPLIES, [
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: REPLY },
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: null } }
    ])
    const recordings = [openAiEmbeddings(CHUNKS), openAiEmbeddings(1), cutOff, openAiVerdict()]
    const { client, platform, lines, done } = await shippedCore("openai.apiKey", recordings)
    await until(platform, async () => (await client.call("health", {})).vectors.embedded === CHUNKS)

    await client.call("answer.ask", { question: QUESTION })
    await until(platform, () => done.length > 0)

    const { usage } = await client.call("usage.summary", {})
    expect(done).toMatchObject([{ outcome: "cited" }])
    expect(lines.map((line) => line.text)).toEqual([HEADLINE])
    expect(usage.filter((row) => row.role === "answer.fast")).toMatchObject([{ calls: 1, inputTokens: 0, outputTokens: 0, costUsd: null }])
    platform.http.assertAllUsed()
  })

  test("holding an Anthropic key, answers through Anthropic's own adapter, at Anthropic's host alone, and embeds nothing", async () => {
    const { client, platform, lines, done } = await shippedCore("anthropic.apiKey", [anthropicReply(), anthropicVerdict()])

    await client.call("answer.ask", { question: QUESTION })
    await until(platform, () => done.length > 0)

    expect(done).toMatchObject([{ outcome: "cited", legs: { exact: "ok", keyword: "ok", vector: "off" } }])
    expect(lines).toEqual([
      {
        n: 1,
        kind: "headline",
        text: HEADLINE,
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "checking",
        reason: null,
        confirmed: false
      }
    ])
    expect(asked(platform)).toEqual([
      { host: "api.anthropic.com", path: "/v1/messages", model: "claude-sonnet-5-5" },
      { host: "api.anthropic.com", path: "/v1/messages", model: "claude-haiku-5-5" }
    ])
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual(Array(2).fill(`Bearer ${KEY}`))
    expect(platform.allowList.hosts()).toEqual(["api.anthropic.com"])
    platform.http.assertAllUsed()
    expect(await client.call("health", {})).toMatchObject({
      models: { answer: true, embedding: false },
      vectors: { embedded: 0, waiting: 0 }
    })
    expect(platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })

  // A refusal is the failure a provider sends as the end of a reply that had begun, so a line can be on screen before it.
  test("holding an Anthropic key, ends as failed an answer whose first line was shown before the provider refused the reply", async () => {
    const { client, platform, lines, done } = await shippedCore("anthropic.apiKey", [anthropicReply(REFUSED), anthropicVerdict()])

    const { answerId } = await client.call("answer.ask", { question: QUESTION })
    await until(platform, () => done.length > 0)

    const shown = {
      n: 1,
      kind: "headline",
      text: HEADLINE,
      citations: [1],
      screenOnly: false,
      general: false,
      meeting: false,
      confirmed: false
    }
    expect(done).toMatchObject([{ answerId, outcome: "failed", error: "provider_error" }])
    expect(lines).toEqual([{ ...shown, state: "checking", reason: null }])
    // The refusal ended the answer while its line was checked, so the line is read back as one nothing checked.
    expect(await client.call("answer.get", { answerId })).toMatchObject({
      state: "failed",
      error: "provider_error",
      lines: [{ ...shown, state: "not_confirmed", reason: "unavailable" }]
    })
    // The answer's call was made once, and is on the meter with what the provider counted of it. The check of its line was
    // cut off with the answer, before its reply was read: a call with no count.
    expect(asked(platform)).toEqual([
      { host: "api.anthropic.com", path: "/v1/messages", model: "claude-sonnet-5-5" },
      { host: "api.anthropic.com", path: "/v1/messages", model: "claude-haiku-5-5" }
    ])
    expect(await client.call("usage.summary", {})).toMatchObject({
      usage: [
        { role: "answer.fast", calls: 1, inputTokens: 1_000, outputTokens: 50 },
        { role: "classify", calls: 1, inputTokens: 0, outputTokens: 0, costUsd: null }
      ]
    })
    platform.logger.assertNoContent([KEY, QUESTION, HEADLINE])
  })
})

describe("a core started with the adapters it ships with, asked for a provider's models", () => {
  /** What the core asked of the network: each request's method and address, and the key it carried. */
  const sent = (platform: TestPlatform): unknown[][] =>
    platform.http.requests.map(({ method, url, headers }) => [method, url, headers.authorization])

  test("holding an OpenAI key, lists OpenAI's from one GET through OpenAI's own adapter, at OpenAI's host alone", async () => {
    const listed = (id: string, fields: object = {}) => ({ id, object: "model", created: 1796374800, owned_by: "system", ...fields })
    const page = { object: "list", data: [listed("gpt-6.2-sol"), listed("made-up-wombat-2", { shutdown_date: "2027-01-15" })] }
    const { client, platform } = await startedCore("openai.apiKey", [answeredGet(OPENAI_MODELS, 200, page)])

    const { models } = await client.call("models.list", { provider: "openai" })

    expect(models).toEqual([
      { id: "gpt-6.2-sol", name: "gpt-6.2-sol", kind: "answer", deprecated: false, priced: true },
      { id: "made-up-wombat-2", name: "made-up-wombat-2", kind: "other", deprecated: true, priced: false }
    ])
    expect(sent(platform)).toEqual([["GET", OPENAI_MODELS, `Bearer ${KEY}`]])
    expect(platform.allowList.hosts()).toEqual(["api.openai.com"])
    platform.http.assertAllUsed()
    expect(platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })

  test("holding an Anthropic key, lists Anthropic's from one GET through Anthropic's own adapter, at Anthropic's host alone", async () => {
    const listed = (id: string, displayName: string, lifecycle: string) => ({
      type: "model",
      id,
      display_name: displayName,
      created_at: "2026-10-01T00:00:00Z",
      lifecycle,
      capabilities: null
    })
    const data = [listed("claude-sonnet-5-5", "Made-up Sonnet", "active"), listed("made-up-potoroo-5", "Made-up Potoroo 5", "deprecated")]
    const page = { data, has_more: false, first_id: "claude-sonnet-5-5", last_id: "made-up-potoroo-5" }
    const { client, platform } = await startedCore("anthropic.apiKey", [answeredGet(ANTHROPIC_MODELS, 200, page)])

    const { models } = await client.call("models.list", { provider: "anthropic" })

    expect(models).toEqual([
      { id: "claude-sonnet-5-5", name: "Made-up Sonnet", kind: "answer", deprecated: false, priced: true },
      { id: "made-up-potoroo-5", name: "Made-up Potoroo 5", kind: "answer", deprecated: true, priced: false }
    ])
    expect(sent(platform)).toEqual([["GET", ANTHROPIC_MODELS, `Bearer ${KEY}`]])
    expect(platform.allowList.hosts()).toEqual(["api.anthropic.com"])
    platform.http.assertAllUsed()
    expect(platform.logger.records.filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })
})
