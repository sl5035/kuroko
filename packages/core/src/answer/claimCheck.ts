import { z } from "zod"
import type { RoleRequest } from "../models/types"
import { escapeWrapper, wrapEvidence } from "./evidence"
import type { ReplyLine } from "./parse"
import { CHECK_PROMPT, checkMessage } from "./prompts/check"
import { renderSegments, type SegmentedExcerpt } from "./segments"

export const CLAIM_VERDICTS = ["SUPPORTED", "CONTRADICTED", "NOT_STATED", "SUPERSEDED"] as const
export type ClaimVerdict = (typeof CLAIM_VERDICTS)[number]

/** A checker's reply as it was read: the segments it points at, by id, and its verdict. Code has held none of it to the pack yet. */
export interface ClaimReply {
  support: string[]
  against: string[]
  verdict: ClaimVerdict
}

/** Room for a verdict with its pointers, and for what a model thinks before them: a provider counts both against the limit. */
export const CLAIM_MAX_OUTPUT_TOKENS = 1_024

export interface ClaimInput {
  question: string
  /** The lines of the answer handed on above this one, in order. */
  above: readonly string[]
  line: ReplyLine
  /** Every excerpt the checker is sent, cut into segments: a reply may point at these and at nothing else. */
  excerpts: readonly SegmentedExcerpt[]
}

const REPLY_SCHEMA = z.strictObject({ support: z.array(z.string()), against: z.array(z.string()), verdict: z.enum(CLAIM_VERDICTS) })

/** The request that puts one line to the checker. Its caller asks the `classify` role with it. */
export function buildClaimRequest({ question, above, line, excerpts }: ClaimInput, signal?: AbortSignal): RoleRequest {
  // A question can be what the other side said in a meeting: on one line, it opens no line of its own in the message.
  // What cannot be seen goes before the blanks are read: one such mark counts as a blank, and would be sent as one.
  const asked = escapeWrapper(question).replace(/\s+/g, " ").trim()
  return {
    system: CHECK_PROMPT.instructions,
    cachedContext: wrapEvidence(CHECK_PROMPT.notice, renderSegments(excerpts)),
    messages: [{ role: "user", text: checkMessage({ question: asked, above, line: line.text, cites: line.excerpts }) }],
    maxOutputTokens: CLAIM_MAX_OUTPUT_TOKENS,
    jsonSchema: CHECK_PROMPT.schema,
    signal
  }
}

/** A reply's text as a verdict with its pointers, or undefined when it is not one. It never throws. */
export function readClaimReply(text: string): ClaimReply | undefined {
  let json: unknown
  try {
    json = JSON.parse(text.trim())
  } catch {
    // A reply that is no JSON is no verdict.
    return undefined
  }
  const reply = REPLY_SCHEMA.safeParse(json)
  return reply.success ? reply.data : undefined
}
