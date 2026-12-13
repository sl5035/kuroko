import { type MethodParams, NO_QUESTION_HEARD } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { AnswerEvent } from "../../src/answer/engine"
import { createRanker } from "../../src/index/ranking"
import { createQueryEmbedder } from "../../src/index/retrieval"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import type { LlmRequest, LlmToolCall, ProviderName } from "../../src/models/types"
import { answerHandlers, type Answers, createAnswers } from "../../src/server/answers"
import type { RpcServer } from "../../src/server/rpc"
import { settingsHandlers } from "../../src/server/settings"
import {
  appendMeetingLine,
  deleteAccountRows,
  eraseAnswersFrom,
  finishAnswer,
  insertAnswer,
  insertMeeting,
  isAnswerHidden,
  readAnswer,
  type Db,
  type MeetingChannel
} from "../../src/store/index"
import { confirming, FakeClock, isLineCheck, type ReplyStep } from "../../src/testing/index"
import {
  chunkTitled,
  DESIGN_DOCUMENT,
  DESIGN_TITLE,
  KICKOFF_MESSAGE,
  KICKOFF_TITLE,
  NOW,
  OWNER_ISSUE,
  OWNER_TITLE,
  QUESTION,
  seededBench,
  Told as Observed,
  upToDateOn,
  verdict
} from "../answer/support"
import { ACCOUNT, append, type Bench, deriveQueued, openBench, removal } from "../ingest/support"
import { OPEN_STANDING } from "../live/questions/support"
import {
  errorOf,
  eventLoopTurn,
  excerptTitled,
  greetedPeer,
  KEYWORD_LEGS,
  modelsOver,
  type Peer,
  requestOf,
  serveRpc,
  successOf
} from "./support"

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

/** What a press of Answer is handed in place of a new answer: nothing, until a test says otherwise. */
interface Adoption {
  /** The meetings each press of Answer was made in, in order. */
  pressed: string[]
  /** The answer a press of Answer in the meeting shows, if any. */
  adopt(meetingId: string): string | undefined
}

/**
 * The answer and settings methods on a socket, hearing every answer event, over `held` or a made-up billing migration, a scripted stand-in
 * answering while the core holds its key. With `followUp`, an answer the fast path could not give follows up, its model taking tools.
 */
async function answering(keys: ProviderName[] = ["openai"], { followUp = false, held }: { followUp?: boolean; held?: Bench } = {}) {
  const bench = held ?? (await seededBench())
  const { models, providers } = modelsOver(bench, keys)
  const retrieve = createRanker({ ...bench, models })
  // The server is made of the handlers, and the handlers of what publishes on the server.
  let publish: RpcServer["publish"] = () => {}
  // What the answers publish, kept as it is published: the connection hears the same a moment later.
  const published: { event: string; params: unknown }[] = []
  // No session runs here: a meeting these tests ask in holds the lines they store, and nothing was heard beyond them.
  const saidTo = (): undefined => undefined
  const answers = createAnswers({
    ...bench,
    runner: models,
    retrieve,
    bringUpToDate: upToDateOn(bench),
    saidTo,
    briefFor: () => undefined,
    publish(event, params) {
      published.push({ event, params })
      publish(event, params)
    },
    ...(followUp
      ? { followUp: { embedQueries: createQueryEmbedder({ ...bench, models }), deepTakesTools: () => true, budget: OPEN_STANDING } }
      : {})
  })
  const settings = settingsHandlers({ ...bench, configurationMayHaveChanged: () => {} })
  const adoption: Adoption = { pressed: [], adopt: () => undefined }
  const suggestions = {
    adoptHeard(meetingId: string): string | undefined {
      adoption.pressed.push(meetingId)
      return adoption.adopt(meetingId)
    }
  }
  const { rpc, socketPath, logger } = await serveRpc({ ...answerHandlers({ ...bench, answers, suggestions }), ...settings })
  publish = rpc.publish
  const peer = await greetedPeer(socketPath)
  await peer.request("listen", "events.subscribe", { topics: ANSWER_EVENTS })
  return { bench, answers, llm: providers.openai, peer, published, adoption, logs: [logger, bench.logger] }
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
async function askWith(peer: Peer, params: MethodParams<"answer.ask">): Promise<string> {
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

/** Sends a request and returns what the connection is told before its response, and the response, which comes last. */
async function toldUpToAnswer(peer: Peer, id: number, method: string, params: object): Promise<{ told: Told[]; response: unknown }> {
  peer.sendJson(requestOf(id, method, params))
  const told: Told[] = []
  for (;;) {
    const message = (await peer.nextJson()) as Told | { id: unknown }
    if ("id" in message && message.id === id) return { told, response: message }
    if ("method" in message) told.push({ method: message.method, params: message.params })
  }
}

describe("answer.ask", () => {
  test("answers with the answer's id at once; the answer follows as events: its stages, its sources before the line that cites them, its lines and its end", async () => {
    const { bench, llm, peer } = await answering()
    llm.reply(ownerReply)

    const answerId = await ask(peer)
    const told = await toldUntilDone(peer)

    const n = numberOf(llm, OWNER_TITLE)
    const line = { citations: [n], screenOnly: false, general: false, meeting: false, ...CHECKING, confirmed: false }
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
              ts: "2026-11-03T16:20:00.000Z",
              visibility: "public"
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

  // A private channel's excerpt and a direct message's are marked where an answer shows its sources.
  test("tells with each excerpt who can see it at its source: the kick-off of a private channel as private, the ticket as public", async () => {
    const bench = openBench(new FakeClock(NOW))
    append(bench, [OWNER_ISSUE, { ...KICKOFF_MESSAGE, visibility: "private" }, DESIGN_DOCUMENT])
    await deriveQueued(bench)
    const { llm, peer } = await answering(["openai"], { held: bench })
    llm.reply((request) => [
      `${HEADLINE} [E${excerptTitled(request, OWNER_TITLE)}]\n`,
      `- Maya Okafor is leading it [E${excerptTitled(request, KICKOFF_TITLE)}]\n`
    ])

    await ask(peer)
    const told = await toldUntilDone(peer)

    const cited = [
      { n: numberOf(llm, OWNER_TITLE), title: OWNER_TITLE, visibility: "public" },
      { n: numberOf(llm, KICKOFF_TITLE), title: KICKOFF_TITLE, visibility: "private" }
    ].sort((a, b) => a.n - b.n)
    expect(told.filter((event) => event.method === "answer.citations").at(-1)).toMatchObject({ params: { citations: cited } })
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
    const confirmed = {
      citations: [ticket],
      screenOnly: false,
      general: false,
      meeting: false,
      state: "confirmed",
      reason: "supported",
      confirmed: true
    }
    const withdrawn = {
      text: "",
      citations: [],
      screenOnly: false,
      general: false,
      meeting: false,
      state: "withdrawn",
      reason: "contradicted",
      confirmed: false
    }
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
      {
        n: 1,
        kind: "bullet",
        text: "Dual-write runs for two weeks",
        citations,
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      },
      {
        n: 2,
        kind: "bullet",
        text: "The cap on webhook retries is 3",
        citations,
        screenOnly: false,
        general: false,
        meeting: false,
        ...CHECKING,
        confirmed: false
      }
    ])
    expect(told.at(-1)?.params).toMatchObject({ outcome: "conflicting" })
  })

  test("ends as not recorded, with the reason, when nothing in the store matches the question and the model has no answer either: it is sent no excerpt", async () => {
    const { llm, peer } = await answering()
    llm.reply(["NOT_RECORDED\n"])

    const answerId = await ask(peer, "What is the budget?")

    expect(await toldUntilDone(peer)).toEqual([
      { method: "answer.state", params: { answerId, state: "retrieving", question: "What is the budget?" } },
      { method: "answer.state", params: { answerId, state: "generating" } },
      {
        method: "answer.done",
        params: {
          answerId,
          outcome: "not_recorded",
          reason: "nothing_found",
          timings: { retrievalMs: 0, firstTextMs: 0, firstLineMs: null, firstConfirmedMs: null, totalMs: 0 },
          legs: KEYWORD_LEGS
        }
      }
    ])
    expect(llm.requests.map((request) => request.messages[0]?.text.match(/^\[E\d+\]/gm) ?? [])).toEqual([[]])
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

  test("tells answers.changed of an answer whose end keeps none of the lines it told, its source having deleted the item they cite meanwhile", async () => {
    const { bench, llm, peer, published } = await answering()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 1_000 }, ...ownerReply(request).slice(1)])
    const answerId = await ask(peer)
    while (((await peer.nextJson()) as Told).method !== "answer.line") continue

    append(bench, [removal("tombstone", OWNER_ISSUE, "2026-12-04T14:59:00.000Z")])
    bench.clock.advance(1_000)
    await toldUntilDone(peer)

    expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "cited", text: null, lines: null })
    expect(published.map(({ event }) => event).slice(-2)).toEqual(["answer.done", "answers.changed"])
    expect(published.at(-1)).toEqual({ event: "answers.changed", params: { answerIds: [answerId] } })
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

  /** What the last request the stand-in was sent holds after the evidence, line by line, without the notice of the conversation. */
  function afterTheEvidence(llm: { requests: readonly LlmRequest[] }): string[] {
    const lines = (llm.requests.at(-1)?.messages[0]?.text ?? "").split("\n")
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
    llm.reply(["NOT_RECORDED\n"]).reply(["NOT_RECORDED\n"])

    const alone = await ask(peer, WHO)
    const toldAlone = await toldUntilDone(peer)
    const inMeeting = await askWith(peer, { question: WHO, meetingId: MEETING })
    const toldInMeeting = await toldUntilDone(peer)

    expect(toldAlone.at(-1)?.params).toMatchObject({ answerId: alone, outcome: "not_recorded", reason: "nothing_found" })
    expect(toldInMeeting[0]).toEqual({ method: "answer.state", params: { answerId: inMeeting, state: "retrieving", question: WHO } })
    expect(toldInMeeting.at(-1)?.params).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(llm.requests.map((request) => /^\[E\d+\]/m.test(request.messages[0]?.text ?? ""))).toEqual([false, true])
    expect(numberOf({ requests: llm.requests.slice(1) }, KICKOFF_TITLE)).toBeGreaterThan(0)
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

  test("say that one is being worked out from its ask until its end, and that none is once the one held up was cancelled", async () => {
    const { answers, llm, peer } = await answering()
    llm.reply(ownerReply)
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const before = answers.answering()

    answers.ask({ question: QUESTION, trigger: "typed" })
    const asked = answers.answering()
    await toldUntilDone(peer)
    const ended = answers.answering()
    const held = answers.ask({ question: QUESTION, trigger: "typed" })
    // Told of five times while its reply pauses: its two stages, its source, its first line and what that line's check came to.
    for (let events = 0; events < 5; events++) await peer.nextJson()
    const holding = answers.answering()
    answers.cancel(held)

    expect([before, asked, ended, holding, answers.answering()]).toEqual([false, true, false, true, false])
  })

  test("say that one is being worked out while its deeper search runs, and that none is once it has ended", async () => {
    const { answers, llm, peer } = await answering(["openai"], { followUp: true })
    llm.reply(["NEEDS_DEEP\n"])
    llm.reply([{ pauseMs: 60_000 }])

    const answerId = answers.ask({ question: QUESTION, trigger: "typed" })
    // Told of three times before its deeper search's first turn: its two stages, then that it follows up.
    const told = [await peer.nextJson(), await peer.nextJson(), await peer.nextJson()] as Told[]
    while (llm.requests.length < 2) await eventLoopTurn()
    const searching = answers.answering()
    answers.cancel(answerId)

    expect(told.map(({ params }) => params.state)).toEqual(["retrieving", "generating", "following_up"])
    // The first search's call offered no tools, the deeper search's turn did: that turn is what the reply holds up.
    expect(llm.requests.map(({ tools }) => tools !== undefined)).toEqual([false, true])
    expect([searching, answers.answering()]).toEqual([true, false])
  })

  test("say that one is being worked out while an answer prepared before anyone asked is, though it is not shown, and that none is once it has ended", async () => {
    const { bench, answers, llm, published } = await answering()
    const meetingId = "meeting-1"
    insertMeeting(bench.db, { id: meetingId, title: "Billing sync", startedAt: ASKED_AT, keep: true })
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])

    const observed = new Observed()
    const answerId = answers.prepare(QUESTION, meetingId, observed.sink)
    while (!observed.events.some((event) => event.type === "line")) await eventLoopTurn()
    const holding = answers.answering()
    const hidden = isAnswerHidden(bench.db, answerId)
    answers.eraseUnshown(meetingId)

    expect([holding, hidden, answers.answering()]).toEqual([true, true, false])
    expect(observed.events.at(-1)).toMatchObject({ type: "end", answerId, outcome: "cancelled" })
    expect(published).toEqual([])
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
          {
            n: 1,
            kind: "headline",
            text: HEADLINE,
            citations: [n],
            screenOnly: false,
            general: false,
            meeting: false,
            ...NOT_STATED,
            confirmed: false
          },
          {
            n: 2,
            kind: "bullet",
            text: BULLET,
            citations: [n],
            screenOnly: false,
            general: false,
            meeting: false,
            ...NOT_STATED,
            confirmed: false
          }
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

    const confirmed = {
      citations: [n],
      screenOnly: false,
      general: false,
      meeting: false,
      state: "confirmed",
      reason: "supported",
      confirmed: true
    }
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
    withKey.llm.reply(["NOT_RECORDED\n"])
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

describe("createAnswers, for an answer prepared before anyone asked", () => {
  const MEETING = "meeting-1"
  // The issue the answers cite: once it is deleted, nothing it says may reach a connection or a log.
  const ITEM_WORDS = [OWNER_TITLE, "Theo Brandt", "Maya Okafor", "invoice and payment writes", "In Review"]

  /** The answer methods, over a store that also holds the meeting the answers are prepared in, where the other side asked the question. */
  async function preparing() {
    const answered = await answering()
    const { db } = answered.bench
    insertMeeting(db, { id: MEETING, title: "Billing sync", startedAt: ASKED_AT, keep: true })
    appendMeetingLine(db, {
      meetingId: MEETING,
      seq: 1,
      channel: "system",
      startMs: 3_100,
      endMs: 4_000,
      text: QUESTION,
      words: null,
      echo: false,
      createdAt: ASKED_AT
    })
    return answered
  }

  /** Prepares an answer to the question the other side asked, with an observer that keeps what it is told of it. */
  function prepared(answers: Answers) {
    const observed = new Observed()
    return { answerId: answers.prepare(QUESTION, MEETING, observed.sink), observed }
  }

  /** Lets the answers be worked out until the observer has been told an event that `wanted` takes. */
  async function until(observed: Observed, wanted: (event: AnswerEvent) => boolean): Promise<void> {
    while (!observed.events.some(wanted)) await eventLoopTurn()
  }

  /** The outcomes of the calls to the answer model made for an answer, as the meter keeps them. */
  function answerModelCalls(db: Db, answerId: string): unknown[] {
    return db.all("SELECT outcome FROM model_call WHERE role = 'answer.fast' AND purpose_ref = ?", answerId)
  }

  test("stores a prepared answer as suggested and hidden, asks its model, and publishes nothing of it while it runs or after it ends", async () => {
    const { bench, answers, llm, published } = await preparing()
    llm.reply(ownerReply)

    const { answerId, observed } = prepared(answers)
    const whileRunning = { answer: readAnswer(bench.db, answerId), hidden: isAnswerHidden(bench.db, answerId) }
    const end = await observed.end(answerId)

    expect(whileRunning).toEqual({
      answer: expect.objectContaining({ meetingId: MEETING, trigger: "suggested", question: QUESTION, state: "running" }),
      hidden: true
    })
    expect(end).toMatchObject({ outcome: "cited" })
    expect([readAnswer(bench.db, answerId)?.state, isAnswerHidden(bench.db, answerId)]).toEqual(["cited", true])
    // The question was put to the answer model once, and each of the two lines to the checker.
    expect(llm.requests.map(isLineCheck)).toEqual([false, true, true])
    expect(observed.kinds(answerId)).toEqual(["state", "state", "citations", "line", "line", "state", "check", "check", "end"])
    expect(published).toEqual([])
  })

  test("answers not_found for it to answer.get, answer.feedback and answer.ask again, keeping no verdict and asking nothing", async () => {
    const { bench, answers, llm, peer } = await preparing()
    llm.reply(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    const refusals = [
      await peer.request(2, "answer.get", { answerId }),
      await peer.request(3, "answer.feedback", { answerId, verdict: "right" }),
      await peer.request(4, "answer.ask", { again: answerId })
    ]

    expect(refusals).toEqual([2, 3, 4].map((id) => errorOf(id, "not_found", NO_ANSWER)))
    expect(bench.db.all("SELECT * FROM answer_feedback")).toEqual([])
    expect(bench.db.all("SELECT id FROM answer")).toEqual([{ id: answerId }])
    expect(llm.requests.filter((request) => !isLineCheck(request))).toHaveLength(1)
  })

  test("shows a running prepared answer: what was told of it comes first, in order, from the stage that names its question, then the rest as it comes; answer.get then reads it", async () => {
    const { bench, answers, llm, peer, published } = await preparing()
    llm.reply(ownerReply).checkReplyAlways((request) => [{ pauseMs: 1_000 }, ...confirming(request)])
    const { answerId, observed } = prepared(answers)
    await until(observed, (event) => event.type === "state" && event.state === "checking")

    const shown = answers.reveal(answerId)
    const toldInside = published.map(({ event }) => event)
    bench.clock.advance(1_000)
    const told = await toldUntilDone(peer)
    const read = await peer.request(2, "answer.get", { answerId })

    const toldBefore = ["answer.state", "answer.state", "answer.citations", "answer.line", "answer.line", "answer.state"]
    expect(shown).toBe(true)
    expect(toldInside).toEqual(toldBefore)
    expect(told[0]).toEqual({ method: "answer.state", params: { answerId, state: "retrieving", question: QUESTION } })
    expect(told.map(({ method }) => method)).toEqual([...toldBefore, "answer.check", "answer.check", "answer.done"])
    // Once it is shown, its observer is told nothing more of it.
    expect(observed.kinds(answerId)).toEqual(["state", "state", "citations", "line", "line", "state"])
    expect(read).toMatchObject({
      result: {
        answerId,
        question: QUESTION,
        state: "cited",
        lines: [
          { n: 1, confirmed: true },
          { n: 2, confirmed: true }
        ]
      }
    })
  })

  test("shows one that has ended with every event through its end, its sources with each excerpt's address", async () => {
    const { bench, answers, llm, peer } = await preparing()
    llm.reply(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    const shown = answers.reveal(answerId)
    const told = await toldUntilDone(peer)

    const n = numberOf(llm, OWNER_TITLE)
    const line = { citations: [n], screenOnly: false, general: false, meeting: false, ...CHECKING, confirmed: false }
    expect(shown).toBe(true)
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
              ts: "2026-11-03T16:20:00.000Z",
              visibility: "public"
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
    expect(isAnswerHidden(bench.db, answerId)).toBe(false)
  })

  // The store keeps no line of an answer that told none, as of one an erasure emptied: a press of Answer for its line shows it.
  test("shows one that ended not recorded, having told no line, as it ended", async () => {
    const { bench, answers, llm, published } = await preparing()
    llm.reply(["NOT_RECORDED\n"])
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    const shown = answers.reveal(answerId)

    expect(shown).toBe(true)
    expect(published.at(0)).toEqual({ event: "answer.state", params: { answerId, state: "retrieving", question: QUESTION } })
    expect(published.at(-1)).toMatchObject({ event: "answer.done", params: { answerId, outcome: "not_recorded", reason: "model_said_so" } })
    expect(isAnswerHidden(bench.db, answerId)).toBe(false)
  })

  test("shows nothing for a typed answer, an id no answer has, or a prepared answer that was erased", async () => {
    const { answers, llm, peer, published } = await preparing()
    llm.replyAlways(ownerReply)
    const typed = answers.ask({ question: QUESTION, meetingId: MEETING, trigger: "typed" })
    await toldUntilDone(peer)
    const erased = prepared(answers)
    await erased.observed.end(erased.answerId)
    answers.eraseUnshown(MEETING)
    const publishedBefore = published.length

    const shown = [answers.reveal(typed), answers.reveal("wombat-value"), answers.reveal(erased.answerId)]

    expect(shown).toEqual([false, false, false])
    expect(published).toHaveLength(publishedBefore)
  })

  test.each([
    [
      "its source deleted the item its line cites",
      (bench: Bench) => void append(bench, [removal("tombstone", OWNER_ISSUE, "2026-12-04T15:01:00.000Z")])
    ],
    [
      "a step of its account's removal took what it copied",
      (bench: Bench) => void deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 })
    ]
  ])("shows nothing of a prepared answer that ended once an erasure took its words, and lets it go: %s", async (_erasure, erase) => {
    const { bench, answers, llm, published, logs } = await preparing()
    llm.reply(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    erase(bench)
    const shown = answers.reveal(answerId)

    expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "cited", text: null, lines: null })
    expect(shown).toBe(false)
    expect(answers.reveal(answerId)).toBe(false)
    expect(published).toEqual([])
    for (const log of logs) log.assertNoContent(ITEM_WORDS)
  })

  test("lets go of what it kept of a prepared answer it refused: nothing of it is told after, even once the store holds its lines again", async () => {
    const { bench, answers, llm, published } = await preparing()
    llm.reply(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)
    const stored = bench.db.get<{ text: string | null; lines: string | null }>(
      "SELECT text, lines_json AS lines FROM answer WHERE id = ?",
      answerId
    )

    deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 })
    const refused = answers.reveal(answerId)
    // Written back by the test alone, as no path of the core does: only what the core still kept in memory could then tell it.
    bench.db.run("UPDATE answer SET text = ?, lines_json = ? WHERE id = ?", stored?.text ?? null, stored?.lines ?? null, answerId)

    expect(stored?.lines).not.toBeNull()
    expect({ refused, later: answers.reveal(answerId), published }).toEqual({ refused: false, later: false, published: [] })
  })

  test("shows nothing of a prepared answer that ended, and lets it go, once the user removed the account it copied from: before any step of the removal reaches its lines", async () => {
    const { bench, answers, llm, published, logs } = await preparing()
    llm.reply(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    // What removing an account does at once: the account is marked, and its rows go in later steps, its chunks first.
    disconnectAccount(bench, ACCOUNT)
    const shown = answers.reveal(answerId)

    expect(readAnswer(bench.db, answerId)?.lines).toHaveLength(2)
    expect(shown).toBe(false)
    expect(answers.reveal(answerId)).toBe(false)
    expect(published).toEqual([])
    for (const log of logs) log.assertNoContent(ITEM_WORDS)
  })

  // The store keeps nothing of what a withdrawn line said and names no object for such an answer, so no erasure reaches it there.
  test.each([
    [
      "its source then deleted the item it cites",
      (bench: Bench) => void append(bench, [removal("tombstone", OWNER_ISSUE, "2026-12-04T15:01:00.000Z")])
    ],
    ["nothing was deleted", () => {}]
  ])("shows nothing of a prepared answer that ended with every line it told withdrawn, and lets it go: %s", async (_after, erase) => {
    const { bench, answers, llm, published, peer } = await preparing()
    await peer.request("setting", "settings.set", { changes: { "answer.withdraw": true } })
    llm.reply((request) => [`${HEADLINE} [E${excerptTitled(request, OWNER_TITLE)}]\n`])
    llm.checkReply(contradicting)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)

    erase(bench)
    const shown = answers.reveal(answerId)

    const withdrawn = [{ n: 1, kind: "headline", state: "withdrawn", reason: "contradicted" }]
    expect(readAnswer(bench.db, answerId)).toMatchObject({ text: null, lines: withdrawn })
    const told = JSON.stringify(published)
    expect({ shown, told: ITEM_WORDS.filter((word) => told.includes(word)) }).toEqual({ shown: false, told: [] })
    expect(answers.reveal(answerId)).toBe(false)
  })

  test("shows nothing of a prepared answer whose item was deleted while it was worked out, once it has ended", async () => {
    const { bench, answers, llm, published, logs } = await preparing()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 1_000 }, ...ownerReply(request).slice(1)])
    const { answerId, observed } = prepared(answers)
    await until(observed, (event) => event.type === "line")

    append(bench, [removal("tombstone", OWNER_ISSUE, "2026-12-04T14:59:00.000Z")])
    bench.clock.advance(1_000)
    await observed.end(answerId)
    const shown = answers.reveal(answerId)

    expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "cited", text: null, lines: null })
    expect(shown).toBe(false)
    expect(answers.reveal(answerId)).toBe(false)
    expect(published).toEqual([])
    for (const log of logs) log.assertNoContent(ITEM_WORDS)
  })

  // The objects an answer was sent are stored only at its end, so until then nothing tells whether an erasure took what it said.
  test.each([
    [
      "its source deleted the item its line cites",
      (bench: Bench) => void append(bench, [removal("tombstone", OWNER_ISSUE, "2026-12-04T14:59:00.000Z")])
    ],
    ["the user removed the account it copied from", (bench: Bench) => disconnectAccount(bench, ACCOUNT)]
  ])(
    "shows a prepared answer still worked out as it stands, as a typed one, after an erasure took what it drew on; its end keeps no line, and answers.changed names it: %s",
    async (_erasure, erase) => {
      const { bench, answers, llm, peer, published } = await preparing()
      llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 1_000 }, ...ownerReply(request).slice(1)])
      const { answerId, observed } = prepared(answers)
      await until(observed, (event) => event.type === "line")

      erase(bench)
      const shown = answers.reveal(answerId)
      bench.clock.advance(1_000)
      const told = await toldUntilDone(peer)
      const read = await peer.request(2, "answer.get", { answerId })

      expect(shown).toBe(true)
      expect(told.find(({ method }) => method === "answer.line")?.params).toMatchObject({ answerId, line: { n: 1, text: HEADLINE } })
      expect(told.at(-1)).toMatchObject({ method: "answer.done", params: { answerId, outcome: "cited" } })
      expect(read).toMatchObject({ result: { answerId, state: "cited", lines: [] } })
      expect(readAnswer(bench.db, answerId)).toMatchObject({ state: "cited", text: null, lines: null })
      expect(published.filter(({ event }) => event === "answers.changed")).toEqual([
        { event: "answers.changed", params: { answerIds: [answerId] } }
      ])
    }
  )

  test("erases a meeting's unshown answers, stopping first one still worked out, and asks for the log file to be emptied; an erasure of none asks for nothing", async () => {
    const { bench, answers, llm, peer, published } = await preparing()
    llm.replyAlways(ownerReply)
    const shownOne = prepared(answers)
    await shownOne.observed.end(shownOne.answerId)
    answers.reveal(shownOne.answerId)
    await toldUntilDone(peer)
    const typed = answers.ask({ question: QUESTION, meetingId: MEETING, trigger: "typed" })
    await toldUntilDone(peer)
    // The seeded store already waits to read its issue's facts: only the jobs the erasures ask for are new.
    const queued = bench.db.all("SELECT kind FROM job")
    const erasedNone = answers.eraseUnshown(MEETING)
    const jobsAfterNone = bench.db.all("SELECT kind FROM job")
    const ended = prepared(answers)
    await ended.observed.end(ended.answerId)
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const running = prepared(answers)
    await until(running.observed, (event) => event.type === "line")
    const publishedBefore = published.length

    const erased = answers.eraseUnshown(MEETING)
    const endOfRunning = running.observed.events.at(-1)
    while (answerModelCalls(bench.db, running.answerId).length === 0) await eventLoopTurn()

    expect([erasedNone, jobsAfterNone]).toEqual([0, queued])
    expect(erased).toBe(2)
    expect(endOfRunning).toMatchObject({ type: "end", answerId: running.answerId, outcome: "cancelled" })
    expect(answerModelCalls(bench.db, running.answerId)).toEqual([{ outcome: "cancelled" }])
    expect(published).toHaveLength(publishedBefore)
    expect(
      bench.db
        .all<{ id: string }>("SELECT id FROM answer")
        .map(({ id }) => id)
        .sort()
    ).toEqual([shownOne.answerId, typed].sort())
    expect(bench.logger.records.filter(({ event }) => event === "unshown_erased")).toEqual([
      { level: "info", scope: "answer", event: "unshown_erased", fields: { meetingId: MEETING, answers: 2 } }
    ])
    expect(bench.db.all("SELECT kind FROM job")).toEqual([...queued, { kind: TRUNCATE_LOG_JOB }])
  })

  // One that told a line is refused by the store's read alone; one that told none, only because what was kept of it is gone.
  test("lets go of what it kept of the answers it erased: one stopped before it told a line is never shown after", async () => {
    const { answers, llm, published } = await preparing()
    llm.reply(() => [{ pauseMs: 60_000 }])
    const { answerId, observed } = prepared(answers)
    await until(observed, (event) => event.type === "state" && event.state === "generating")

    const erased = answers.eraseUnshown(MEETING)
    const shown = answers.reveal(answerId)

    expect(erased).toBe(1)
    expect(shown).toBe(false)
    expect(published).toEqual([])
  })

  test("publishes nothing of a prepared answer whose meeting is erased, whether it had ended or is stopped by the erasure, then or later", async () => {
    const { bench, answers, llm, published } = await preparing()
    llm.reply(ownerReply).reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const ended = prepared(answers)
    await ended.observed.end(ended.answerId)
    const running = prepared(answers)
    await until(running.observed, (event) => event.type === "line")

    answers.cancelAskedIn(MEETING)

    expect(running.observed.events.at(-1)).toMatchObject({ type: "end", outcome: "cancelled" })
    expect(readAnswer(bench.db, running.answerId)?.state).toBe("cancelled")
    expect([answers.reveal(ended.answerId), answers.reveal(running.answerId)]).toEqual([false, false])
    expect(published).toEqual([])
  })

  test("is what answer.ask that brings a meeting alone answers with when it was prepared for that line: told first, asking no model again; once it is shown, the same call asks a new manual answer, told through its end", async () => {
    const { bench, answers, llm, peer, adoption } = await preparing()
    llm.replyAlways(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)
    adoption.adopt = () => (answers.reveal(answerId) ? answerId : undefined)

    const pressed = await toldUpToAnswer(peer, 1, "answer.ask", { meetingId: MEETING })
    const pressedAgain = await askWith(peer, { meetingId: MEETING })
    const toldAgain = await toldUntilDone(peer)

    expect(pressed.response).toEqual(successOf(1, { answerId }))
    expect(pressed.told.map(({ method }) => method)).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.line",
      "answer.state",
      "answer.check",
      "answer.check",
      "answer.done"
    ])
    expect(pressed.told[0]).toEqual({ method: "answer.state", params: { answerId, state: "retrieving", question: QUESTION } })
    expect(pressed.told.map(({ params }) => params.answerId)).toEqual(pressed.told.map(() => answerId))
    expect(pressedAgain).not.toBe(answerId)
    expect(toldAgain.map(({ params }) => params.answerId)).toEqual(toldAgain.map(() => pressedAgain))
    expect(toldAgain.at(-1)).toMatchObject({ method: "answer.done", params: { answerId: pressedAgain, outcome: "cited" } })
    expect(readAnswer(bench.db, pressedAgain)).toMatchObject({ meetingId: MEETING, question: QUESTION, trigger: "manual" })
    // The prepared answer's question went to the answer model once, and the new one's once: each line went to the checker.
    expect(llm.requests.map(isLineCheck)).toEqual([false, true, true, false, true, true])
    expect(adoption.pressed).toEqual([MEETING, MEETING])
  })

  test("is never what answer.ask answers with for a question in words, an image of the screen or an answer asked again", async () => {
    const { bench, answers, llm, peer, adoption } = await preparing()
    llm.replyAlways(ownerReply)
    const { answerId, observed } = prepared(answers)
    await observed.end(answerId)
    adoption.adopt = () => (answers.reveal(answerId) ? answerId : undefined)

    const typed = await askWith(peer, { question: QUESTION, meetingId: MEETING })
    await toldUntilDone(peer)
    const aboutTheScreen = await askWith(peer, { meetingId: MEETING, image: { mediaType: "image/png", base64: "iVBORw0KGgoAAAAA" } })
    await toldUntilDone(peer)
    const askedAgain = await askWith(peer, { again: typed })
    await toldUntilDone(peer)

    expect(adoption.pressed).toEqual([])
    expect(new Set([answerId, typed, aboutTheScreen, askedAgain]).size).toBe(4)
    expect(isAnswerHidden(bench.db, answerId)).toBe(true)
    expect(llm.requests.filter((request) => !isLineCheck(request))).toHaveLength(4)
  })

  test("names its kind in its timing line, and tells its observer of a cancelled end inside cancel, publishing it to nobody", async () => {
    const { bench, answers, llm, published } = await preparing()
    llm.reply((request) => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }])
    const { answerId, observed } = prepared(answers)
    await until(observed, (event) => event.type === "line")

    const cancelled = answers.cancel(answerId)
    const endsWhenCancelReturned = observed.events.filter((event) => event.type === "end")

    expect(cancelled).toBe(true)
    expect(endsWhenCancelReturned).toMatchObject([{ answerId, outcome: "cancelled" }])
    expect(published).toEqual([])
    expect(bench.logger.records.filter(({ event }) => event === "timing")).toMatchObject([
      { scope: "answer", fields: { answerId, trigger: "suggested", outcome: "cancelled" } }
    ])
  })

  test("is stopped with every other answer as a core stops, shown or still held: each ends as cancelled, and only the shown one's end is told", async () => {
    const { bench, answers, llm, published } = await preparing()
    const pausingAfterItsFirstLine = (request: LlmRequest): ReplyStep[] => [...ownerReply(request).slice(0, 1), { pauseMs: 60_000 }]
    llm.reply(pausingAfterItsFirstLine).reply(pausingAfterItsFirstLine)
    const shownOne = prepared(answers)
    const heldOne = prepared(answers)
    await until(shownOne.observed, (event) => event.type === "line")
    await until(heldOne.observed, (event) => event.type === "line")
    answers.reveal(shownOne.answerId)

    answers.cancelAll()
    const states = [shownOne, heldOne].map(({ answerId }) => readAnswer(bench.db, answerId)?.state)

    expect(states).toEqual(["cancelled", "cancelled"])
    expect(published.filter(({ event }) => event === "answer.done")).toMatchObject([
      { params: { answerId: shownOne.answerId, outcome: "cancelled" } }
    ])
    expect(heldOne.observed.events.at(-1)).toMatchObject({ type: "end", answerId: heldOne.answerId, outcome: "cancelled" })
  })
})
