import { NO_QUESTION_HEARD } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createQueryEmbedder, createRetriever } from "../../src/index/retrieval"
import type { LlmRequest, LlmToolCall, ProviderName } from "../../src/models/types"
import { answerHandlers, createAnswers } from "../../src/server/answers"
import type { RpcServer } from "../../src/server/rpc"
import { settingsHandlers } from "../../src/server/settings"
import {
  appendMeetingLine,
  eraseAnswersFrom,
  finishAnswer,
  insertAnswer,
  insertMeeting,
  readAnswer,
  type Db,
  type MeetingChannel
} from "../../src/store/index"
import { confirming, isLineCheck } from "../../src/testing/index"
import { chunkTitled, DESIGN_TITLE, KICKOFF_TITLE, OWNER_TITLE, QUESTION, seededBench, upToDateOn, verdict } from "../answer/support"
import { ACCOUNT } from "../ingest/support"
import { errorOf, excerptTitled, greetedPeer, KEYWORD_LEGS, modelsOver, type Peer, requestOf, serveRpc, successOf } from "./support"

const ASKED_AT = "2026-12-04T15:00:00.000Z"
const ANSWER_EVENTS = ["answer.state", "answer.step", "answer.line", "answer.check", "answer.citations", "answer.done"]
const HEADLINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
const BULLET = "ENG-101 is In Review"
// On a clock that stands still, every stage of an answer takes no time at all.
const NO_TIME = { retrievalMs: 0, firstTextMs: 0, firstLineMs: 0, firstConfirmedMs: null, totalMs: 0 }
const NO_ANSWER = "no answer has that id"
// What a line says of its check as it is told, while the check is under way, and what it says of a check that found it not
// stated, which is what the stand-in answers a check nobody scripted.
const CHECKING = { state: "checking", reason: null }
const NOT_STATED = { state: "not_confirmed", reason: "not_stated" }

interface Told {
  method: string
  params: Record<string, unknown>
}

/**
 * The answer methods and the settings methods on a socket, over a store that holds a made-up billing migration, with the scripted
 * stand-in as the model that answers when the core holds its key. The connection has asked to hear every answer event. With
 * `followUp`, an answer the fast path could not give follows up with a deeper search, whose model always takes tools here.
 */
async function answering(keys: ProviderName[] = ["openai"], { followUp = false }: { followUp?: boolean } = {}) {
  const bench = await seededBench()
  const { models, providers } = modelsOver(bench, keys)
  const retrieve = createRetriever({ ...bench, models })
  // The server is made of the handlers, and the handlers of what publishes on the server.
  let publish: RpcServer["publish"] = () => {}
  // No session runs here: a meeting these tests ask in holds the lines they store, and nothing was heard beyond them.
  const saidTo = (): undefined => undefined
  const answers = createAnswers({
    ...bench,
    runner: models,
    retrieve,
    bringUpToDate: upToDateOn(bench),
    saidTo,
    publish: (event, params) => publish(event, params),
    ...(followUp ? { followUp: { embedQueries: createQueryEmbedder({ ...bench, models }), deepTakesTools: () => true } } : {})
  })
  const settings = settingsHandlers({ ...bench, configurationMayHaveChanged: () => {} })
  const { rpc, socketPath, logger } = await serveRpc({ ...answerHandlers({ ...bench, answers }), ...settings })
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

/** A call of a deeper search's search tool, as the stand-in tells it: these words, in every source and on every day. */
function searching(id: string, query: string): { call: LlmToolCall } {
  return { call: { id, name: "search", input: { query, sources: null, since: null, until: null } } }
}

/** A checker's reply that the first segment of the excerpt a line cites says otherwise than the line. */
function contradicting(request: LlmRequest): string[] {
  const cited = /^Cites: (E\d+)$/m.exec(request.messages.at(-1)?.text ?? "")?.[1]
  if (cited === undefined) throw new Error("the check is of no line that cites exactly one excerpt")
  return [verdict("CONTRADICTED", [], [`${cited}.1`])]
}

function ask(peer: Peer, question: string = QUESTION): Promise<string> {
  return askWith(peer, { question })
}

/** Calls answer.ask with these parameters, and returns the id of the answer the core began. */
async function askWith(peer: Peer, params: { question?: string; meetingId?: string }): Promise<string> {
  const answer = await peer.request(1, "answer.ask", params)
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
    const line = { citations: [n], screenOnly: false, ...CHECKING, confirmed: false }
    expect(told).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving", question: QUESTION } },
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
      { method: "answer.line", params: { answerId, line: { n: 1, kind: "headline", text: HEADLINE, ...line } } },
      { method: "answer.line", params: { answerId, line: { n: 2, kind: "bullet", text: BULLET, ...line } } },
      { method: "answer.state", params: { answerId, state: "checking" } },
      { method: "answer.check", params: { answerId, n: 1, ...NOT_STATED } },
      { method: "answer.check", params: { answerId, n: 2, ...NOT_STATED } },
      { method: "answer.done", params: { answerId, outcome: "cited", timings: NO_TIME, legs: KEYWORD_LEGS } }
    ])
    expect(answerId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    // The question was put once, and each of the two lines to the checker.
    expect(llm.requests.map(isLineCheck)).toEqual([false, true, true])
  })

  test("tells that the answer waits for its lines' checks when the reply has ended before them, and then what each check came to, before the end", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply).checkReplyAlways((request) => [{ pauseMs: 1_000 }, ...confirming(request)])

    const answerId = await ask(peer)
    const whileChecked: Told[] = []
    while (whileChecked.at(-1)?.params.state !== "checking") whileChecked.push((await peer.nextJson()) as Told)
    bench.clock.advance(1_000)
    const afterwards = await toldUntilDone(peer)

    expect(whileChecked.map((event) => event.method)).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.line",
      "answer.state"
    ])
    expect(afterwards).toEqual([
      { method: "answer.check", params: { answerId, n: 1, state: "confirmed", reason: "supported" } },
      { method: "answer.check", params: { answerId, n: 2, state: "confirmed", reason: "supported" } },
      {
        method: "answer.done",
        params: { answerId, outcome: "cited", timings: { ...NO_TIME, firstConfirmedMs: 1_000, totalMs: 1_000 }, legs: KEYWORD_LEGS }
      }
    ])
  })

  test("tells a line that its check finds against as withdrawn, once settings.set has turned that on: answer.get then reads the line back under its number, with nothing of what it said or cited", async () => {
    const { bench, llm, peer } = await answering()
    await peer.request("setting", "settings.set", { changes: { "answer.withdraw": true } })
    llm.reply((request) => [
      `${HEADLINE} [E${excerptTitled(request, OWNER_TITLE)}]\n`,
      `- The cap on webhook retries is 3 [E${excerptTitled(request, DESIGN_TITLE)}]\n`
    ])
    llm.checkReply(confirming).checkReply(contradicting)

    const answerId = await ask(peer)
    const told = (await toldUntilDone(peer)).filter((event) => event.method !== "answer.state")
    const read = await peer.request(2, "answer.get", { answerId })

    const ticket = numberOf(llm, OWNER_TITLE)
    const confirmed = { citations: [ticket], screenOnly: false, state: "confirmed", reason: "supported", confirmed: true }
    const withdrawn = { text: "", citations: [], screenOnly: false, state: "withdrawn", reason: "contradicted", confirmed: false }
    expect(told.map((event) => event.method)).toEqual([
      "answer.citations",
      "answer.line",
      "answer.citations",
      "answer.line",
      "answer.check",
      "answer.check",
      "answer.done"
    ])
    expect(told.slice(4)).toEqual([
      { method: "answer.check", params: { answerId, n: 1, state: "confirmed", reason: "supported" } },
      { method: "answer.check", params: { answerId, n: 2, state: "withdrawn", reason: "contradicted" } },
      { method: "answer.done", params: { answerId, outcome: "cited", timings: { ...NO_TIME, firstConfirmedMs: 0 }, legs: KEYWORD_LEGS } }
    ])
    expect(read).toMatchObject({
      result: {
        state: "cited",
        lines: [
          { n: 1, kind: "headline", text: HEADLINE, ...confirmed },
          { n: 2, kind: "bullet", ...withdrawn }
        ],
        citations: [{ n: ticket, chunkId: chunkTitled(bench.db, OWNER_TITLE), source: "linear" }]
      }
    })
    expect(JSON.stringify(read)).not.toContain("webhook retries")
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
      { n: 1, kind: "bullet", text: "Dual-write runs for two weeks", citations, screenOnly: false, ...CHECKING, confirmed: false },
      { n: 2, kind: "bullet", text: "The cap on webhook retries is 3", citations, screenOnly: false, ...CHECKING, confirmed: false }
    ])
    expect(told.at(-1)?.params).toMatchObject({ outcome: "conflicting" })
  })

  test("ends as not recorded, with the reason, when nothing in the store matches the question: no model is asked", async () => {
    const { llm, peer } = await answering()

    const answerId = await ask(peer, "What is the budget?")

    expect(await toldUntilDone(peer)).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving", question: "What is the budget?" } },
      {
        method: "answer.done",
        params: {
          answerId,
          outcome: "not_recorded",
          reason: "nothing_found",
          timings: { retrievalMs: 0, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 0 },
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

  test("tells that an answer follows up with a deeper search, then each step of it as its call ends, and answer.get then gives the steps it stored", async () => {
    const { llm, peer } = await answering(["openai"], { followUp: true })
    llm.reply(["NEEDS_DEEP\n"])
    llm.reply([searching("call-1", "ledger service"), searching("call-2", "webhook retries")])
    llm.reply(["NOT_RECORDED\n"])

    const answerId = await ask(peer)
    const told = await toldUntilDone(peer)
    const read = await peer.request(2, "answer.get", { answerId })

    // The first search sent the model the issue and the design, so each search finds one excerpt it was shown before.
    const steps = [
      { round: 1, tool: "search", say: "ledger service", found: 1 },
      { round: 1, tool: "search", say: "webhook retries", found: 1 }
    ]
    expect(told).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving", question: QUESTION } },
      { method: "answer.state", params: { answerId, state: "generating" } },
      { method: "answer.state", params: { answerId, state: "following_up" } },
      ...steps.map((step) => ({ method: "answer.step", params: { answerId, step } })),
      { method: "answer.state", params: { answerId, state: "generating" } },
      {
        method: "answer.done",
        params: {
          answerId,
          outcome: "not_recorded",
          reason: "model_said_so",
          timings: { ...NO_TIME, firstLineMs: null },
          legs: KEYWORD_LEGS
        }
      }
    ])
    expect(read).toMatchObject({ result: { state: "not_recorded", reason: "model_said_so", lines: [], trail: steps } })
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
        timings: { retrievalMs: 0, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 0 },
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

describe("answer.ask with the meeting the question is asked in", () => {
  /** One line of the made-up meeting: who said it, what, and when it ended on the meeting's clock. */
  type Said = [channel: MeetingChannel, text: string, endMs: number]

  const MEETING = "meeting-1"
  const ON_TRACK = "Is the billing migration on track?"
  const SAYS_SO = "Sam Whitlock says so."
  const WHO = "Who owns it?"
  const SPOKEN = [ON_TRACK, SAYS_SO, WHO, "Sam Whitlock", "on track", "billing", "migration"]

  /** Stores a meeting that holds these lines, numbered in the order given. */
  function hold(db: Db, lines: readonly Said[]): void {
    insertMeeting(db, { id: MEETING, title: "Billing sync", startedAt: ASKED_AT, keep: true })
    lines.forEach(([channel, text, endMs], index) => {
      const line = { meetingId: MEETING, seq: index + 1, channel, startMs: Math.max(0, endMs - 900), endMs, text, words: null }
      appendMeetingLine(db, { ...line, echo: false, createdAt: ASKED_AT })
    })
  }

  /** What the one request the stand-in was sent holds after the evidence, line by line, without the notice of the conversation. */
  function afterTheEvidence(llm: { requests: readonly LlmRequest[] }): string[] {
    const lines = (llm.requests[0]?.messages[0]?.text ?? "").split("\n")
    return lines.slice(lines.lastIndexOf("</evidence>") + 3)
  }

  function answersStored(db: Db): number {
    return db.get<{ answers: number }>("SELECT count(*) AS answers FROM answer")?.answers ?? -1
  }

  test("sends the model the conversation so far with a question about it, and searches with the other side's line: alone, the question finds nothing", async () => {
    const { bench, llm, peer } = await answering()
    hold(bench.db, [
      ["system", ON_TRACK, 4_000],
      ["microphone", SAYS_SO, 7_000]
    ])
    llm.reply(["NOT_RECORDED\n"])

    const alone = await ask(peer, WHO)
    const toldAlone = await toldUntilDone(peer)
    const inMeeting = await askWith(peer, { question: WHO, meetingId: MEETING })
    const toldInMeeting = await toldUntilDone(peer)

    expect(toldAlone.map((event) => event.method)).toEqual(["answer.state", "answer.done"])
    expect(toldAlone.at(-1)?.params).toMatchObject({ answerId: alone, outcome: "not_recorded", reason: "nothing_found" })
    expect(toldInMeeting[0]).toEqual({ method: "answer.state", params: { answerId: inMeeting, state: "retrieving", question: WHO } })
    expect(toldInMeeting.at(-1)?.params).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(llm.requests).toHaveLength(1)
    expect(numberOf(llm, KICKOFF_TITLE)).toBeGreaterThan(0)
    expect(afterTheEvidence(llm)).toEqual([
      "<conversation>",
      `Them: ${ON_TRACK}`,
      `You: ${SAYS_SO}`,
      "</conversation>",
      "",
      `Question: ${WHO}`
    ])
    expect(readAnswer(bench.db, inMeeting)).toMatchObject({ meetingId: MEETING, question: WHO, trigger: "typed" })
    expect(readAnswer(bench.db, alone)).toMatchObject({ meetingId: null, question: WHO, trigger: "typed" })
  })

  test("takes the other side's last line as the question when the call brings none, and says with the first stage which it took", async () => {
    const { bench, llm, peer } = await answering()
    hold(bench.db, [
      ["system", "Thanks for joining, everyone.", 2_000],
      ["system", ON_TRACK, 4_000],
      ["microphone", SAYS_SO, 7_000]
    ])
    llm.reply(["NOT_RECORDED\n"])

    const answerId = await askWith(peer, { meetingId: MEETING })
    const told = await toldUntilDone(peer)

    expect(told.slice(0, 2)).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving", question: ON_TRACK } },
      { method: "answer.state", params: { answerId, state: "generating" } }
    ])
    expect(afterTheEvidence(llm).at(-1)).toBe(`Question: ${ON_TRACK}`)
    expect(readAnswer(bench.db, answerId)).toMatchObject({ meetingId: MEETING, question: ON_TRACK, trigger: "manual" })
    expect(await peer.request(2, "answer.get", { answerId })).toMatchObject({ result: { question: ON_TRACK, state: "not_recorded" } })
  })

  test("refuses a call that brings no question for a meeting whose only lines are the user's own, with the key an interface has words for", async () => {
    const { bench, llm, peer } = await answering()
    hold(bench.db, [
      ["microphone", "Do we know who owns the billing migration?", 4_000],
      ["microphone", SAYS_SO, 7_000]
    ])

    const refusal = await peer.request(1, "answer.ask", { meetingId: MEETING })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "the other side said nothing in the meeting's last two minutes to take as the question", {
        messageKey: NO_QUESTION_HEARD
      })
    )
    expect(answersStored(bench.db)).toBe(0)
    expect(llm.requests).toEqual([])
    expect(peer.unread()).toEqual([])
  })

  test("answers not_found for an id no meeting has, with a question or without one, and stores nothing", async () => {
    const { bench, llm, peer } = await answering()
    hold(bench.db, [["system", ON_TRACK, 4_000]])

    expect(await peer.request(1, "answer.ask", { question: WHO, meetingId: "wombat-value" })).toEqual(
      errorOf(1, "not_found", "no meeting has that id")
    )
    expect(await peer.request(2, "answer.ask", { meetingId: "wombat-value" })).toEqual(errorOf(2, "not_found", "no meeting has that id"))
    expect(answersStored(bench.db)).toBe(0)
    expect(llm.requests).toEqual([])
  })

  test("refuses a call that names neither a question nor a meeting as invalid_params, and says where it falls short", async () => {
    const { bench, peer } = await answering()

    expect(await peer.request(1, "answer.ask", {})).toEqual(
      errorOf(1, "invalid_params", "answer.ask params are invalid: question: custom", {
        details: { issues: [{ path: ["question"], code: "custom" }] }
      })
    )
    expect(answersStored(bench.db)).toBe(0)
  })

  test("writes nothing of the conversation, nor of the question it took from it, to a log: not for an answer, and not for a refusal", async () => {
    const { bench, llm, peer, logs } = await answering()
    hold(bench.db, [
      ["system", ON_TRACK, 4_000],
      ["microphone", SAYS_SO, 7_000],
      ["system", WHO, 9_000]
    ])
    llm.reply(ownerReply)
    llm.reply(["NOT_RECORDED\n"])

    await askWith(peer, { meetingId: MEETING })
    await toldUntilDone(peer)
    await askWith(peer, { question: QUESTION, meetingId: MEETING })
    await toldUntilDone(peer)
    bench.db.run("DELETE FROM meeting_segment WHERE channel = 'system'")
    const refusal = await peer.request(2, "answer.ask", { meetingId: MEETING })

    expect(refusal).toMatchObject({ error: { data: { code: "invalid_params", messageKey: NO_QUESTION_HEARD } } })
    expect(JSON.stringify(refusal)).not.toMatch(/Whitlock|billing|track/i)
    // Each answer's own request holds the conversation. The checks of the first answer's two lines, sent between them, hold none of it.
    expect(llm.requests.map((request) => request.messages[0]?.text.includes(`You: ${SAYS_SO}`))).toEqual([true, false, false, true])
    for (const log of logs) log.assertNoContent([...SPOKEN, QUESTION, "conversation", "Brandt", "Okafor", "ENG-101"])
  })
})

describe("answer.cancel", () => {
  test("stops an answer that is being worked out: it ends as cancelled, which is told before the call is answered", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const answerId = await ask(peer)
    const shown = [await peer.nextJson(), await peer.nextJson(), await peer.nextJson(), await peer.nextJson(), await peer.nextJson()]

    peer.sendJson(requestOf(2, "answer.cancel", { answerId }))
    const [end, answer] = [await peer.nextJson(), await peer.nextJson()]

    expect(shown.map((event) => (event as Told).method)).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.check"
    ])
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
    // Each is told of five times while its reply pauses: its two stages, its source, its first line and what that line's check came to.
    for (let events = 0; events < 10; events++) await peer.nextJson()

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
          { n: 1, kind: "headline", text: HEADLINE, citations: [n], screenOnly: false, ...NOT_STATED, confirmed: false },
          { n: 2, kind: "bullet", text: BULLET, citations: [n], screenOnly: false, ...NOT_STATED, confirmed: false }
        ],
        citations: [{ n, chunkId: chunkTitled(bench.db, OWNER_TITLE), source: "linear" }],
        timings: NO_TIME,
        verdict: "right",
        trail: []
      })
    )
  })

  test("answers with what the check of each line came to, under the line's number: a line the checker found stated is confirmed", async () => {
    const { llm, peer } = await answering()
    llm.reply(ownerReply).checkReplyAlways(confirming)
    const answerId = await ask(peer)
    await toldUntilDone(peer)
    const n = numberOf(llm, OWNER_TITLE)

    const confirmed = { citations: [n], screenOnly: false, state: "confirmed", reason: "supported", confirmed: true }
    expect(await peer.request(2, "answer.get", { answerId })).toMatchObject({
      result: {
        state: "cited",
        lines: [
          { n: 1, kind: "headline", text: HEADLINE, ...confirmed },
          { n: 2, kind: "bullet", text: BULLET, ...confirmed }
        ]
      }
    })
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
    for (let events = 0; events < 5; events++) await peer.nextJson()

    expect(await peer.request(2, "answer.get", { answerId })).toMatchObject({
      result: { state: "running", reason: null, error: null, lines: [], citations: [], timings: null, verdict: null }
    })
  })

  test("answers with the steps of an answer's deeper search as they are stored, in the order they ran, and with none once they are erased", async () => {
    const { bench, peer } = await answering()
    const trail = [
      { round: 1, tool: "search", say: "billing migration owner", found: 3 },
      { round: 2, tool: "read", say: OWNER_TITLE, found: 2 }
    ] as const
    const ticket = { accountId: ACCOUNT, source: "linear", objectId: "issue-101" }
    const answerId = "answer-searched"
    insertAnswer(bench.db, { id: answerId, meetingId: null, askedAt: ASKED_AT, trigger: "typed", question: QUESTION, promptVersion: "p" })
    finishAnswer(bench.db, answerId, {
      state: "not_recorded",
      reason: "model_said_so",
      text: null,
      lines: null,
      checkVersion: null,
      timings: NO_TIME,
      citations: [],
      objects: [ticket],
      trail
    })
    const stored = await peer.request(2, "answer.get", { answerId })

    eraseAnswersFrom(bench.db, ticket)

    const ended = {
      answerId,
      askedAt: ASKED_AT,
      question: QUESTION,
      state: "not_recorded",
      reason: "model_said_so",
      error: null,
      lines: [],
      citations: [],
      timings: NO_TIME,
      verdict: null
    }
    expect(stored).toEqual(successOf(2, { ...ended, trail }))
    expect(await peer.request(3, "answer.get", { answerId })).toEqual(successOf(3, { ...ended, trail: [] }))
  })

  test("answers not_found for an id no answer has", async () => {
    const { peer } = await answering()

    expect(await peer.request(2, "answer.get", { answerId: "wombat-value" })).toEqual(errorOf(2, "not_found", NO_ANSWER))
  })
})
