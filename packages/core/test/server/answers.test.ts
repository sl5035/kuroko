import { describe, expect, test } from "vitest"
import { createRetriever } from "../../src/index/retrieval"
import type { LlmRequest, ProviderName } from "../../src/models/types"
import { answerHandlers, createAnswers } from "../../src/server/answers"
import type { RpcServer } from "../../src/server/rpc"
import { readAnswer } from "../../src/store/index"
import { chunkTitled, DESIGN_TITLE, OWNER_TITLE, QUESTION, seededBench } from "../answer/support"
import { errorOf, excerptTitled, greetedPeer, KEYWORD_LEGS, modelsOver, type Peer, requestOf, serveRpc, successOf } from "./support"

const ASKED_AT = "2026-12-04T15:00:00.000Z"
const ANSWER_EVENTS = ["answer.state", "answer.line", "answer.citations", "answer.done"]
const HEADLINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
const BULLET = "ENG-101 is In Review"
// On a clock that stands still, every stage of an answer takes no time at all.
const NO_TIME = { retrievalMs: 0, firstTextMs: 0, firstLineMs: 0, totalMs: 0 }
const NO_ANSWER = "no answer has that id"

interface Told {
  method: string
  params: Record<string, unknown>
}

/**
 * The answer methods on a socket, over a store that holds a made-up billing migration, with the scripted stand-in as
 * the model that answers when the core holds its key. The connection has asked to hear every answer event.
 */
async function answering(keys: ProviderName[] = ["openai"]) {
  const bench = await seededBench()
  const { models, providers } = modelsOver(bench, keys)
  const retrieve = createRetriever({ ...bench, models })
  // The server is made of the handlers, and the handlers of what publishes on the server.
  let publish: RpcServer["publish"] = () => {}
  const answers = createAnswers({ ...bench, runner: models, retrieve, publish: (event, params) => publish(event, params) })
  const { rpc, socketPath, logger } = await serveRpc(answerHandlers({ ...bench, answers }))
  publish = rpc.publish
  const peer = await greetedPeer(socketPath)
  await peer.request("listen", "events.subscribe", { topics: ANSWER_EVENTS })
  return { bench, answers, llm: providers.openai, peer, logs: [logger, bench.logger] }
}

/** The number the one request the stand-in was sent gives to the excerpt with this title: the number a reply cites it by. */
function numberOf(llm: { requests: readonly LlmRequest[] }, title: string): number {
  const [request] = llm.requests
  if (request === undefined) throw new Error("the stand-in was sent no request")
  return excerptTitled(request, title)
}

/** A reply that says who owns the migration, and under it how the ticket stands, each line citing the ticket. */
function ownerReply(request: LlmRequest): string[] {
  const ticket = `[E${excerptTitled(request, OWNER_TITLE)}]`
  return [`${HEADLINE} ${ticket}\n`, `- ${BULLET} ${ticket}\n`]
}

async function ask(peer: Peer, question: string = QUESTION): Promise<string> {
  const answer = await peer.request(1, "answer.ask", { question })
  if (typeof answer !== "object" || answer === null || !("result" in answer))
    throw new Error(`the question was refused: ${JSON.stringify(answer)}`)
  return (answer.result as { answerId: string }).answerId
}

/** What the connection is told from here on, up to the end of an answer. */
async function toldUntilDone(peer: Peer): Promise<Told[]> {
  const told: Told[] = []
  for (;;) {
    const event = (await peer.nextJson()) as Told
    told.push({ method: event.method, params: event.params })
    if (event.method === "answer.done") return told
  }
}

describe("answer.ask", () => {
  test("answers with the answer's id at once; the answer follows as events: its stages, its sources before the line that cites them, its lines and its end", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply)

    const answerId = await ask(peer)
    const told = await toldUntilDone(peer)

    const n = numberOf(llm, OWNER_TITLE)
    const line = { citations: [n], screenOnly: false, confirmed: false }
    expect(told).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving" } },
      { method: "answer.state", params: { answerId, state: "generating" } },
      {
        method: "answer.citations",
        params: {
          answerId,
          citations: [
            {
              n,
              chunkId: chunkTitled(bench.db, OWNER_TITLE),
              source: "linear",
              title: OWNER_TITLE,
              url: "https://tracker.example.test/issue/issue-101",
              ts: "2026-11-03T16:20:00.000Z"
            }
          ]
        }
      },
      { method: "answer.line", params: { answerId, line: { kind: "headline", text: HEADLINE, ...line } } },
      { method: "answer.line", params: { answerId, line: { kind: "bullet", text: BULLET, ...line } } },
      { method: "answer.done", params: { answerId, outcome: "cited", timings: NO_TIME, legs: KEYWORD_LEGS } }
    ])
    expect(answerId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(llm.requests).toHaveLength(1)
  })

  test("stores the question as typed by the user, under the id it answered with", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply)

    const answerId = await ask(peer)
    await toldUntilDone(peer)

    expect(readAnswer(bench.db, answerId)).toMatchObject({ question: QUESTION, trigger: "typed", askedAt: ASKED_AT, state: "cited" })
  })

  test("tells the sides of a conflict as bullets, under the outcome that says they disagree", async () => {
    const { llm, peer } = await answering()
    llm.reply((request) => {
      const design = `[E${excerptTitled(request, DESIGN_TITLE)}]`
      return ["CONFLICT\n", `- Dual-write runs for two weeks ${design}\n`, `- The cap on webhook retries is 3 ${design}\n`]
    })

    await ask(peer)
    const told = await toldUntilDone(peer)

    const citations = [numberOf(llm, DESIGN_TITLE)]
    expect(told.filter((event) => event.method === "answer.line").map((event) => event.params.line)).toEqual([
      { kind: "bullet", text: "Dual-write runs for two weeks", citations, screenOnly: false, confirmed: false },
      { kind: "bullet", text: "The cap on webhook retries is 3", citations, screenOnly: false, confirmed: false }
    ])
    expect(told.at(-1)?.params).toMatchObject({ outcome: "conflicting" })
  })

  test("ends as not recorded, with the reason, when nothing in the store matches the question: no model is asked", async () => {
    const { llm, peer } = await answering()

    const answerId = await ask(peer, "What is the budget?")

    expect(await toldUntilDone(peer)).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving" } },
      {
        method: "answer.done",
        params: {
          answerId,
          outcome: "not_recorded",
          reason: "nothing_found",
          timings: { retrievalMs: 0, firstTextMs: null, firstLineMs: null, totalMs: 0 },
          legs: KEYWORD_LEGS
        }
      }
    ])
    expect(llm.requests).toEqual([])
  })

  test("ends as not recorded when the model says the evidence does not answer the question", async () => {
    const { llm, peer } = await answering()
    llm.reply(["NOT_RECORDED\n"])

    await ask(peer)

    expect((await toldUntilDone(peer)).at(-1)?.params).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
  })

  test("ends as failed, with the error that says no model is set up, while the core holds no key", async () => {
    const { bench, llm, peer } = await answering([])

    const answerId = await ask(peer)
    const told = await toldUntilDone(peer)

    expect(told.at(-1)).toEqual({
      method: "answer.done",
      params: {
        answerId,
        outcome: "failed",
        error: "not_configured",
        timings: { retrievalMs: 0, firstTextMs: null, firstLineMs: null, totalMs: 0 },
        legs: KEYWORD_LEGS
      }
    })
    expect(llm.requests).toEqual([])
    expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "failed", reason: "not_configured" })
  })

  test("writes nothing of the question, the evidence or the reply to a log", async () => {
    const { llm, peer, logs } = await answering()
    llm.reply(ownerReply)

    await ask(peer)
    await toldUntilDone(peer)

    for (const log of logs) log.assertNoContent(["billing", "migration", "Brandt", "Okafor", "ENG-101", "In Review", "ledger"])
  })
})

describe("answer.cancel", () => {
  test("stops an answer that is being worked out: it ends as cancelled, which is told before the call is answered", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const answerId = await ask(peer)
    const shown = [await peer.nextJson(), await peer.nextJson(), await peer.nextJson(), await peer.nextJson()]

    peer.sendJson(requestOf(2, "answer.cancel", { answerId }))
    const [end, answer] = [await peer.nextJson(), await peer.nextJson()]

    expect(shown.map((event) => (event as Told).method)).toEqual(["answer.state", "answer.state", "answer.citations", "answer.line"])
    expect(end).toMatchObject({ method: "answer.done", params: { answerId, outcome: "cancelled", legs: KEYWORD_LEGS } })
    expect(answer).toEqual(successOf(2, { cancelled: true }))
    expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "cancelled", text: `${HEADLINE} [E${numberOf(llm, OWNER_TITLE)}]` })
  })

  test("answers that nothing was stopped for an answer that has ended, and for an id no answer has", async () => {
    const { llm, peer } = await answering()
    llm.reply(ownerReply)
    const answerId = await ask(peer)
    await toldUntilDone(peer)

    expect(await peer.request(2, "answer.cancel", { answerId })).toEqual(successOf(2, { cancelled: false }))
    expect(await peer.request(3, "answer.cancel", { answerId: "wombat-value" })).toEqual(successOf(3, { cancelled: false }))
    expect(peer.unread()).toEqual([])
  })
})

describe("a core's answers", () => {
  test("can all be stopped at once, as a core that stops has to: each ends as cancelled and is told so", async () => {
    const { bench, answers, llm, peer } = await answering()
    llm.replyAlways((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const first = answers.ask({ question: QUESTION, trigger: "typed" })
    const second = answers.ask({ question: QUESTION, trigger: "typed" })
    // Each is told of four times before its reply pauses: its two stages, its source and its first line.
    for (let events = 0; events < 8; events++) await peer.nextJson()

    answers.cancelAll()
    const ends = [await peer.nextJson(), await peer.nextJson()]

    expect(ends.map((event) => (event as Told).params)).toEqual([
      expect.objectContaining({ answerId: first, outcome: "cancelled" }),
      expect.objectContaining({ answerId: second, outcome: "cancelled" })
    ])
    expect([readAnswer(bench.db, first)?.state, readAnswer(bench.db, second)?.state]).toEqual(["cancelled", "cancelled"])
    // Nothing is left to stop: an answer that has ended is known no more.
    answers.cancelAll()
    expect(await peer.request(9, "answer.cancel", { answerId: first })).toEqual(successOf(9, { cancelled: false }))
  })
})

describe("answer.feedback", () => {
  test("keeps what the user made of an answer, and a later verdict in place of the one before it", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply)
    const answerId = await ask(peer)
    await toldUntilDone(peer)

    const first = await peer.request(2, "answer.feedback", { answerId, verdict: "right" })
    const afterFirst = readAnswer(bench.db, answerId)?.verdict
    const second = await peer.request(3, "answer.feedback", { answerId, verdict: "wrong" })

    expect([first, second]).toEqual([successOf(2, {}), successOf(3, {})])
    expect([afterFirst, readAnswer(bench.db, answerId)?.verdict]).toEqual(["right", "wrong"])
    expect(bench.db.all("SELECT answer_id AS answerId, verdict, at FROM answer_feedback")).toEqual([
      { answerId, verdict: "wrong", at: ASKED_AT }
    ])
  })

  test("answers not_found for an id no answer has, and keeps nothing", async () => {
    const { bench, peer } = await answering()

    expect(await peer.request(2, "answer.feedback", { answerId: "wombat-value", verdict: "right" })).toEqual(
      errorOf(2, "not_found", NO_ANSWER)
    )
    expect(bench.db.all("SELECT * FROM answer_feedback")).toEqual([])
  })
})

describe("answer.get", () => {
  test("answers with an answer as it is stored: its question, how it ended, the lines that were shown and what they cite", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply)
    const answerId = await ask(peer)
    await toldUntilDone(peer)
    await peer.request(2, "answer.feedback", { answerId, verdict: "right" })
    const n = numberOf(llm, OWNER_TITLE)

    expect(await peer.request(3, "answer.get", { answerId })).toEqual(
      successOf(3, {
        answerId,
        askedAt: ASKED_AT,
        question: QUESTION,
        state: "cited",
        reason: null,
        error: null,
        lines: [
          { kind: "headline", text: HEADLINE, citations: [n], screenOnly: false, confirmed: false },
          { kind: "bullet", text: BULLET, citations: [n], screenOnly: false, confirmed: false }
        ],
        citations: [{ n, chunkId: chunkTitled(bench.db, OWNER_TITLE), source: "linear" }],
        timings: NO_TIME,
        verdict: "right"
      })
    )
  })

  test("answers with the reason of an answer that found nothing, and with the error of one that failed", async () => {
    const withKey = await answering()
    const notFound = await ask(withKey.peer, "What is the budget?")
    await toldUntilDone(withKey.peer)
    const withoutKey = await answering([])
    const failed = await ask(withoutKey.peer)
    await toldUntilDone(withoutKey.peer)

    expect(await withKey.peer.request(2, "answer.get", { answerId: notFound })).toMatchObject({
      result: { state: "not_recorded", reason: "nothing_found", error: null, lines: [], citations: [] }
    })
    expect(await withoutKey.peer.request(2, "answer.get", { answerId: failed })).toMatchObject({
      result: { state: "failed", reason: null, error: "not_configured", lines: [], citations: [] }
    })
  })

  test("answers with an answer that is still being worked out as running, with the lines shown so far left for its end", async () => {
    const { llm, peer } = await answering()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const answerId = await ask(peer)
    for (let events = 0; events < 4; events++) await peer.nextJson()

    expect(await peer.request(2, "answer.get", { answerId })).toMatchObject({
      result: { state: "running", reason: null, error: null, lines: [], citations: [], timings: null, verdict: null }
    })
  })

  test("answers not_found for an id no answer has", async () => {
    const { peer } = await answering()

    expect(await peer.request(2, "answer.get", { answerId: "wombat-value" })).toEqual(errorOf(2, "not_found", NO_ANSWER))
  })
})
