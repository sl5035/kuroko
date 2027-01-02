import * as z from "zod"

/** UTC time in the fixed form YYYY-MM-DDTHH:MM:SS.sssZ, which plain string comparison orders. */
export const TIME_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

/** Who can see a piece of text at its source, so the user knows what is safe to read aloud. */
export const VISIBILITY_SCHEMA = z.enum(["public", "private", "dm"])

/** The legs of a search: what the question names by its key, the words it holds, and what it means. */
export const SEARCH_LEGS = ["exact", "keyword", "vector"] as const

export const SEARCH_LEG_SCHEMA = z.enum(SEARCH_LEGS)

/**
 * The legs of the ranking answers rest on: what the question names by its key, its words, and its meaning by a chunk's own vector or by
 * its notes'.
 */
export const RANK_LEGS = ["exact", "keyword", "chunk", "note"] as const

export type RankLeg = (typeof RANK_LEGS)[number]

/**
 * How a leg ended. Only "ok" and "partial" brought hits: "partial" is a search by meaning that could not reach every chunk,
 * some of them having no vector yet. "off" took no part: it had nothing to search with, or was not asked for.
 */
export const LEG_STATUS_SCHEMA = z.enum(["ok", "partial", "off", "timed_out", "failed"])

/** How each leg of a search ended: a search whose vector leg is neither "ok" nor "partial" rested on keys and words alone. */
export const LEG_STATUSES_SCHEMA = z.strictObject({
  exact: LEG_STATUS_SCHEMA,
  keyword: LEG_STATUS_SCHEMA,
  vector: LEG_STATUS_SCHEMA
})

export const ANSWER_ID_SCHEMA = z.string().min(1)

/**
 * How an answer can end. It is `cited` when its headline passed and a line of it cites an excerpt, and `partial` when lines
 * passed without that: the headline was dropped, or no line cites an excerpt, every one resting on the screen, the meeting or
 * general knowledge.
 */
export const ANSWER_OUTCOMES = ["cited", "partial", "conflicting", "not_recorded", "failed", "cancelled"] as const

export const ANSWER_OUTCOME_SCHEMA = z.enum(ANSWER_OUTCOMES)

/**
 * Why an answer says that nothing is recorded. `deep_unavailable`: a deeper search was due and the model for deep answers
 * cannot be offered tools. `limit_reached`: the deeper search reached its time, its input or its rounds before a line passed.
 * `not_in_code`: the search of the repositories' code found nothing that answers the question.
 */
export const ABSTAIN_REASON_SCHEMA = z.enum([
  "nothing_found",
  "source_stale",
  "model_said_so",
  "needs_deep_search",
  "unsupported",
  "deep_unavailable",
  "limit_reached",
  "not_in_code"
])

/** What kept an answer from being worked out; "interrupted" is an answer its core died in the middle of. */
export const ANSWER_ERROR_SCHEMA = z.enum(["not_configured", "rate_limited", "provider_error", "internal", "interrupted"])

export const ANSWER_VERDICT_SCHEMA = z.enum(["right", "wrong"])

/**
 * Where the check of what a line claims stands: a line a model wrote is `checking` until a second model's verdict is held to the
 * excerpts in code; one code composed from a tracker's record is `confirmed` at once. A `withdrawn` line keeps its number, not its text.
 */
export const ANSWER_LINE_STATES = ["checking", "confirmed", "not_confirmed", "withdrawn"] as const

export const ANSWER_LINE_STATE_SCHEMA = z.enum(ANSWER_LINE_STATES)

/**
 * Why a line is in its state. The first eight are what a check came to: `unavailable` is one that came late, failed or was never made.
 * `other_withdrawn` went with its headline or with another side of its conflict. No model checks a `record`: code composed that line.
 */
export const ANSWER_LINE_REASONS = [
  "supported",
  "not_stated",
  "contradicted",
  "superseded",
  "unordered",
  "bad_pointer",
  "pointer_mismatch",
  "unavailable",
  "other_withdrawn",
  "record"
] as const

export const ANSWER_LINE_REASON_SCHEMA = z.enum(ANSWER_LINE_REASONS)

/**
 * A line of an answer as it is shown. It passed every check in code before it was sent; whether a line a model wrote says what its
 * excerpts say is a second model's check, which `state` tells of. No model checks a line code composed from a tracker's record.
 */
export const ANSWER_LINE_SCHEMA = z
  .strictObject({
    // The line's number in its answer: its place among the lines shown, from 1. A line keeps its number for good.
    n: z.int().positive(),
    // An answer opens with a headline, or with several that read as one paragraph. A side of a conflict is a bullet: the outcome
    // says that the bullets disagree.
    kind: z.enum(["headline", "bullet"]),
    // What the line says, without its citation marks; empty for a line that was withdrawn.
    text: z.string(),
    // The numbers of the excerpts the line rests on; none for a line that was withdrawn.
    citations: z.array(z.int().positive()),
    // Whether it rests on the image sent with the question alone, citing no excerpt, the meeting or general knowledge: the core
    // cannot read an image, so the line's names and numbers were held against nothing, and nothing checks what it claims.
    screenOnly: z.boolean(),
    // Whether it cites general knowledge: what the model knows of the world, which no source of the team's holds and nothing checks.
    general: z.boolean(),
    // Whether it cites what was said in the meeting the question was asked in, which its names and numbers were held to.
    meeting: z.boolean(),
    state: ANSWER_LINE_STATE_SCHEMA,
    // Why the line is in that state; null while its check is under way, and then only.
    reason: ANSWER_LINE_REASON_SCHEMA.nullable(),
    // Whether the check found that the excerpts the line cites say it: true for the state `confirmed`, and for no other.
    confirmed: z.boolean()
  })
  .refine(({ state, reason }) => (state === "checking") === (reason === null))
  .refine(({ state, confirmed }) => (state === "confirmed") === confirmed)
  .refine(
    ({ state, text, citations, screenOnly, general, meeting }) =>
      state !== "withdrawn" || (text === "" && citations.length === 0 && !screenOnly && !general && !meeting)
  )

/** An excerpt an answer cites, with what it takes to show it; search.open opens it by its chunk. */
export const ANSWER_CITATION_SCHEMA = z.strictObject({
  // The number the answer's lines cite it by.
  n: z.int().positive(),
  chunkId: z.string(),
  source: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  ts: TIME_SCHEMA,
  visibility: VISIBILITY_SCHEMA
})

/** The tools a deeper search of what the team's tools recorded calls. */
export const FOLLOW_UP_TOOL_NAMES = ["search", "read", "timeline"] as const

/** The tools a search of the repositories' code calls. */
export const CODE_TOOL_NAMES = ["find_files", "search_code", "read_file"] as const

/** Every tool an answer's trail can name. */
export const TRAIL_TOOLS = [...FOLLOW_UP_TOOL_NAMES, ...CODE_TOOL_NAMES] as const

/**
 * One step of an answer's deeper search: a search, by its words, an item read around, by its title, or an item whose record was looked up,
 * by the key the call gave, and how many excerpts that showed; or one of a search of code. It is content: no log holds it, and it goes
 * when the answer's text does.
 */
export const TRAIL_STEP_SCHEMA = z.strictObject({
  // The round of calls it ran in, from 1.
  round: z.int().positive(),
  tool: z.enum(TRAIL_TOOLS),
  // The words searched for, the title of the excerpt read around, or the key of the item looked up, as the call gave it. Of code: the
  // part of a path or the pattern searched for, or the path of the file read with its lines.
  say: z.string(),
  // The excerpts it showed, those shown before among them. Of code: the files found, the lines that matched, or the lines read.
  found: z.int().nonnegative()
})

/** A chip: a line of the other side, as it was heard, for which an answer is ready and not shown. */
export const SUGGESTION_SCHEMA = z.strictObject({ answerId: ANSWER_ID_SCHEMA, meetingId: z.string(), heard: z.string().min(1) })

/** Where chips stand: the one that shows, if any, and whether they are paused after three in a row were dismissed or expired. */
export const SUGGESTION_STATE_SCHEMA = z.strictObject({ chip: SUGGESTION_SCHEMA.nullable(), paused: z.boolean() })

/** How long the stages of an answer took, in milliseconds; null for a stage the answer never reached. */
export const ANSWER_TIMINGS_SCHEMA = z.strictObject({
  retrievalMs: z.number().nullable(),
  // From the request to the model being sent to the first piece of its reply.
  firstTextMs: z.number().nullable(),
  // From the question to the first line that was shown.
  firstLineMs: z.number().nullable(),
  // From the question to the moment a line was first confirmed; null when no line ended confirmed.
  firstConfirmedMs: z.number().nullable(),
  totalMs: z.number()
})
