import { z } from "zod"

/** The versions of the answerer that are compared, by the name each has in the answers file. */
export const VERSION_NAMES = [
  "rag",
  "rag-recheck",
  "rag-history",
  "timeline",
  "timeline-nocheck",
  "timeline-nodates",
  "timeline-small"
] as const

export type VersionName = (typeof VERSION_NAMES)[number]

/**
 * The switches of a version: whether an item's excerpt keeps the changes written into it, what it is shown of the tracker items
 * in play, whether its answer is checked, and which model writes it.
 */
export interface Version {
  /** Whether the excerpt of an issue or a pull request is shown with the record of its changes that the core wrote at its end. */
  excerptHistory: boolean
  /** `dated` shows each value with the days it held and marks today's; `undated` shows the values alone, in alphabetical order. */
  tracker: "none" | "dated" | "undated"
  check: boolean
  model: "fast" | "small"
}

export const VERSIONS: Readonly<Record<VersionName, Version>> = {
  rag: { excerptHistory: false, tracker: "none", check: false, model: "fast" },
  "rag-recheck": { excerptHistory: false, tracker: "none", check: true, model: "fast" },
  "rag-history": { excerptHistory: true, tracker: "none", check: true, model: "fast" },
  timeline: { excerptHistory: false, tracker: "dated", check: true, model: "fast" },
  "timeline-nocheck": { excerptHistory: false, tracker: "dated", check: false, model: "fast" },
  "timeline-nodates": { excerptHistory: false, tracker: "undated", check: true, model: "fast" },
  "timeline-small": { excerptHistory: false, tracker: "dated", check: true, model: "small" }
}

const CITATION_SCHEMA = z.strictObject({ source: z.string(), objectId: z.string() })

/** One line of the answers file: a question put to a version, and what came of it. */
export const ANSWER_LINE_SCHEMA = z.strictObject({
  workspace: z.string(),
  questionId: z.string(),
  version: z.enum(VERSION_NAMES),
  /** The model that wrote the answer. */
  model: z.string(),
  /** Empty when the version said that nothing is recorded. */
  answer: z.string(),
  notRecorded: z.boolean(),
  /** What the answer rests on, named as a workspace's questions name their evidence. */
  citations: z.array(CITATION_SCHEMA),
  /** What stood before the check; null for a version that has none. */
  draft: z.strictObject({ answer: z.string(), notRecorded: z.boolean() }).nullable(),
  /** The search, done once for a question and shared by its versions. */
  retrievalMs: z.number().nonnegative(),
  /** From putting the question to the model until the last reply was read, the check and the reading of facts included. */
  ms: z.number().nonnegative(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  /** Every call of this answer together, by the core's price list; null when a call has no price there. */
  costUsd: z.number().nonnegative().nullable(),
  error: z.enum(["provider_error", "bad_reply"]).nullable()
})

export type AnswerLine = z.infer<typeof ANSWER_LINE_SCHEMA>
export type Citation = z.infer<typeof CITATION_SCHEMA>
