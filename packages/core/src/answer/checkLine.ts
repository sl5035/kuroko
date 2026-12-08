import { ProviderError, type ModelRunner } from "../models/types"
import type { BudgetClass } from "../store/modelCalls"
import { buildClaimRequest, CLAIM_UNAVAILABLE, readClaimReply, settleClaim, type ClaimInput, type SettledClaim } from "./claimCheck"

export interface CheckLineOptions {
  /** Whether a line the check contradicts, or finds replaced, is taken away. */
  withdraw: boolean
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
  { withdraw, signal, purposeRef, budget }: CheckLineOptions
): Promise<SettledClaim> {
  let text = ""
  let complete = false
  try {
    // Sent once: a verdict that comes after its time is of no use, and a second try would double a late check.
    for await (const event of runner.stream("classify", { ...buildClaimRequest(input, signal), once: true, budget }, purposeRef)) {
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
  return reply === undefined ? CLAIM_UNAVAILABLE : settleClaim(input.line, input.excerpts, reply, { withdraw })
}
