import { RpcError } from "@kuroko/protocol"
import { z } from "zod"
import { ProviderError, type ModelRunner, type RoleRequest } from "../../models/types"
import type { Clock } from "../../platform/clock"
import { ASK_KINDS, CANDIDATE_VERDICTS, type AskKind, type CandidateVerdict } from "../../store/candidates"
import { TRIGGER_PROMPT, triggerMessage, type TriggerMessageParts } from "./prompt"

/** A reply holds about a dozen tokens: the cap only cuts one that runs on. */
export const TRIGGER_MAX_OUTPUT_TOKENS = 64

/** What became of one question to the classifier, and how long it took on the monotonic clock. */
export type ClassifierResult =
  | { outcome: "judged"; verdict: CandidateVerdict; kind: AskKind | null; tookMs: number }
  | { outcome: "late" | "failed"; failure: string; tookMs: number }
  | { outcome: "cancelled"; tookMs: number }

const REPLY_SCHEMA = z.strictObject({ verdict: z.enum(CANDIDATE_VERDICTS), kind: z.enum(ASK_KINDS) })

/**
 * Asks the `classify` role's model once, within its 2,500 ms, whether the heard line asks for what the records could answer:
 * a late, failed, cut or unreadable reply is no verdict, and only what is neither a provider's failure nor a role with no model throws.
 */
export async function classify(
  runner: Pick<ModelRunner, "stream">,
  clock: Clock,
  input: TriggerMessageParts,
  { signal, purposeRef }: { signal: AbortSignal; purposeRef: string }
): Promise<ClassifierResult> {
  const began = clock.monotonic()
  const tookMs = (): number => clock.monotonic() - began
  const request: RoleRequest = {
    system: TRIGGER_PROMPT.instructions,
    messages: [{ role: "user", text: triggerMessage(input) }],
    maxOutputTokens: TRIGGER_MAX_OUTPUT_TOKENS,
    jsonSchema: TRIGGER_PROMPT.schema,
    // Kuroko asks this by itself of a line it heard, which nobody asked it to judge.
    budget: "unprompted",
    signal,
    // Sent once: a second try would wait 2,500 ms more for a verdict on a turn that has gone by, and be billed again.
    once: true
  }
  let text = ""
  let complete = false
  try {
    for await (const event of runner.stream("classify", request, purposeRef)) {
      if (event.type === "text") text += event.text
      else if (event.type === "end") complete = event.stop === "complete"
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.failure === "timeout") return { outcome: "late", failure: err.failure, tookMs: tookMs() }
      if (err.failure === "cancelled" && signal.aborted) return { outcome: "cancelled", tookMs: tookMs() }
      return { outcome: "failed", failure: err.failure, tookMs: tookMs() }
    }
    // The user is told of a missing key elsewhere: to a line, a role that no key serves is a verdict that never came.
    if (err instanceof RpcError && err.code === "not_configured") return { outcome: "failed", failure: "not_configured", tookMs: tookMs() }
    throw err
  }
  // A reply that ran into its limit of tokens was cut off, and is not read even where what came of it parses.
  const reply = complete ? readReply(text) : undefined
  if (reply === undefined) return { outcome: "failed", failure: "unreadable", tookMs: tookMs() }
  return { outcome: "judged", verdict: reply.verdict, kind: reply.verdict === "ask" ? reply.kind : null, tookMs: tookMs() }
}

/** A reply's text as a verdict and a kind, or undefined when it is not one. It never throws. */
function readReply(text: string): z.infer<typeof REPLY_SCHEMA> | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    // A reply that is no JSON is no verdict.
    return undefined
  }
  const reply = REPLY_SCHEMA.safeParse(json)
  return reply.success ? reply.data : undefined
}
