import type { DecisionVerdict } from "@kuroko/protocol"
import { locateQuote } from "../ledger/quote"
import { ProviderError, type ModelRunner } from "../models/types"
import type { BudgetClass } from "../store/modelCalls"
import { MIN_QUOTE_CHARS } from "./extractChecks"
import { readVerdictReply, VERDICT_ROLE, verdictRequest, type DecisionPair } from "./verdictPrompt"

/** What code makes of a verdict's reply. */
export type JudgedPair =
  | {
      outcome: "judged"
      /** `compatible` wherever a quote of the reply does not stand in its line once, of MIN_QUOTE_CHARS or more. */
      verdict: DecisionVerdict
      quotesFound: boolean
    }
  | { outcome: "unanswered"; why: "unreadable" | "refused" | "bad_request" }

/**
 * Puts a pair to the verdict's model and holds both quotes of its reply to their lines. Throws what the provider failed with when
 * asking again could succeed, and `RpcError` `not_configured` while no model serves the role.
 */
export async function judgeDecisions(
  models: Pick<ModelRunner, "stream">,
  pair: DecisionPair,
  options: { budget: BudgetClass; purposeRef?: string; signal?: AbortSignal }
): Promise<JudgedPair> {
  let text = ""
  try {
    for await (const event of models.stream(VERDICT_ROLE, verdictRequest(pair, options.budget, options.signal), options.purposeRef)) {
      if (event.type === "text") text += event.text
    }
  } catch (err) {
    // The same pair sent again meets the same refusal.
    if (err instanceof ProviderError && (err.failure === "refused" || err.failure === "bad_request")) {
      return { outcome: "unanswered", why: err.failure }
    }
    throw err
  }
  const reply = readVerdictReply(text)
  if (reply === undefined) return { outcome: "unanswered", why: "unreadable" }
  // A verdict on words the pair does not hold judged something else: leaving a conflict out is the safe answer.
  const quotesFound = stands(reply.new_quote, pair.newer.line) && stands(reply.old_quote, pair.older.line)
  return { outcome: "judged", verdict: quotesFound ? reply.verdict : "compatible", quotesFound }
}

/** Whether a quote stands once in its line over MIN_QUOTE_CHARS or more of it, as a statement's quote must. */
function stands(quote: string, line: string): boolean {
  const found = locateQuote(line, quote)
  return found.found === "once" && found.end - found.start >= MIN_QUOTE_CHARS
}
