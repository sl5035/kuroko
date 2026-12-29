import { z } from "zod"

// What GitHub's REST API sends. A reply is read with `z.object`, never `z.strictObject`: a member it gains is the API growing.

/** A time as GitHub writes it, in whole seconds. */
export const GITHUB_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

// The runtime takes a day its month lacks for a day of the next month: a time is a moment only if it reads back as it was written.
function isMoment(time: string): boolean {
  const at = Date.parse(time)
  return !Number.isNaN(at) && new Date(at).toISOString() === `${time.slice(0, 19)}.000Z`
}
const timeSchema = z.string().regex(GITHUB_TIME).refine(isMoment)

/** Someone as an issue, a comment or a timeline event shows them. `type` is where GitHub marks a bot: it is then "Bot". */
export const userSchema = z.object({
  id: z.int().positive(),
  login: z.string().min(1),
  type: z.string().optional(),
  html_url: z.string().url().optional()
})
export type GithubUser = z.output<typeof userSchema>

/** A row of the issues list, and the answer to asking for one issue: an issue, or a pull request when it has `pull_request`. */
export const issueSchema = z.object({
  id: z.int().positive(),
  number: z.int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(["open", "closed"]),
  state_reason: z.string().nullish(),
  user: userSchema.nullable(),
  assignees: z.array(userSchema).nullish(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  milestone: z.object({ title: z.string() }).nullish(),
  type: z.object({ name: z.string() }).nullish(),
  draft: z.boolean().optional(),
  pull_request: z.object({ merged_at: timeSchema.nullish() }).optional(),
  created_at: timeSchema,
  updated_at: timeSchema
})
export type GithubIssue = z.output<typeof issueSchema>

const commentSchema = z.object({
  id: z.int().positive(),
  html_url: z.string().url(),
  user: userSchema.nullable(),
  body: z.string().nullish(),
  created_at: timeSchema,
  updated_at: timeSchema
})
// The address of what a comment was made on ends in that issue's or pull request's number. At most 15 digits: a number
// holds every such value exactly, and the parent's id is built from it.
const parentAddressSchema = z.string().regex(/\/[1-9]\d{0,14}$/)

/** A row of the list of comments on issues and pull requests. */
export const issueCommentSchema = commentSchema.extend({ issue_url: parentAddressSchema })
export type GithubIssueComment = z.output<typeof issueCommentSchema>

/** A row of the list of comments on the lines of a pull request's diff. */
export const reviewCommentSchema = commentSchema.extend({
  pull_request_url: parentAddressSchema,
  path: z.string(),
  line: z.int().nullish()
})
export type GithubReviewComment = z.output<typeof reviewCommentSchema>

/** What a row of a list says of itself, read before the row's own schema: it places the row in its list and names one that does not fit. */
export const rowLabelsSchema = z.object({
  id: z.int().positive().optional().catch(undefined),
  number: z.int().positive().optional().catch(undefined),
  updated_at: timeSchema.optional().catch(undefined),
  pull_request: z.unknown().optional()
})
export type RowLabels = z.output<typeof rowLabelsSchema>

/** A page of a list, each row still to be read by its own schema. */
export const rowsSchema = z.array(z.unknown())

/** A repository, as much of it as an item's event carries. */
export const repositorySchema = z.object({ id: z.int().positive(), full_name: z.string().min(1), private: z.boolean() })
export type GithubRepository = z.output<typeof repositorySchema>

/** The repository itself, as much of it as reading its code takes. */
export const codeRepositorySchema = repositorySchema.extend({
  node_id: z.string().min(1),
  html_url: z.string().url(),
  default_branch: z.string().min(1)
})

// The id of an object in git: only its digits ever reach a query.
const gitIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)

/** A branch, by its newest commit. */
export const branchSchema = z.object({
  commit: z.object({
    sha: gitIdSchema,
    commit: z.object({ committer: z.object({ date: timeSchema }), tree: z.object({ sha: gitIdSchema }) })
  })
})

/** Every file and folder of a commit. `truncated` says that there are more than GitHub lists in one reply. */
export const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({ path: z.string().min(1), mode: z.string(), type: z.string(), sha: gitIdSchema, size: z.int().nonnegative().optional() })
  )
})

/** The contents a query asked for by their ids, each under the name the query gave it; null for one that is not there. */
export const contentsSchema = z.object({
  node: z.record(z.string(), z.object({ text: z.string().nullish(), isTruncated: z.boolean().optional() }).nullable())
})

/** Why a query failed, in the one word GitHub gives for it; its message is GitHub's own text, and is not read. */
export const queryErrorsSchema = z.object({ errors: z.array(z.object({ type: z.string().catch("") })).optional() })

/** Who a token acts as. */
export const meSchema = z.object({ id: z.int().positive(), login: z.string().min(1) })

/** What a failure's body says, where it says anything. */
export const messageSchema = z.object({ message: z.string() })

// The events of a timeline this connector reads. Every other event, and one of these in another shape, is passed over.
const eventSchema = z.object({ created_at: timeSchema, actor: userSchema.nullish() })
function named<const N extends string>(...names: N[]) {
  return z.enum(names)
}
export const timelineEventSchema = z.union([
  eventSchema.extend({ event: named("assigned", "unassigned"), assignee: userSchema }),
  eventSchema.extend({ event: named("labeled", "unlabeled"), label: z.object({ name: z.string() }) }),
  eventSchema.extend({ event: named("milestoned", "demilestoned"), milestone: z.object({ title: z.string() }) }),
  eventSchema.extend({ event: named("renamed"), rename: z.object({ from: z.string(), to: z.string() }) }),
  eventSchema.extend({ event: named("closed"), state_reason: z.string().nullish() }),
  eventSchema.extend({ event: named("reopened", "merged", "convert_to_draft", "ready_for_review") }),
  eventSchema.extend({ event: named("review_requested", "review_request_removed"), requested_reviewer: userSchema.nullish() }),
  z.object({
    event: named("reviewed"),
    user: userSchema.nullable(),
    state: z.string(),
    body: z.string().nullish(),
    submitted_at: timeSchema
  })
])
export type TimelineEvent = z.output<typeof timelineEventSchema>

/** What any timeline event says of who did it and when, read to name the actor of an item's version. */
export const timelineActSchema = z.object({
  event: z.string().optional().catch(undefined),
  created_at: timeSchema.optional().catch(undefined),
  submitted_at: timeSchema.optional().catch(undefined),
  actor: userSchema.nullish().catch(undefined),
  user: userSchema.nullish().catch(undefined)
})
