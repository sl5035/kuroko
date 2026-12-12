import { JSON_RPC_ERROR_RESPONSE_SCHEMA } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { wrapExcerpts } from "../../src/answer/evidence"
import { READ_TOOL, SEARCH_TOOL, TIMELINE_TOOL } from "../../src/answer/prompts/slow"
import { ProviderError, type LlmRequest, type LlmToolCall } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { confirming, type ReplyStep } from "../../src/testing/index"
import { clockAfter, greetedPeer, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { ownConnection, readEveryUnit, until } from "./support"

// Words whose search finds the kickoff, which states an owner and a due date of ENG-101 that the ticket's record has since replaced,
// and the design document, which states a cap on webhook retries that a later written decision replaced.
const QUERY = "ENG-101 webhook retries cap"
const QUESTION = "What is the cap on webhook retries?"
// The kickoff's label line as a search shows it with no mark, and the marks the fact timeline adds to it once every unit is read.
const KICK_OFF_LABEL = "source: slack · title: #billing-migration, 2026-10-01 09:45 · date: 2026-10-01 · visibility: public"
const KICK_OFF_MARKS = " · superseded: owner of ENG-101 on 2026-10-10, due date of ENG-101 on 2026-11-05"
const NOT_RECORDED: ReplyStep[] = ["NOT_RECORDED\n"]

/** A whole core with the small workspace loaded and a key for the scripted OpenAI, which nothing has read for claims. */
async function loadedCore() {
  const secrets = memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  const { accountId } = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return { ...testCore, db: ownConnection(testCore), accountId, llm: testCore.providers.openai }
}

/** A search the deeper search's model asks for, of these words in every source and on every day. */
function searching(id: string, query: string): { call: LlmToolCall } {
  return { call: { id, name: "search", input: { query, sources: null, since: null, until: null } } }
}

/** The turns of deeper searches the stand-in was sent, in order: the requests that offer tools. */
function deepTurns(requests: readonly LlmRequest[]): LlmRequest[] {
  return requests.filter((request) => request.tools !== undefined)
}

/** Every text the rounds a turn went back to its model with returned, one after another. */
function resultsIn(request: LlmRequest | undefined): string {
  return (request?.toolRounds ?? []).flatMap((round) => round.results.map(({ text }) => text)).join("\n")
}

describe("dev.deepAnswer on the small workspace with every unit read for claims", () => {
  test("offers only search and read when the timeline is withheld, and its tools show no record and no mark the fact timeline adds", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)
    testCore.llm.reply([searching("call-1", QUERY)]).reply(NOT_RECORDED)

    const answer = await testCore.client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read"] })

    const turns = deepTurns(testCore.llm.requests)
    const shown = resultsIn(turns[1])
    expect(turns.map(({ tools }) => tools?.map(({ name }) => name))).toEqual([
      ["search", "read"],
      ["search", "read"]
    ])
    expect(turns[0]?.tools).toEqual([SEARCH_TOOL, READ_TOOL])
    expect(shown).toContain(`] ${KICK_OFF_LABEL}\n`)
    expect(shown).not.toContain("superseded")
    expect(shown).not.toContain("record of")
    expect(answer).toMatchObject({ state: "not_recorded", reason: "model_said_so", error: null, lines: [], citations: [] })
    expect(answer.trail).toEqual([{ round: 1, tool: "search", say: QUERY, found: expect.any(Number) }])
  })

  test("with every tool, shows the same search's kickoff marked with the values the ticket's record replaced", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)
    testCore.llm.reply([searching("call-1", QUERY)]).reply(NOT_RECORDED)

    await testCore.client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read", "timeline"] })

    const turns = deepTurns(testCore.llm.requests)
    expect(turns[0]?.tools).toEqual([SEARCH_TOOL, READ_TOOL, TIMELINE_TOOL])
    expect(resultsIn(turns[1])).toContain(`] ${KICK_OFF_LABEL}${KICK_OFF_MARKS}\n`)
  })
})

describe("dev.deepAnswer on the small workspace", () => {
  test("starts with no first excerpts, answers with the lines that passed and what they cite, and stores no answer", async () => {
    const testCore = await loadedCore()
    const { db, llm, client } = testCore
    // The first chat excerpt the search showed, which the answer cites.
    let cited = 0
    llm.reply([searching("call-1", "webhook retries")])
    llm.reply((request) => {
      cited = Number(/^\[E(\d+)\] source: slack/m.exec(resultsIn(request))?.[1])
      return [`Webhook retries are capped [E${cited}]\n`, { end: { inputTokens: 900, outputTokens: 40 } }]
    })
    llm.checkReplyAlways(confirming)

    const answer = await client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read"] })

    const [first] = deepTurns(llm.requests)
    expect(first?.messages[0]?.text).toContain(`${wrapExcerpts([])}\n\nQuestion: ${QUESTION}`)
    expect(answer).toMatchObject({
      state: "cited",
      reason: null,
      error: null,
      lines: [{ n: 1, kind: "headline", text: "Webhook retries are capped", citations: [cited], state: "confirmed", confirmed: true }]
    })
    expect(cited).toBeGreaterThan(0)
    expect(answer.citations).toEqual([{ n: cited, chunkId: expect.any(String), source: "slack" }])
    expect(db.all("SELECT id FROM answer")).toEqual([])
    expect(db.all("SELECT DISTINCT actor, purpose_ref AS purposeRef FROM read_audit")).toEqual([
      { actor: "answer", purposeRef: answer.answerId }
    ])
  })

  test("meters every call it makes as asked work under its id, and answers with what each used and the time it took", async () => {
    const testCore = await loadedCore()
    const { db, llm, client, platform } = testCore
    llm.reply([searching("call-1", "webhook retries"), { pauseMs: 1_200 }, { end: { inputTokens: 700, outputTokens: 30 } }])
    llm.reply([...NOT_RECORDED, { end: { inputTokens: 1_100, outputTokens: 5 } }])
    const before = platform.clock.monotonic()

    const asking = client.call("dev.deepAnswer", { question: QUESTION, tools: ["search"] })
    await until(testCore, () => llm.requests.length === 1)
    platform.clock.advance(1_200)
    const answer = await asking

    expect(answer.calls).toEqual([
      { role: "answer.deep", model: "gpt-6.2-sol", inputTokens: 700, outputTokens: 30, costUsd: expect.any(Number) },
      { role: "embed", model: expect.any(String), inputTokens: expect.any(Number), outputTokens: 0, costUsd: expect.any(Number) },
      { role: "answer.deep", model: "gpt-6.2-sol", inputTokens: 1_100, outputTokens: 5, costUsd: expect.any(Number) }
    ])
    expect(db.all("SELECT DISTINCT budget, purpose_ref AS purposeRef FROM model_call WHERE purpose_ref IS NOT NULL")).toEqual([
      { budget: "asked", purposeRef: answer.answerId }
    ])
    expect(answer.ms).toBe(platform.clock.monotonic() - before)
    expect(answer.ms).toBeGreaterThanOrEqual(1_200)
    expect(await client.call("dev.answerCalls", { answerId: answer.answerId })).toEqual({ calls: answer.calls })
  })

  test("ends as failed with what the provider failed with", async () => {
    const testCore = await loadedCore()
    testCore.llm.reply([{ fail: new ProviderError("openai", "rate_limited") }])

    const answer = await testCore.client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read"] })

    expect(answer).toMatchObject({ state: "failed", reason: null, error: "rate_limited", lines: [], citations: [], trail: [] })
  })

  test("ends as unavailable, asking no model, where no key serves deep answers", async () => {
    const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
    await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })

    const answer = await testCore.client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read"] })

    expect(answer).toMatchObject({ state: "not_recorded", reason: "deep_unavailable", lines: [], calls: [], trail: [] })
    expect(testCore.providers.openai.requests).toEqual([])
  })

  test("writes nothing of the question, the excerpts or the answer to the log", async () => {
    const testCore = await loadedCore()
    testCore.llm.reply([searching("call-1", "webhook retries")]).reply(["Webhook retries are capped [E1]\n"])

    await testCore.client.call("dev.deepAnswer", { question: QUESTION, tools: ["search", "read"] })

    testCore.platform.logger.assertNoContent(["cap on webhook", "webhook retries", "Webhook retries are capped"])
  })

  test("is refused with invalid_params for a tool named twice", async () => {
    const testCore = await loadedCore()
    const peer = await greetedPeer(testCore.core.socketPath)

    const refusal = JSON_RPC_ERROR_RESPONSE_SCHEMA.parse(
      await peer.request(1, "dev.deepAnswer", { question: QUESTION, tools: ["read", "read"] })
    )

    expect(refusal.error.data.code).toBe("invalid_params")
  })
})

describe("dev.answerCalls", () => {
  test("lists the calls made for an answer that was asked, and none for an id no answer has", async () => {
    const testCore = await loadedCore()
    const { client, llm } = testCore
    const ended = new Set<string>()
    client.on("answer.done", ({ answerId }) => void ended.add(answerId))
    await client.subscribe(["answer.done"])
    llm.reply(["NOT_RECORDED\n", { end: { inputTokens: 640, outputTokens: 3 } }])

    const { answerId } = await client.call("answer.ask", { question: QUESTION })
    await until(testCore, () => ended.has(answerId))

    expect(await client.call("dev.answerCalls", { answerId })).toEqual({
      calls: [{ role: "answer.fast", model: "gpt-6.2-sol", inputTokens: 640, outputTokens: 3, costUsd: expect.any(Number) }]
    })
    expect(await client.call("dev.answerCalls", { answerId: "made-up-answer" })).toEqual({ calls: [] })
  })
})
