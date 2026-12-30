import { z } from "zod"
import { failedWords } from "../index/words"
import type { RoleRequest } from "../models/types"
import { escapeWrapper, wrapEvidence } from "./evidence"
import type { ReplyLine } from "./parse"
import { CHECK_PROMPT, checkMessage, type CheckPrompt } from "./prompts/check"
import { isLater, renderSegments, type Segment, type SegmentedExcerpt } from "./segments"

export const CLAIM_VERDICTS = ["SUPPORTED", "CONTRADICTED", "NOT_STATED", "SUPERSEDED"] as const
export type ClaimVerdict = (typeof CLAIM_VERDICTS)[number]

/** A checker's reply as it was read: the segments it points at, by id, and its verdict. Code has held none of it to the pack yet. */
export interface ClaimReply {
  support: string[]
  against: string[]
  verdict: ClaimVerdict
}

/** What a line's check came to. A line whose check is still under way is in none of these. */
export const CLAIM_STATES = ["confirmed", "not_confirmed", "withdrawn"] as const
export type ClaimState = (typeof CLAIM_STATES)[number]

/**
 * Why a check came to that. `unordered` is a line called replaced by what the store does not date after it, `bad_pointer` a
 * reply whose pointers do not fit its verdict, and `pointer_mismatch` a line called stated by what lacks a number or a name of it.
 */
export const CLAIM_REASONS = [
  "supported",
  "not_stated",
  "contradicted",
  "superseded",
  "unordered",
  "bad_pointer",
  "pointer_mismatch",
  "unavailable"
] as const
export type ClaimReason = (typeof CLAIM_REASONS)[number]

export interface SettledClaim {
  state: ClaimState
  reason: ClaimReason
}

/** What a line is left as when its check came late, failed, could not be read or was never sent. */
export const CLAIM_UNAVAILABLE: SettledClaim = { state: "not_confirmed", reason: "unavailable" }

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

/** A segment a reply points at, with the number and the label line of the excerpt it is of. */
type Pointed = Segment & Pick<SegmentedExcerpt, "n" | "label">

const REPLY_SCHEMA = z.strictObject({ support: z.array(z.string()), against: z.array(z.string()), verdict: z.enum(CLAIM_VERDICTS) })

/** The request that puts one line to the checker. Its caller asks the `classify` role with it, for whoever the answer is for. */
export function buildClaimRequest(
  { question, above, line, excerpts }: ClaimInput,
  signal?: AbortSignal,
  prompt: CheckPrompt = CHECK_PROMPT
): Omit<RoleRequest, "budget"> {
  // A question can be what the other side said in a meeting: on one line, it opens no line of its own in the message.
  // What cannot be seen goes before the blanks are read: one such mark counts as a blank, and would be sent as one.
  const asked = escapeWrapper(question).replace(/\s+/g, " ").trim()
  return {
    system: prompt.instructions,
    cachedContext: wrapEvidence(prompt.notice, renderSegments(excerpts)),
    messages: [{ role: "user", text: checkMessage({ question: asked, above, line: line.text, cites: line.excerpts }) }],
    maxOutputTokens: CLAIM_MAX_OUTPUT_TOKENS,
    jsonSchema: prompt.schema,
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

/** How a reply is held to the excerpts that were sent. */
export interface SettleOptions {
  /** Whether a line the check contradicts, or finds replaced, is taken away: without it such a line stays, not confirmed. */
  withdraw: boolean
  /** Whether what a line states stands in its sources: every number and name as it is written, where nothing else is given. */
  wordsHold?: ((text: string, sources: readonly string[]) => boolean) | undefined
}

const asWritten = (text: string, sources: readonly string[]): boolean => failedWords(text, sources) === undefined

/** What a reply comes to once code has held it to the excerpts that were sent. */
export function settleClaim(
  line: ReplyLine,
  excerpts: readonly SegmentedExcerpt[],
  reply: ClaimReply,
  { withdraw, wordsHold = asWritten }: SettleOptions
): SettledClaim {
  const sent = segmentsById(excerpts)
  const support = reply.support.flatMap((id) => sent.get(id) ?? [])
  const against = reply.against.flatMap((id) => sent.get(id) ?? [])
  // An id names a segment by its exact text. A reply that names one that was never sent is trusted with nothing, whatever its verdict.
  if (support.length < reply.support.length || against.length < reply.against.length) return unconfirmed("bad_pointer")
  const cited = (segment: Pointed): boolean => line.excerpts.includes(segment.n)
  const objection = (reason: ClaimReason): SettledClaim => ({ state: withdraw ? "withdrawn" : "not_confirmed", reason })
  if (reply.verdict === "CONTRADICTED") {
    // Only what a line cites itself can show that it misreads its source: what another excerpt says is no ground to take it away.
    return against.length > 0 && against.every(cited) ? objection("contradicted") : unconfirmed("not_stated")
  }
  if (reply.verdict === "NOT_STATED") return unconfirmed("not_stated")
  if (support.length === 0 || !support.every(cited)) return unconfirmed("bad_pointer")
  // An issue's key stands in its label line and in none of its segments, so the label lines are sources too. A name has to be whole in one.
  const sources = [...new Set(support.map((segment) => segment.label)), ...support.map((segment) => segment.text)]
  if (!wordsHold(line.text, sources)) return unconfirmed("pointer_mismatch")
  if (reply.verdict === "SUPPORTED") {
    // A reply that also names a segment against the line contradicts itself, and code cannot say which half holds.
    return against.length === 0 ? { state: "confirmed", reason: "supported" } : unconfirmed("bad_pointer")
  }
  if (against.length === 0) return unconfirmed("bad_pointer")
  // Only a time of its own says when a text was written: a document's line has one where its day was noted, never its last edit's.
  // A line called replaced is never confirmed.
  const replaced = against.every((later) => later.ownTime && support.every((stated) => isLater(later.at, stated.at)))
  return replaced ? objection("superseded") : unconfirmed("unordered")
}

/** Every segment that was sent, by its id. */
function segmentsById(excerpts: readonly SegmentedExcerpt[]): Map<string, Pointed> {
  return new Map(
    excerpts.flatMap(({ n, label, segments }) => segments.map((segment): [string, Pointed] => [segment.id, { ...segment, n, label }]))
  )
}

function unconfirmed(reason: ClaimReason): SettledClaim {
  return { state: "not_confirmed", reason }
}
