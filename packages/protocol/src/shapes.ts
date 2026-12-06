import * as z from "zod"

/** UTC time in the fixed form YYYY-MM-DDTHH:MM:SS.sssZ, which plain string comparison orders. */
export const TIME_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

/** The legs of a search: what the question names by its key, the words it holds, and what it means. */
export const SEARCH_LEGS = ["exact", "keyword", "vector"] as const

export const SEARCH_LEG_SCHEMA = z.enum(SEARCH_LEGS)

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
 * passed without that: the headline was dropped, or every line rests on the user's screen alone.
 */
export const ANSWER_OUTCOMES = ["cited", "partial", "conflicting", "not_recorded", "failed", "cancelled"] as const

export const ANSWER_OUTCOME_SCHEMA = z.enum(ANSWER_OUTCOMES)

/** Why an answer says that nothing is recorded. */
export const ABSTAIN_REASON_SCHEMA = z.enum(["nothing_found", "source_stale", "model_said_so", "needs_deep_search", "unsupported"])

/** What kept an answer from being worked out; "interrupted" is an answer its core died in the middle of. */
export const ANSWER_ERROR_SCHEMA = z.enum(["not_configured", "rate_limited", "provider_error", "internal", "interrupted"])

export const ANSWER_VERDICT_SCHEMA = z.enum(["right", "wrong"])

/**
 * A line of an answer as it is shown. It passed every check before it was sent. The checks compare its words with the
 * excerpts it cites: whether it says of them what they say is another check, which `confirmed` tells of.
 */
export const ANSWER_LINE_SCHEMA = z.strictObject({
  // A side of a conflict is a bullet: the outcome says that the bullets disagree.
  kind: z.enum(["headline", "bullet"]),
  // What the line says, without its citation marks.
  text: z.string(),
  // The numbers of the excerpts the line rests on.
  citations: z.array(z.int().positive()),
  // Whether it rests on the image sent with the question alone: the core cannot read an image, so the line's names and
  // numbers were held against nothing.
  screenOnly: z.boolean(),
  // Whether a check of what the line claims found that the excerpts it cites say it. No core tells what that check came
  // to yet, so none sends true: show a line as unconfirmed, since it can say the opposite of an excerpt in the excerpt's own words.
  confirmed: z.boolean()
})

/** An excerpt an answer cites, with what it takes to show it; search.open opens it by its chunk. */
export const ANSWER_CITATION_SCHEMA = z.strictObject({
  // The number the answer's lines cite it by.
  n: z.int().positive(),
  chunkId: z.string(),
  source: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  ts: TIME_SCHEMA
})

/** How long the stages of an answer took, in milliseconds; null for a stage the answer never reached. */
export const ANSWER_TIMINGS_SCHEMA = z.strictObject({
  retrievalMs: z.number().nullable(),
  // From the request to the model being sent to the first piece of its reply.
  firstTextMs: z.number().nullable(),
  // From the question to the first line that was shown.
  firstLineMs: z.number().nullable(),
  totalMs: z.number()
})
