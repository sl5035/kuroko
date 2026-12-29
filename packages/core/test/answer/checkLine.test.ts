import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { checkLine, CODE_CHECK } from "../../src/answer/checkLine"
import { buildClaimRequest, type ClaimInput } from "../../src/answer/claimCheck"
import { buildEvidencePack } from "../../src/answer/evidence"
import type { ReplyLine } from "../../src/answer/parse"
import { CODE_CHECK_PROMPT } from "../../src/answer/prompts/check"
import { segmentPack } from "../../src/answer/segments"
import { ProviderError } from "../../src/models/types"
import { readChunk } from "../../src/store/chunks"
import { BUDGET_CLASSES } from "../../src/store/modelCalls"
import { eventTimes } from "../../src/store/events"
import {
  chunkTitled,
  DESIGN_TITLE,
  ended,
  KICKOFF_TITLE,
  OWNER_TITLE,
  QUESTION,
  said,
  ScriptedRunner,
  seededBench,
  threw,
  verdict,
  type ReplyStep
} from "./support"

const HEADLINE: ReplyLine = {
  kind: "headline",
  text: "Theo Brandt owns the billing migration",
  excerpts: [1],
  screen: false,
  general: false,
  meeting: false
}

/**
 * A headline that cites the issue, with its question and the pack of the three made-up sources cut as a checker is sent it.
 * E1 is the issue: E1.1 is its title, and E1.3 its line of fields, which names who it is assigned to. E2 is the kick-off message.
 */
async function headlineCheck(): Promise<{ runner: ScriptedRunner; input: ClaimInput }> {
  const bench = await seededBench()
  const chunks = [OWNER_TITLE, KICKOFF_TITLE, DESIGN_TITLE].flatMap((title) => readChunk(bench.db, chunkTitled(bench.db, title)) ?? [])
  const seqs = chunks.flatMap((chunk) => chunk.spans.map((span) => span.eventSeq))
  const excerpts = segmentPack(buildEvidencePack(chunks), eventTimes(bench.db, seqs))
  return { runner: new ScriptedRunner(bench.clock), input: { question: QUESTION, above: [], line: HEADLINE, excerpts } }
}

describe("checkLine", () => {
  test("asks the model of the classify role once, with the request that puts the line to a checker, to be sent once, under the signal and for the purpose it was given", async () => {
    const { runner, input } = await headlineCheck()
    const { signal } = new AbortController()

    await checkLine(runner, input, { withdraw: false, signal, purposeRef: "answer-1", budget: "asked" })

    expect(runner.calls).toEqual([
      { role: "classify", request: { ...buildClaimRequest(input, signal), once: true, budget: "asked" }, purposeRef: "answer-1" }
    ])
    expect(runner.calls[0]?.request.signal).toBe(signal)
  })

  test("asks under no signal and for no purpose when it is given neither", async () => {
    const { runner, input } = await headlineCheck()

    await checkLine(runner, input, { withdraw: false, budget: "asked" })

    expect(runner.calls).toEqual([
      { role: "classify", request: { ...buildClaimRequest(input), once: true, budget: "asked" }, purposeRef: undefined }
    ])
    expect(runner.calls[0]?.request.signal).toBeUndefined()
  })

  test.each(BUDGET_CLASSES)("asks for the check as made for whoever it is given, the answer's own: %s", async (budget) => {
    const { runner, input } = await headlineCheck()

    await checkLine(runner, input, { withdraw: false, budget })

    expect(runner.calls.map((call) => call.request.budget)).toEqual([budget])
  })

  test.each<[string, ReplyStep[]]>([
    ["in one piece", [said(verdict("SUPPORTED", ["E1.3"])), ended()]],
    ["in three pieces", [said('{"support":["E1.3"],'), said('"against":[],'), said('"verdict":"SUPPORTED"}'), ended()]]
  ])("confirms a line when the reply, which comes %s, names a segment it cites that states it", async (_how, steps) => {
    const { runner, input } = await headlineCheck()
    runner.check(...steps)

    expect(await checkLine(runner, input, { withdraw: false, budget: "asked" })).toEqual({ state: "confirmed", reason: "supported" })
  })

  test("settles the reply in code, by the line's own words and by what it cites: a verdict alone confirms nothing", async () => {
    const { runner, input } = await headlineCheck()
    // The issue's title names nobody, and the kick-off message is of an excerpt the line does not cite.
    runner.check(said(verdict("SUPPORTED", ["E1.1"])), ended())
    runner.check(said(verdict("SUPPORTED", ["E2.1"])), ended())

    const byTheTitle = await checkLine(runner, input, { withdraw: false, budget: "asked" })
    const byTheMessage = await checkLine(runner, input, { withdraw: false, budget: "asked" })

    expect(byTheTitle).toEqual({ state: "not_confirmed", reason: "pointer_mismatch" })
    expect(byTheMessage).toEqual({ state: "not_confirmed", reason: "bad_pointer" })
  })

  test("takes a line the reply contradicts away only when it is told to: otherwise the line is left not confirmed, under the same reason", async () => {
    const { runner, input } = await headlineCheck()
    runner.check(said(verdict("CONTRADICTED", [], ["E1.3"])), ended())
    runner.check(said(verdict("CONTRADICTED", [], ["E1.3"])), ended())

    const told = await checkLine(runner, input, { withdraw: true, budget: "asked" })
    const notTold = await checkLine(runner, input, { withdraw: false, budget: "asked" })

    expect(told).toEqual({ state: "withdrawn", reason: "contradicted" })
    expect(notTold).toEqual({ state: "not_confirmed", reason: "contradicted" })
  })

  test("puts a line on code to the model that answers, under the instructions for code", async () => {
    const { runner, input } = await headlineCheck()

    await checkLine(runner, input, { withdraw: true, kind: CODE_CHECK, budget: "asked" })

    expect(runner.calls).toEqual([
      {
        role: "answer.fast",
        request: { ...buildClaimRequest(input, undefined, CODE_CHECK_PROMPT), once: true, budget: "asked" },
        purposeRef: undefined
      }
    ])
    expect(runner.calls[0]?.request.system).toBe(CODE_CHECK_PROMPT.instructions)
  })

  test("holds a line on code to its numbers as code writes them, and to none of its names", async () => {
    const { runner, input } = await headlineCheck()
    const code = { id: "E1.1", text: "const KEPT_FOR_MS = 24 * 60 * 60 * 1000", at: "2026-12-01T08:00:00.000Z", ownTime: false }
    const excerpts = [{ n: 1, label: "source: code of acme/mailer · file: src/keep.ts:4-4", segments: [code] }]
    const checked = async (text: string) => {
      runner.check(said(verdict("SUPPORTED", ["E1.1"])), ended())
      const line = { ...HEADLINE, text }
      return checkLine(runner, { ...input, line, excerpts }, { withdraw: true, kind: CODE_CHECK, budget: "asked" })
    }

    expect(await checked("The Mailer keeps a letter for 24 hours")).toEqual({ state: "confirmed", reason: "supported" })
    expect(await checked("The Mailer keeps a letter for 23 hours")).toEqual({ state: "not_confirmed", reason: "pointer_mismatch" })
  })

  test.each<[string, ReplyStep[]]>([
    ["a reply that is no JSON", [said("The issue's third line supports it."), ended()]],
    [
      "a reply that ran into its limit of tokens, though what came of it reads as a whole verdict",
      [said(verdict("SUPPORTED", ["E1.3"])), ended("length")]
    ],
    ["a reply that stopped with no end, though what came of it reads as a whole verdict", [said(verdict("SUPPORTED", ["E1.3"]))]],
    ["a call that came late", [threw(new ProviderError("openai", "timeout"))]],
    ["a call that its provider could not serve", [threw(new ProviderError("openai", "unavailable", 503))]],
    ["a call that was cancelled", [threw(new ProviderError("openai", "cancelled"))]]
  ])("leaves a line not confirmed, its check unavailable, after %s, and does not ask again", async (_what, steps) => {
    const { runner, input } = await headlineCheck()
    runner.check(...steps)
    // What a second ask would be answered.
    runner.check(said(verdict("SUPPORTED", ["E1.3"])), ended())

    expect(await checkLine(runner, input, { withdraw: true, budget: "asked" })).toEqual({ state: "not_confirmed", reason: "unavailable" })
    expect(runner.calls).toHaveLength(1)
  })

  test.each<[string, Error]>([
    ["the refusal of a role that no key serves", new RpcError("not_configured", "no model serves the role classify")],
    ["a fault that is no provider's", new TypeError("made-up fault")]
  ])("throws %s on as it came: only a provider's failure is a check that came to nothing", async (_what, error) => {
    const { runner, input } = await headlineCheck()
    runner.check(threw(error))

    await expect(checkLine(runner, input, { withdraw: true, budget: "asked" })).rejects.toBe(error)
  })
})
