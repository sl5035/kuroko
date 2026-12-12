import { DECISION_VERDICTS, RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { judgeDecisions, type HeldPair, type HeldSide, type JudgedPair } from "../../src/ingest/verdict"
import { verdictRequest, type VerdictReply } from "../../src/ingest/verdictPrompt"
import { ProviderError } from "../../src/models/types"
import type { BudgetClass } from "../../src/store/modelCalls"
import type { ReplyStep } from "../../src/testing/index"
import { calls, failureOf, openModelBench, type ModelBench } from "../models/support"

/** One side of a pair whose decision is the first place of its words in the line. */
function side(line: string, day: string, decision: string): HeldSide {
  const start = line.indexOf(decision)
  if (start === -1) throw new Error("the decision is not in the line")
  return { line, day, quote: { start, end: start + decision.length } }
}

// Two decisions on one question, of no workspace: what every test starts from.
const PAIR: HeldPair = {
  question: "How long are audit logs kept?",
  older: side("We keep audit logs for 90 days.", "2026-10-05", "keep audit logs for 90 days"),
  newer: side("Agreed. Decision: keep audit logs for 30 days.", "2026-10-28", "keep audit logs for 30 days")
}
// What every reply holds when nothing in it is the matter of a test: both quotes stand once in their lines.
const REPLY: VerdictReply = {
  new_quote: "keep audit logs for 30 days",
  old_quote: "keep audit logs for 90 days",
  basis: "One store cannot keep its logs for both lengths at once.",
  verdict: "supersedes"
}
// The model the catalog names for the extract role, which a key for OpenAI alone serves.
const MODEL = "made-up-quoll-mini"
// The derivation id of the reading that asks.
const READING = "reading-of-the-audit-thread"

/** A reply's steps, from the one every test starts from. */
function replying(fields: Partial<Record<keyof VerdictReply, string>> = {}): ReplyStep[] {
  return [JSON.stringify({ ...REPLY, ...fields })]
}

/** Puts a pair to the bench's verdict as a reading in the background asks it. */
function judgeOn(bench: ModelBench, pair: HeldPair = PAIR): Promise<JudgedPair> {
  return judgeDecisions(bench.runner, pair, { budget: "unprompted", purposeRef: READING })
}

/** A bench whose verdict is answered with the steps. */
function answering(steps: ReplyStep[]): ModelBench {
  const bench = openModelBench()
  bench.openai.verdictReply(steps)
  return bench
}

describe("judgeDecisions", () => {
  test.each(DECISION_VERDICTS)("gives the verdict %s where both quotes of the reply stand in their lines", async (verdict) => {
    const bench = answering(replying({ verdict }))

    expect(await judgeOn(bench)).toEqual({ outcome: "judged", verdict, quotesFound: true })
  })

  test("finds a quote copied from the line as the model was shown it, its blanks run together and its unseen marks gone", async () => {
    const bench = answering(replying())
    const newer = side(
      "Agreed.\nDecision: keep audit\u200b logs  for\u2028 30 days.",
      PAIR.newer.day,
      "keep audit\u200b logs  for\u2028 30 days"
    )

    expect(await judgeOn(bench, { ...PAIR, newer })).toEqual({ outcome: "judged", verdict: "supersedes", quotesFound: true })
  })

  test.each([
    ["a new quote the newer line does not hold", { new_quote: "keep audit logs for 60 days" }],
    ["a new quote that only the older line holds", { new_quote: REPLY.old_quote }],
    ["an old quote the older line does not hold", { old_quote: "keep audit logs for 60 days" }],
    ["an old quote that only the newer line holds", { old_quote: REPLY.new_quote }],
    ["the two quotes in each other's places", { new_quote: REPLY.old_quote, old_quote: REPLY.new_quote }],
    ["an empty new quote", { new_quote: "" }],
    ["an empty old quote", { old_quote: "" }]
  ])("files a verdict as compatible, its quotes not found, for %s", async (_how, fields) => {
    const bench = answering(replying(fields))

    expect(await judgeOn(bench)).toEqual({ outcome: "judged", verdict: "compatible", quotesFound: false })
  })

  test.each([
    ["newer", { ...PAIR, newer: { ...PAIR.newer, line: "Decision: keep audit logs for 30 days, so we keep audit logs for 30 days." } }],
    ["older", { ...PAIR, older: { ...PAIR.older, line: "We keep audit logs for 90 days; yes, keep audit logs for 90 days." } }]
  ])("files a verdict as compatible, its quotes not found, where a quote stands twice in the %s line", async (_side, pair) => {
    const bench = answering(replying())

    expect(await judgeOn(bench, pair)).toEqual({ outcome: "judged", verdict: "compatible", quotesFound: false })
  })

  test.each([
    [
      "older",
      { older: side("We keep audit logs for 90 days. We keep access logs for 90 days.", "2026-10-05", "keep audit logs for 90 days") },
      { old_quote: "keep access logs for 90 days" }
    ],
    [
      "newer",
      {
        newer: side("Decision: keep audit logs for 30 days, and keep access logs for 30 days.", "2026-10-28", "keep audit logs for 30 days")
      },
      { new_quote: "keep access logs for 30 days" }
    ]
  ])(
    "files a verdict as compatible, its quotes not found, where it quotes another decision of the %s line than its own",
    async (_side, sides, fields) => {
      const bench = answering(replying(fields))

      expect(await judgeOn(bench, { ...PAIR, ...sides })).toEqual({ outcome: "judged", verdict: "compatible", quotesFound: false })
    }
  )

  test.each([
    ["90 days", 7, "90 days. We keep access logs", false],
    ["120 days", 8, "120 days. We keep access logs", true]
  ])("holds a quote that runs past its side's decision to the characters it shares with it: %s, %i", async (kept, shared, quote, found) => {
    const older = side(`We keep audit logs for ${kept}. We keep access logs for a year.`, "2026-10-05", `keep audit logs for ${kept}`)
    const bench = answering(replying({ old_quote: quote }))

    const judged = await judgeOn(bench, { ...PAIR, older })

    expect(kept).toHaveLength(shared)
    expect(judged).toEqual({ outcome: "judged", verdict: found ? "supersedes" : "compatible", quotesFound: found })
  })

  test.each([
    ["new", 8, { new_quote: "logs for" }, true],
    ["new", 7, { new_quote: "30 days" }, false],
    ["old", 8, { old_quote: "logs for" }, true],
    ["old", 7, { old_quote: "90 days" }, false],
    // The quote is written in 9 characters, and spans 7 of its line.
    ["new", 7, { new_quote: '"30 days"' }, false]
  ])("holds the %s quote to the characters it spans in its line: %i", async (_side, spanned, fields, found) => {
    const bench = answering(replying(fields))
    const [quote = ""] = Object.values(fields)

    const judged = await judgeOn(bench)

    expect(quote.replaceAll('"', "")).toHaveLength(spanned)
    expect(judged).toEqual({ outcome: "judged", verdict: found ? "supersedes" : "compatible", quotesFound: found })
  })

  test.each(["refused", "bad_request"] as const)("leaves a pair unanswered when the provider's failure is %s", async (failure) => {
    const bench = answering([{ fail: new ProviderError("openai", failure, 400) }])

    expect(await judgeOn(bench)).toEqual({ outcome: "unanswered", why: failure })
    expect(bench.openai.verdictRequests).toHaveLength(1)
  })

  test.each([
    ["no JSON", ["Both can hold at once."]],
    ["no verdict it knows", replying({ verdict: "replaces" })],
    ["cut short", [JSON.stringify(REPLY).slice(0, 40)]]
  ])("leaves a pair unanswered as unreadable when the reply is %s", async (_how, steps) => {
    const bench = answering(steps)

    expect(await judgeOn(bench)).toEqual({ outcome: "unanswered", why: "unreadable" })
  })

  test.each([
    // A wait longer than the runner gives a retry of its own: the failure is the verdict's at once.
    ["rate_limited", new ProviderError("openai", "rate_limited", 429, 5_000)],
    ["auth", new ProviderError("openai", "auth", 401)]
  ])("throws the provider's failure %s, which asking again could mend", async (_failure, error) => {
    const bench = answering([{ fail: error }])

    await expect(judgeOn(bench)).rejects.toBe(error)
  })

  test("throws not_configured, and sends nothing, while no model serves the role", async () => {
    const bench = openModelBench({ keys: [] })

    const failure = await failureOf(judgeOn(bench))

    expect(failure).toBeInstanceOf(RpcError)
    expect(failure).toMatchObject({ code: "not_configured" })
    expect([bench.openai.verdictRequests.length, calls(bench.db).length]).toEqual([0, 0])
  })

  test("asks the extract role's model at effort low, with the verdict's request and the caller's signal, and asks for no answer", async () => {
    const bench = answering(replying())
    const caller = new AbortController()

    await judgeDecisions(bench.runner, PAIR, { budget: "unprompted", purposeRef: READING, signal: caller.signal })

    const { budget: _budget, signal: _signal, ...sent } = verdictRequest(PAIR, "unprompted")
    const [request] = bench.openai.verdictRequests
    expect(bench.openai.verdictRequests).toEqual([{ ...sent, model: MODEL, effort: "low", signal: expect.any(AbortSignal) }])
    expect(bench.openai.requests).toEqual([])
    expect(calls(bench.db)).toMatchObject([{ role: "extract", provider: "openai", model: MODEL, outcome: "ok" }])
    // The provider's request ends with the caller's signal.
    const endedBefore = request?.signal?.aborted
    caller.abort()
    expect([endedBefore, request?.signal?.aborted]).toEqual([false, true])
  })

  test.each([
    ["unprompted", READING],
    ["asked", READING],
    ["unprompted", undefined],
    ["asked", undefined]
  ] as const)("counts the call in the meter as %s work, under the purpose %s", async (budget: BudgetClass, purposeRef) => {
    const bench = answering(replying())

    await judgeDecisions(bench.runner, PAIR, { budget, purposeRef })

    expect(calls(bench.db)).toMatchObject([{ role: "extract", outcome: "ok", purposeRef: purposeRef ?? null, budget }])
  })

  test("logs no word of either line, of the question or of the reply, whatever becomes of the pair", async () => {
    const bench = openModelBench()
    bench.openai.verdictReply(replying())
    bench.openai.verdictReply(replying({ new_quote: "keep audit logs for 60 days" }))
    bench.openai.verdictReply([{ fail: new ProviderError("openai", "refused", 400) }])
    bench.openai.verdictReply(["Both can hold at once."])
    bench.openai.verdictReply([{ fail: new ProviderError("openai", "rate_limited", 429, 5_000) }])

    for (let call = 0; call < 5; call += 1) await failureOf(judgeOn(bench))

    expect(bench.openai.verdictRequests).toHaveLength(5)
    bench.logger.assertNoContent([
      PAIR.question,
      PAIR.older.line,
      PAIR.newer.line,
      REPLY.new_quote,
      REPLY.old_quote,
      REPLY.basis,
      "audit logs",
      "90 days",
      "30 days",
      "60 days",
      "Both can hold"
    ])
  })
})
