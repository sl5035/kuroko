import { CATALOG, costOf, ProviderError } from "@kuroko/core/bench"
import { FakeClock } from "@kuroko/core/testing"
import { describe, expect, test } from "vitest"
import { answerVersion, RETRIES_OF_A_BAD_REPLY, RETRIES_OF_A_FAILURE, type Asked } from "../../src/answers/answer"
import type { Evidence } from "../../src/answers/evidence"
import { ANSWER_LINE_SCHEMA, VERSIONS, type AnswerLine, type PromptedVersionName } from "../../src/answers/line"
import { EVERY_KIND_INSTRUCTIONS, showEvidence } from "../../src/answers/prompt"
import { showHits } from "../../src/answers/shown"
import {
  answerReply,
  EXCERPTS,
  isCheck,
  ITEMS,
  MadeUpRunner,
  messageOf,
  NOT_RECORDED_REPLY,
  SUPPORTED_REPLY,
  UNSUPPORTED_REPLY,
  WRITTEN_HISTORY,
  type Call,
  type MadeUpReply
} from "./support"

const ASKED: Asked = { workspace: "made-up", questionId: "launch-owner", question: "Who owns the launch checklist?", today: "2026-11-06" }
const EVIDENCE: Pick<Evidence, "excerpts" | "items" | "retrievalMs" | "factsMs"> = {
  excerpts: EXCERPTS,
  items: ITEMS,
  retrievalMs: 12.4,
  factsMs: 7
}
const FAST = CATALOG.openai.roles["answer.fast"].model
const SMALL = CATALOG.openai.roles.classify.model
const UNAVAILABLE = new ProviderError("openai", "unavailable", 503)
const ANSWER = "Sam Whitlock owns the launch checklist."
const WITH_A_CHECK: PromptedVersionName[] = ["rag-recheck", "rag-history", "timeline", "timeline-nodates", "timeline-small"]

/** Puts the question to a version whose calls are answered as given, on a clock the replies move. */
async function answered(
  version: PromptedVersionName,
  reply: (call: Call, number: number) => MadeUpReply
): Promise<{ line: AnswerLine; calls: Call[] }> {
  const clock = new FakeClock()
  const runner = new MadeUpRunner(reply, clock)
  const line = await answerVersion({ runner, clock }, version, ASKED, showHits(version, EVIDENCE))
  return { line, calls: runner.calls }
}

/** Replies that answer the question and call the draft supported, or not. */
function replies(supported: boolean, sources: string[] = ["E2", "T1"]): (call: Call) => MadeUpReply {
  return (call) => ({ text: isCheck(call) ? (supported ? SUPPORTED_REPLY : UNSUPPORTED_REPLY) : answerReply(ANSWER, sources) })
}

describe("a version with no check", () => {
  test("rag asks the fast model once, over the excerpts alone, and its line is of the agreed shape", async () => {
    const usage = { inputTokens: 1_200, outputTokens: 40 }
    const { line, calls } = await answered("rag", () => ({ text: answerReply(ANSWER, ["E2", "T1"]), usage, ms: 1_500 }))

    expect(calls.map(({ role }) => role)).toEqual(["answer.fast"])
    expect(messageOf(calls[0] as Call)).toBe(
      `Today's date: 2026-11-06\n\n${showEvidence(EXCERPTS, ITEMS, VERSIONS.rag).block}\n\nQuestion: Who owns the launch checklist?`
    )
    expect(ANSWER_LINE_SCHEMA.parse(line)).toEqual(line)
    expect(line).toEqual({
      workspace: "made-up",
      questionId: "launch-owner",
      version: "rag",
      model: FAST,
      answer: ANSWER,
      notRecorded: false,
      // It was shown no history, so the T1 it named stands for nothing.
      citations: [{ source: "linear", objectId: "issue:OPS-7" }],
      draft: null,
      retrievalMs: 12,
      ms: 1_500,
      inputTokens: 1_200,
      outputTokens: 40,
      costUsd: costOf("openai", FAST, { inputTokens: 1_200, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 }),
      error: null
    })
    expect(line.costUsd).toBeCloseTo(0.0028, 10)
  })

  test("read-all, shown the same workspace whatever the question, has it cached, and no other version has", async () => {
    const shown = { block: "[W1] the whole workspace", cited: new Map(), retrievalMs: 0, factsMs: 0 }
    const runner = (): MadeUpRunner => new MadeUpRunner(replies(true), new FakeClock())
    const readAll = runner()
    const rag = runner()

    await answerVersion({ runner: readAll, clock: new FakeClock() }, "read-all", ASKED, shown)
    await answerVersion({ runner: rag, clock: new FakeClock() }, "rag-new", ASKED, shown)

    expect(readAll.calls.map(({ request }) => request.cachedContext)).toEqual(["Today's date: 2026-11-06\n\n[W1] the whole workspace"])
    expect(readAll.calls.map(messageOf)).toEqual(["Question: Who owns the launch checklist?"])
    expect(rag.calls.map(({ request }) => request.cachedContext)).toEqual([undefined])
  })

  test("timeline-nocheck is shown the dated histories, cites one by its label, and has waited for their reading", async () => {
    const { line, calls } = await answered("timeline-nocheck", () => ({ text: answerReply(ANSWER, ["T1", "E1"]), ms: 1_000 }))

    expect(calls).toHaveLength(1)
    expect(messageOf(calls[0] as Call)).toContain(showEvidence(EXCERPTS, ITEMS, VERSIONS["timeline-nocheck"]).block)
    expect(line.citations).toEqual([
      { source: "linear", objectId: "issue:OPS-7" },
      { source: "slack", objectId: "message:C09/1.000000" },
      { source: "slack", objectId: "message:C09/2.000000" }
    ])
    expect(line.draft).toBeNull()
    expect(line.ms).toBe(1_007)
  })

  test("an answer that says nothing is recorded is empty and rests on nothing", async () => {
    const { line } = await answered("rag", () => ({ text: NOT_RECORDED_REPLY }))

    expect(line).toMatchObject({ answer: "", notRecorded: true, citations: [], draft: null, error: null })
  })

  test.each([
    ["rag-small", "rag"],
    ["rag-history-small", "rag-history"]
  ] as const)("%s asks the small model once, over what %s is shown, under the text every later version is told", async (twin, of) => {
    const { line, calls } = await answered(twin, () => ({ text: answerReply(ANSWER, ["E2"]) }))

    expect(calls.map(({ role }) => role)).toEqual(["extract"])
    expect(calls[0]?.request.system).toBe(EVERY_KIND_INSTRUCTIONS)
    expect(messageOf(calls[0] as Call)).toContain(showEvidence(EXCERPTS, ITEMS, VERSIONS[of]).block)
    expect(line).toMatchObject({ version: twin, model: SMALL, answer: ANSWER, draft: null })
  })

  test.each([
    ["rag-new", "rag"],
    ["rag-history-new", "rag-history"],
    ["timeline-tracker", "timeline"]
  ] as const)("%s asks the answer model once, over what %s is shown, under the text every later version is told", async (twin, of) => {
    const { line, calls } = await answered(twin, () => ({ text: answerReply(ANSWER, ["E2"]) }))

    expect(calls).toHaveLength(1)
    expect(calls[0]?.request.system).toBe(EVERY_KIND_INSTRUCTIONS)
    expect(messageOf(calls[0] as Call)).toContain(showEvidence(EXCERPTS, ITEMS, VERSIONS[of]).block)
    expect(line).toMatchObject({ version: twin, answer: ANSWER, draft: null })
  })

  test("a version shown more than the hits of one search is not answered on them alone", async () => {
    await expect(answered("rag-lines", () => ({ text: answerReply(ANSWER) }))).rejects.toThrow(
      "rag-lines is shown line-days, and answers are only put together here from the hits of one search"
    )
  })
})

describe("the check", () => {
  test.each(WITH_A_CHECK)("%s has the small model check the draft over the evidence the draft was written from", async (version) => {
    const { line, calls } = await answered(version, replies(true))
    const [asked, checked] = calls as [Call, Call]

    expect(calls).toHaveLength(2)
    expect(isCheck(asked)).toBe(false)
    expect(isCheck(checked)).toBe(true)
    expect(checked.role).toBe("extract")
    expect(checked.request.effort).toBe("low")
    expect(asked.request.effort).toBeUndefined()
    expect(messageOf(checked)).toBe(`${messageOf(asked)}\nDraft answer: ${ANSWER}`)
    expect(line).toMatchObject({ answer: ANSWER, notRecorded: false, draft: { answer: ANSWER, notRecorded: false }, error: null })
  })

  test.each(WITH_A_CHECK)("%s withdraws a draft the check does not support, and keeps the draft", async (version) => {
    const { line } = await answered(version, replies(false))

    expect(line).toMatchObject({
      answer: "",
      notRecorded: true,
      citations: [],
      draft: { answer: ANSWER, notRecorded: false },
      error: null
    })
  })

  test.each(WITH_A_CHECK)("%s does not check a draft that says nothing is recorded", async (version) => {
    const { line, calls } = await answered(version, () => ({ text: NOT_RECORDED_REPLY }))

    expect(calls).toHaveLength(1)
    expect(line).toMatchObject({ answer: "", notRecorded: true, citations: [], draft: { answer: "", notRecorded: true }, error: null })
  })

  test("rag-history shows the answer and the check an issue's record of changes, which no other version is shown, and no tracker history", async () => {
    const history = await answered("rag-history", replies(true))
    const recheck = await answered("rag-recheck", replies(true))

    for (const call of history.calls) {
      expect(messageOf(call)).toContain(WRITTEN_HISTORY.join("\n"))
      expect(messageOf(call)).not.toContain("tracker history")
    }
    for (const call of recheck.calls) expect(messageOf(call)).not.toContain("History:")
    // It was shown no tracker history, so the T1 the made-up reply names stands for nothing.
    expect(history.line.citations).toEqual([{ source: "linear", objectId: "issue:OPS-7" }])
    expect(history.line.model).toBe(FAST)
  })

  test("timeline-nodates shows the answer and the check the undated histories", async () => {
    const { calls } = await answered("timeline-nodates", replies(true))

    for (const call of calls) expect(messageOf(call)).toContain(showEvidence(EXCERPTS, ITEMS, VERSIONS["timeline-nodates"]).block)
  })

  test("timeline-small has the small model answer, and every other version the fast one", async () => {
    const small = await answered("timeline-small", replies(true))
    const fast = await answered("timeline", replies(true))

    expect(small.calls.map(({ role }) => role)).toEqual(["extract", "extract"])
    expect(small.line.model).toBe(SMALL)
    expect(fast.calls.map(({ role }) => role)).toEqual(["answer.fast", "extract"])
    expect(fast.line.model).toBe(FAST)
    expect(SMALL).not.toBe(FAST)
  })

  test("the time, the tokens and the cost are those of the answer, the check and the reading of the histories together", async () => {
    const { line } = await answered("timeline", (call) =>
      isCheck(call)
        ? { text: SUPPORTED_REPLY, usage: { inputTokens: 100_000, outputTokens: 10 }, ms: 400 }
        : { text: answerReply(ANSWER), usage: { inputTokens: 200_000, outputTokens: 30 }, ms: 1_500 }
    )
    const recheck = await answered("rag-recheck", (call) => ({ text: isCheck(call) ? SUPPORTED_REPLY : answerReply(ANSWER), ms: 100 }))

    expect(line.ms).toBe(1_907)
    expect(line.inputTokens).toBe(300_000)
    expect(line.outputTokens).toBe(40)
    const priced = (model: string, inputTokens: number, outputTokens: number): number =>
      costOf("openai", model, { inputTokens, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens }) ?? Number.NaN
    expect(line.costUsd).toBeCloseTo(priced(FAST, 200_000, 30) + priced(SMALL, 100_000, 10), 10)
    // No history was read for a version that is shown none.
    expect(recheck.line.ms).toBe(200)
  })

  test("a call that its provider gave no count of leaves the cost unknown", async () => {
    const { line } = await answered("rag-recheck", (call) =>
      isCheck(call) ? { text: SUPPORTED_REPLY, usage: null } : { text: answerReply(ANSWER), usage: { inputTokens: 100, outputTokens: 5 } }
    )

    expect(line).toMatchObject({ inputTokens: 100, outputTokens: 5, costUsd: null, error: null })
    expect(ANSWER_LINE_SCHEMA.parse(line)).toEqual(line)
  })
})

describe("a call that fails", () => {
  test("a provider's failure is tried again twice, and the third try's reply is the answer", async () => {
    const { line, calls } = await answered("rag", (_call, number) =>
      number <= RETRIES_OF_A_FAILURE ? { fail: UNAVAILABLE } : { text: answerReply(ANSWER) }
    )

    expect(RETRIES_OF_A_FAILURE).toBe(2)
    expect(calls).toHaveLength(3)
    expect(line).toMatchObject({ answer: ANSWER, error: null })
  })

  test("a provider that fails a third time ends the answer as provider_error, and is not asked a fourth", async () => {
    const { line, calls } = await answered("rag", () => ({ fail: UNAVAILABLE }))

    expect(calls).toHaveLength(3)
    expect(line).toMatchObject({ answer: "", notRecorded: false, citations: [], draft: null, error: "provider_error" })
    expect(ANSWER_LINE_SCHEMA.parse(line)).toEqual(line)
  })

  test("a reply that is not the JSON asked for is asked for once more, and the second reply is the answer", async () => {
    const { line, calls } = await answered("rag", (_call, number) => ({
      text: number <= RETRIES_OF_A_BAD_REPLY ? "Sam Whitlock" : answerReply(ANSWER)
    }))

    expect(RETRIES_OF_A_BAD_REPLY).toBe(1)
    expect(calls).toHaveLength(2)
    expect(line).toMatchObject({ answer: ANSWER, error: null })
  })

  test("a second reply that is not the JSON asked for ends the answer as bad_reply, with what both replies used", async () => {
    const { line, calls } = await answered("rag", () => ({
      text: '{"answer": "Sam Whitlock"',
      usage: { inputTokens: 50, outputTokens: 5 }
    }))

    expect(calls).toHaveLength(2)
    expect(line).toMatchObject({ answer: "", notRecorded: false, citations: [], error: "bad_reply", inputTokens: 100, outputTokens: 10 })
    expect(ANSWER_LINE_SCHEMA.parse(line)).toEqual(line)
  })

  test("a check that fails for good ends the answer as an error, and the draft is kept", async () => {
    const failing = await answered("timeline", (call) => (isCheck(call) ? { fail: UNAVAILABLE } : { text: answerReply(ANSWER) }))
    const unreadable = await answered("timeline", (call) => ({ text: isCheck(call) ? "supported" : answerReply(ANSWER) }))

    expect(failing.calls).toHaveLength(4)
    expect(failing.line).toMatchObject({
      answer: "",
      notRecorded: false,
      draft: { answer: ANSWER, notRecorded: false },
      error: "provider_error"
    })
    expect(unreadable.calls).toHaveLength(3)
    expect(unreadable.line).toMatchObject({
      answer: "",
      notRecorded: false,
      draft: { answer: ANSWER, notRecorded: false },
      error: "bad_reply"
    })
  })

  test("a failed call that its provider counted and bills is part of the answer's cost", async () => {
    const usage = { inputTokens: 100_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
    const cutShort = new ProviderError("openai", "unavailable", undefined, undefined, { usage, billed: true })
    const { line } = await answered("rag", (_call, number) => (number === 1 ? { fail: cutShort } : { text: answerReply(ANSWER), usage }))

    expect(line).toMatchObject({ inputTokens: 200_000, costUsd: 2 * (costOf("openai", FAST, usage) ?? Number.NaN), error: null })
  })

  test("a key the provider refuses, and a failure that is none of a provider's, stop the run instead of ending one answer", async () => {
    const refused = new ProviderError("openai", "auth", 401)
    const broken = new Error("something else broke")

    await expect(answered("rag", () => ({ fail: refused }))).rejects.toBe(refused)
    await expect(answered("rag", () => ({ fail: broken }))).rejects.toBe(broken)
  })
})
