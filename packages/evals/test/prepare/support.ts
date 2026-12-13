import type { ReplyStep, ScriptedLlm } from "@kuroko/core/testing"

type Sent = ScriptedLlm["noteRequests"][number]

// The line of the small workspace's webhook thread that settles the cap.
const DECISION = "Decision: cap webhook retries at 3"

/** The sentence a reading for search lists for the excerpt that settles the cap. */
export const CAP_SETTLED = "Webhook retries are capped at 3."
// What a reading is said to use: enough for the catalog to price it.
const USED = { inputTokens: 900, outputTokens: 30 }

/** A reading for search that finds the cap settled in the excerpt that holds its decision, and nothing anywhere else. */
export function settlingTheCap(request: Sent): ReplyStep[] {
  const settles = (request.messages[0]?.text ?? "").includes(DECISION)
  const statements = settles ? [{ says: CAP_SETTLED, answers: "How many times is a failed webhook retried?" }] : []
  return [JSON.stringify({ statements }), { end: USED }]
}
