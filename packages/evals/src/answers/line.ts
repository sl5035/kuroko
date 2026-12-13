import { z } from "zod"

/** The versions answered by a call of the run's own to a model, over what each is shown, by the name each has in the answers file. */
export const PROMPTED_VERSION_NAMES = [
  "rag",
  "rag-recheck",
  "rag-history",
  "timeline",
  "timeline-nocheck",
  "timeline-nodates",
  "timeline-small",
  "rag-lines",
  "rag-wide",
  "same-layout",
  "read-all",
  "timeline-built",
  "timeline-full",
  "full-no-spoken",
  "full-no-marks",
  "full-no-linking",
  "rag-small",
  "rag-history-small",
  "rag-lines-small",
  "rag-wide-small",
  "same-layout-small",
  "read-all-small",
  "timeline-built-small",
  "timeline-full-small",
  "rag-new",
  "rag-history-new",
  "timeline-tracker",
  "wide-full",
  "rag-deep",
  "decision-index"
] as const

/**
 * The versions a core answers by itself on the home that links by meaning: `agent` is its deeper search alone, run at once on the
 * question with the timeline tool withheld, and `product` is the product's own answer to the question typed.
 */
export const CORE_VERSION_NAMES = ["agent", "product"] as const

/** The versions of the answerer that are compared, by the name each has in the answers file. */
export const VERSION_NAMES = [...PROMPTED_VERSION_NAMES, ...CORE_VERSION_NAMES] as const

export type PromptedVersionName = (typeof PROMPTED_VERSION_NAMES)[number]
export type CoreVersionName = (typeof CORE_VERSION_NAMES)[number]
export type VersionName = (typeof VERSION_NAMES)[number]

export function isCoreVersion(version: VersionName): version is CoreVersionName {
  return CORE_VERSION_NAMES.some((name) => name === version)
}

export function isPromptedVersion(version: VersionName): version is PromptedVersionName {
  return !isCoreVersion(version)
}

/**
 * The switches of a version: what evidence it is shown, whether an item's excerpt keeps the changes written into it, what it is
 * shown of the tracker items in play, what it is told, whether its answer is checked, and which model writes it.
 */
export interface Version {
  /**
   * `hits` is the top hits of one search, with the tracker histories `tracker` names; `line-days` those hits with each line of a
   * document marked with the day it was first written; `wide-line-days` the same over a wider search; `statements` the hits with
   * line days, then the dated statements code picks from a wider search; `workspace` everything the workspace holds, and no search;
   * `pack` the hits, then what the product's pack adds to them; `wide-pack` the wider search as `wide-line-days` shows it, then what
   * the pack of the top hits adds to them; `deep` the hits of the widest search the core answers, as many as fit a budget of
   * characters, with line days; `picked` the chunks a picks file names for the question, as many as fit that budget, with line days.
   */
  evidence: "hits" | "line-days" | "wide-line-days" | "statements" | "workspace" | "pack" | "wide-pack" | "deep" | "picked"
  /** Whether the excerpt of an issue or a pull request is shown with the record of its changes that the core wrote at its end. */
  excerptHistory: boolean
  /** `dated` shows each value with the days it held and marks today's; `undated` shows the values alone, in alphabetical order. */
  tracker: "none" | "dated" | "undated"
  /** `first` for the seven versions answered before every later one, whose prompts stay as they were; `every-kind` for the rest. */
  instructions: "first" | "every-kind"
  check: boolean
  model: "fast" | "small"
}

const FIRST = { evidence: "hits", instructions: "first" } as const
// The later versions are answered by one call each, and share one text that describes every kind of evidence.
const LATER = { tracker: "none", instructions: "every-kind", check: false } as const

export const VERSIONS: Readonly<Record<PromptedVersionName, Version>> = {
  rag: { ...FIRST, excerptHistory: false, tracker: "none", check: false, model: "fast" },
  "rag-recheck": { ...FIRST, excerptHistory: false, tracker: "none", check: true, model: "fast" },
  "rag-history": { ...FIRST, excerptHistory: true, tracker: "none", check: true, model: "fast" },
  timeline: { ...FIRST, excerptHistory: false, tracker: "dated", check: true, model: "fast" },
  "timeline-nocheck": { ...FIRST, excerptHistory: false, tracker: "dated", check: false, model: "fast" },
  "timeline-nodates": { ...FIRST, excerptHistory: false, tracker: "undated", check: true, model: "fast" },
  "timeline-small": { ...FIRST, excerptHistory: false, tracker: "dated", check: true, model: "small" },
  "rag-lines": { ...LATER, evidence: "line-days", excerptHistory: true, model: "fast" },
  "rag-wide": { ...LATER, evidence: "wide-line-days", excerptHistory: true, model: "fast" },
  "same-layout": { ...LATER, evidence: "statements", excerptHistory: true, model: "fast" },
  "read-all": { ...LATER, evidence: "workspace", excerptHistory: false, model: "fast" },
  "timeline-built": { ...LATER, evidence: "pack", excerptHistory: true, model: "fast" },
  "timeline-full": { ...LATER, evidence: "pack", excerptHistory: true, model: "fast" },
  "full-no-spoken": { ...LATER, evidence: "pack", excerptHistory: true, model: "fast" },
  "full-no-marks": { ...LATER, evidence: "pack", excerptHistory: true, model: "fast" },
  "full-no-linking": { ...LATER, evidence: "pack", excerptHistory: true, model: "fast" },
  "rag-small": { ...LATER, evidence: "hits", excerptHistory: false, model: "small" },
  "rag-history-small": { ...LATER, evidence: "hits", excerptHistory: true, model: "small" },
  "rag-lines-small": { ...LATER, evidence: "line-days", excerptHistory: true, model: "small" },
  "rag-wide-small": { ...LATER, evidence: "wide-line-days", excerptHistory: true, model: "small" },
  "same-layout-small": { ...LATER, evidence: "statements", excerptHistory: true, model: "small" },
  "read-all-small": { ...LATER, evidence: "workspace", excerptHistory: false, model: "small" },
  "timeline-built-small": { ...LATER, evidence: "pack", excerptHistory: true, model: "small" },
  "timeline-full-small": { ...LATER, evidence: "pack", excerptHistory: true, model: "small" },
  // What rag, rag-history and timeline are shown, under the text every later version is told and with no check, so that they compare.
  "rag-new": { ...LATER, evidence: "hits", excerptHistory: false, model: "fast" },
  "rag-history-new": { ...LATER, evidence: "hits", excerptHistory: true, model: "fast" },
  "timeline-tracker": { ...LATER, evidence: "hits", excerptHistory: false, tracker: "dated", model: "fast" },
  // What rag-wide is shown, with the timeline's records and marks added: the timeline over the wider search.
  "wide-full": { ...LATER, evidence: "wide-pack", excerptHistory: true, model: "fast" },
  // Two ways to fill one budget of characters: the core's own ranking, and the ranking of an index of what each chunk settles.
  "rag-deep": { ...LATER, evidence: "deep", excerptHistory: true, model: "fast" },
  "decision-index": { ...LATER, evidence: "picked", excerptHistory: true, model: "fast" }
}

const CITATION_SCHEMA = z.strictObject({ source: z.string(), objectId: z.string() })

/**
 * Why a line holds no answer, which the next run in its file asks again: the provider failed, the reply could not be read, or the core
 * held back the deeper search a product's answer was due, as it does past its limits on them.
 */
export const ANSWER_ERRORS = ["provider_error", "bad_reply", "held_back"] as const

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
  /** The searches the version's evidence rests on, each done once for a question and shared by the versions shown it. */
  retrievalMs: z.number().nonnegative(),
  /** From putting the question to the model until the last reply was read, the check and the reading of facts or the pack included. */
  ms: z.number().nonnegative(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  /** Every call of this answer together, by the core's price list; null when a call has no price there. */
  costUsd: z.number().nonnegative().nullable(),
  error: z.enum(ANSWER_ERRORS).nullable(),
  /** Whether a product's answer was composed from the tracker's record by code, with no answer model asked; only product has it. */
  fromRecord: z.boolean().optional()
})

export type AnswerLine = z.infer<typeof ANSWER_LINE_SCHEMA>
export type Citation = z.infer<typeof CITATION_SCHEMA>
