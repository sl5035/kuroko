import { ProviderError, type ModelRole, type ModelRunner } from "../models/types"
import type { BudgetClass } from "../store/modelCalls"
import {
  buildClaimRequest,
  CLAIM_UNAVAILABLE,
  readClaimReply,
  settleClaim,
  type ClaimInput,
  type SettledClaim,
  type SettleOptions
} from "./claimCheck"
import { numbersHold } from "./codeNumbers"
import { CHECK_PROMPT, CODE_CHECK_PROMPT, type CheckPrompt } from "./prompts/check"

/** What tells a check of one kind of line from another's: who is asked, what it is told, and how a line's words are held to its sources. */
export interface CheckKind extends Pick<SettleOptions, "wordsHold"> {
  role: Extract<ModelRole, "classify" | "answer.fast">
  prompt: CheckPrompt
}

const TEAM_CHECK: CheckKind = { role: "classify", prompt: CHECK_PROMPT }

/** The check of a line on code: the small model confirms too few right lines there, so the answer's own model is asked. */
export const CODE_CHECK: CheckKind = { role: "answer.fast", prompt: CODE_CHECK_PROMPT, wordsHold: numbersHold }

export interface CheckLineOptions extends Pick<SettleOptions, "withdraw"> {
  /** What kind of line is checked; one on the team's tools when omitted. */
  kind?: CheckKind
  signal?: AbortSignal
  /** Names what the call is for in the cost meter. */
  purposeRef?: string
  /** Who the check is for: that of the answer whose line it checks. */
  budget: BudgetClass
}

/**
 * Puts one line to the checker, once, and settles what comes back in code. A check that came late, failed at its provider,
 * was cut off or cannot be read leaves the line as one that nothing checked. Throws only what is not a provider's failure.
 */
export async function checkLine(
  runner: Pick<ModelRunner, "stream">,
  input: ClaimInput,
  { withdraw, kind = TEAM_CHECK, signal, purposeRef, budget }: CheckLineOptions
): Promise<SettledClaim> {
  let text = ""
  let complete = false
  try {
    // Sent once: a verdict that comes after its time is of no use, and a second try would double a late check.
    const request = { ...buildClaimRequest(input, signal, kind.prompt), once: true, budget }
    for await (const event of runner.stream(kind.role, request, purposeRef)) {
      if (event.type === "text") text += event.text
      else if (event.type === "end") complete = event.stop === "complete"
    }
  } catch (err) {
    // A call that failed is a check without a verdict, not a failure of its caller: the meter keeps how the call ended.
    if (!(err instanceof ProviderError)) throw err
    return CLAIM_UNAVAILABLE
  }
  // A reply that ran into its limit of tokens was cut off, and is not read even where what came of it parses.
  const reply = complete ? readClaimReply(text) : undefined
  return reply === undefined ? CLAIM_UNAVAILABLE : settleClaim(input.line, input.excerpts, reply, { withdraw, wordsHold: kind.wordsHold })
}
