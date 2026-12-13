import { ProviderError, type LlmUsage, type ModelRunner } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { VERSIONS, type AnswerLine, type PromptedVersionName } from "./line"
import { ANSWER_MODELS, priceOf, type AnswerModel } from "./models"
import { answerRequest, checkRequest, citationsOf, readAnswerReply, readCheckReply, type Prompt, type Shown } from "./prompt"

/** How often a call that its provider failed is made again before its answer is written as an error. */
export const RETRIES_OF_A_FAILURE = 2
/** How often a call whose reply was not the JSON asked for is made again. */
export const RETRIES_OF_A_BAD_REPLY = 1

export interface AnswerSeams {
  runner: ModelRunner
  clock: Clock
}

/** A question as it is put to a version: where it is from, and the day it is asked on. */
export interface Asked {
  workspace: string
  questionId: string
  question: string
  today: string
}

/** What a version is shown of a question, how long the searches it rests on took, and how long it waited for besides them. */
export interface ShownEvidence extends Shown {
  retrievalMs: number
  /** The reading of tracker histories or the making of a pack, which a version shown them waited for before its model was asked. */
  factsMs: number
}

/** What the calls of one answer used together; the cost is null once one of them has no count or no price. */
type Used = Pick<AnswerLine, "inputTokens" | "outputTokens" | "costUsd">

/** Ends an answer whose call failed for good, or whose reply was no reply, with the error its line is written with. */
class GaveUpError extends Error {
  constructor(readonly kind: NonNullable<AnswerLine["error"]>) {
    super(`an answer was given up: ${kind}`)
  }
}

// What a model call is for, in the runner's meter.
const PURPOSE = "evaluation.answer"
// Every call of a run was asked for by whoever runs it.
const BUDGET = "asked"

/**
 * Puts a question to one version over what it is shown, and returns the line of the answers file. The version's switches decide
 * which model answers and what it is told, and whether the small model checks the draft.
 */
export async function answerVersion(
  seams: AnswerSeams,
  version: PromptedVersionName,
  asked: Asked,
  shown: ShownEvidence
): Promise<AnswerLine> {
  const { clock } = seams
  const { instructions, check, model: which, evidence } = VERSIONS[version]
  const model = ANSWER_MODELS[which]
  const { block, cited } = shown
  const prompt = { today: asked.today, block, question: asked.question }
  // The whole workspace is the same for every question of it: cached, a call after the first pays a tenth for it.
  const cached = evidence === "workspace"
  const used: Used = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  const began = clock.monotonic()
  let draft: AnswerLine["draft"] = null
  const line = (answered: Pick<AnswerLine, "answer" | "notRecorded" | "citations" | "error">): AnswerLine => ({
    workspace: asked.workspace,
    questionId: asked.questionId,
    version,
    model: model.model,
    ...answered,
    draft,
    retrievalMs: Math.round(shown.retrievalMs),
    // The histories were read, or the pack made, once for the question: a version that is shown them has waited for them.
    ms: Math.round(clock.monotonic() - began + shown.factsMs),
    ...used
  })
  try {
    const written = await ask(seams, used, model, answerRequest({ ...prompt, instructions, cached }), readAnswerReply)
    if (check) draft = { answer: written.answer, notRecorded: written.notRecorded }
    // A draft that says nothing is recorded holds no value to check.
    const checked = check && !written.notRecorded
    const supported =
      !checked || (await ask(seams, used, ANSWER_MODELS.small, checkRequest({ ...prompt, draft: written.answer }), readCheckReply))
    if (!supported) return line({ answer: "", notRecorded: true, citations: [], error: null })
    return line({ answer: written.answer, notRecorded: written.notRecorded, citations: citationsOf(written.sources, cited), error: null })
  } catch (err) {
    if (!(err instanceof GaveUpError)) throw err
    return line({ answer: "", notRecorded: false, citations: [], error: err.kind })
  }
}

/**
 * Makes a call until its reply can be read. A provider's failure is tried again twice and a reply that is not the JSON asked for
 * once; past that the answer is given up. A key the provider refuses is thrown on: no call of the run can then succeed.
 */
async function ask<T>(
  { runner }: AnswerSeams,
  used: Used,
  model: AnswerModel,
  request: Prompt,
  read: (text: string) => T | undefined
): Promise<T> {
  let failures = 0
  let badReplies = 0
  for (;;) {
    let text = ""
    try {
      for await (const event of runner.stream(model.role, { ...request, budget: BUDGET }, PURPOSE)) {
        if (event.type === "text") text += event.text
        else if (event.type === "end") count(used, model, event.usage)
      }
    } catch (err) {
      if (!(err instanceof ProviderError) || err.failure === "auth") throw err
      // A call that failed after its provider counted it is billed like any other.
      if (err.spent?.billed === true) count(used, model, err.spent.usage)
      failures += 1
      if (failures > RETRIES_OF_A_FAILURE) throw new GaveUpError("provider_error")
      continue
    }
    const reply = read(text)
    if (reply !== undefined) return reply
    badReplies += 1
    if (badReplies > RETRIES_OF_A_BAD_REPLY) throw new GaveUpError("bad_reply")
  }
}

/** Adds what one call used; a call with no count, or a model with no price, leaves the answer's cost unknown. */
function count(used: Used, model: AnswerModel, usage: LlmUsage | null): void {
  const cost = usage === null ? null : priceOf(model, usage)
  used.inputTokens += usage?.inputTokens ?? 0
  used.outputTokens += usage?.outputTokens ?? 0
  used.costUsd = used.costUsd === null || cost === null ? null : used.costUsd + cost
}
