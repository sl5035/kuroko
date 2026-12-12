import type { DecisionVerdict } from "@kuroko/protocol"
import { locateQuote } from "../ledger/quote"
import { ProviderError, type ModelRunner } from "../models/types"
import type { BudgetClass } from "../store/modelCalls"
import { MIN_QUOTE_CHARS } from "./extractChecks"
import { readVerdictReply, VERDICT_ROLE, verdictRequest, type DecisionPair, type DecisionSide } from "./verdictPrompt"

/** What code makes of a verdict's reply. */
export type JudgedPair =
  | {
      outcome: "judged"
      /** `compatible` wherever a quote of the reply does not stand once in its line, sharing MIN_QUOTE_CHARS or more with its decision. */
      verdict: DecisionVerdict
      quotesFound: boolean
    }
  | { outcome: "unanswered"; why: "unreadable" | "refused" | "bad_request" }

/** A side of a pair put to the verdict, with where in its line its decision's own words stand: the model is not told. */
export interface HeldSide extends DecisionSide {
  quote: { start: number; end: number }
}

/** A pair put to the verdict, each side's quote in the reply held to its decision's own words, since a line may state several. */
export interface HeldPair extends DecisionPair {
  older: HeldSide
  newer: HeldSide
}

/**
 * Puts a pair to the verdict's model and holds both quotes of its reply to their decisions. Throws what the provider failed with when
 * asking again could succeed, and `RpcError` `not_configured` while no model serves the role.
 */
export async function judgeDecisions(
  models: Pick<ModelRunner, "stream">,
  pair: HeldPair,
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
  // A verdict on words other than the two decisions judged something else: leaving a conflict out is the safe answer.
  const quotesFound = stands(reply.new_quote, pair.newer) && stands(reply.old_quote, pair.older)
  return { outcome: "judged", verdict: quotesFound ? reply.verdict : "compatible", quotesFound }
}

/** Whether a quote stands once in its side's line and shares MIN_QUOTE_CHARS or more of it with the side's decision. */
function stands(quote: string, { line, quote: decision }: HeldSide): boolean {
  const found = locateQuote(line, quote)
  return found.found === "once" && Math.min(found.end, decision.end) - Math.max(found.start, decision.start) >= MIN_QUOTE_CHARS
}
