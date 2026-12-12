import type { Client, EventParams, MethodResult } from "@kuroko/protocol"
import type { Asked } from "./answer"
import { openExcerpt } from "./evidence"
import type { AnswerLine, Citation, CoreVersionName } from "./line"

/** Puts a question to a version that a core answers by itself, and returns the line of the answers file. */
export interface CoreAnswerer {
  answer(version: CoreVersionName, asked: Asked): Promise<AnswerLine>
}

type Done = EventParams<"answer.done">
type Calls = MethodResult<"dev.answerCalls">["calls"]

/** How an answer on a core ended, as answer.get and dev.deepAnswer both tell it. */
interface Ending extends Pick<MethodResult<"answer.get">, "state" | "reason" | "error" | "lines"> {
  citations: readonly { chunkId: string }[]
}

// With the timeline's tool withheld, nothing the deeper search is shown comes from the fact timeline.
const AGENT_TOOLS = ["search", "read"] as const
const ANSWER_MODEL_ROLES: ReadonlySet<string> = new Set(["answer.fast", "answer.deep"])

/**
 * Answers agent and product on a core: agent by its deeper search run at once on the question, product by `answer.ask` with the
 * question typed, one at a time, since a core runs one deeper search of its own at a time and holds back the others.
 */
export async function coreAnswerer(client: Client): Promise<CoreAnswerer> {
  // An answer can end before the call that asked for it is answered: its end waits here until it is looked for.
  const ended = new Map<string, Done>()
  const waiting = new Map<string, (done: Done) => void>()
  client.on("answer.done", (done) => {
    const wake = waiting.get(done.answerId)
    if (wake === undefined) ended.set(done.answerId, done)
    waiting.delete(done.answerId)
    wake?.(done)
  })
  await client.subscribe(["answer.done"])
  const endOf = (answerId: string): Promise<Done> => {
    const done = ended.get(answerId)
    ended.delete(answerId)
    if (done !== undefined) return Promise.resolve(done)
    return new Promise((resolve, reject) => {
      waiting.set(answerId, resolve)
      void client.closed.then(() => reject(new Error(`the core closed before the answer ${answerId} ended`)))
    })
  }
  let previous: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = previous.then(work)
    // The next answer waits only for this one to end: a failure reaches the caller of this one through `turn`.
    previous = turn.catch(() => undefined)
    return turn
  }
  return {
    answer: (version, asked) => (version === "agent" ? agentAnswer(client, asked) : inTurn(() => productAnswer(client, asked, endOf)))
  }
}

async function agentAnswer(client: Client, asked: Asked): Promise<AnswerLine> {
  const searched = await client.call("dev.deepAnswer", { question: asked.question, tools: [...AGENT_TOOLS] })
  return lineOf(client, asked, "agent", searched, searched.calls, { retrievalMs: 0, ms: searched.ms, heldBack: false })
}

async function productAnswer(client: Client, asked: Asked, endOf: (answerId: string) => Promise<Done>): Promise<AnswerLine> {
  const { answerId } = await client.call("answer.ask", { question: asked.question })
  const { timings } = await endOf(answerId)
  const answer = await client.call("answer.get", { answerId })
  const { calls } = await client.call("dev.answerCalls", { answerId })
  const retrievalMs = timings.retrievalMs ?? 0
  // The core starts a deeper search where its fast path calls for one and no line was shown, unless it holds that search back.
  const due = answer.state === "not_recorded" && (answer.reason === "needs_deep_search" || answer.reason === "unsupported")
  const heldBack = due && answer.lines.length === 0 && !calls.some(({ role }) => role === "answer.deep")
  return {
    ...(await lineOf(client, asked, "product", answer, calls, { retrievalMs, ms: timings.totalMs - retrievalMs, heldBack })),
    fromRecord: answer.lines.length > 0 && answer.lines.every(({ reason }) => reason === "record")
  }
}

/**
 * The line of an answer a core gave: its lines that stand, under each other, and the objects of the excerpts they cite. Its model is
 * the one that wrote the last reply, none for lines composed from a record; its tokens and cost are every call's made for it.
 */
async function lineOf(
  client: Client,
  asked: Asked,
  version: CoreVersionName,
  { state, reason, error, lines, citations }: Ending,
  calls: Calls,
  { retrievalMs, ms, heldBack }: { retrievalMs: number; ms: number; heldBack: boolean }
): Promise<AnswerLine> {
  if (state === "running" || state === "cancelled") throw new Error(`a ${version} answer ended as ${state}`)
  if (reason === "deep_unavailable") throw new Error("the core cannot run a deeper search: its model for deep answers takes no tools")
  if (error !== null && error !== "provider_error" && error !== "rate_limited") throw new Error(`a ${version} answer failed: ${error}`)
  const failed = heldBack ? "held_back" : error === null ? null : "provider_error"
  const notRecorded = failed === null && state === "not_recorded"
  const standing = lines.filter((line) => line.state !== "withdrawn")
  const text = standing.map((line) => (line.kind === "bullet" ? `- ${line.text}` : line.text)).join("\n")
  const answered = failed === null && !notRecorded
  const costs = calls.map(({ costUsd }) => costUsd)
  return {
    workspace: asked.workspace,
    questionId: asked.questionId,
    version,
    model: calls.findLast(({ role }) => ANSWER_MODEL_ROLES.has(role))?.model ?? "",
    answer: answered ? text : "",
    notRecorded,
    citations: answered ? await objectsOf(client, citations) : [],
    draft: null,
    retrievalMs: Math.round(retrievalMs),
    ms: Math.round(ms),
    inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
    outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
    costUsd: costs.some((cost) => cost === null) ? null : costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0),
    error: failed
  }
}

/** The objects of the excerpts an answer's lines cite, each once, in the order of the excerpts' numbers. */
async function objectsOf(client: Client, citations: readonly { chunkId: string }[]): Promise<Citation[]> {
  const objects = new Map<string, Citation>()
  for (const { chunkId } of citations) {
    const { source, objectIds } = await openExcerpt(client, chunkId)
    for (const objectId of objectIds) objects.set(JSON.stringify([source, objectId]), { source, objectId })
  }
  return [...objects.values()]
}
