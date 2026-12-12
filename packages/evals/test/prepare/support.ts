import type { ReplyStep, ScriptedLlm } from "@kuroko/core/testing"

type Sent = ScriptedLlm["extractRequests"][number]

// The line of the small workspace's webhook thread that settles the cap: the one decision the stand-in reads, on a question that
// names no topic yet.
const DECISION = "Decision: cap webhook retries at 3"

/** A reply of the extraction model that finds the cap's decision in a unit that holds it, and nothing anywhere else. */
export function decidingTheCap(request: Sent): ReplyStep[] {
  const found = new RegExp(`^\\[(\\d+)\\] [^|]* \\| [^|]* \\| .*${DECISION}`, "m").exec(request.messages[0]?.text ?? "")
  if (found?.[1] === undefined) return [JSON.stringify({ claims: [] })]
  const empty = { basis: "", person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
  const claim = { line: Number(found[1]), quote: DECISION, speech_act: "decides", subject: "new", predicate: "decision", value: DECISION }
  return [JSON.stringify({ claims: [{ ...claim, new_topic: "What is the webhook retry cap?", ...empty }] })]
}
