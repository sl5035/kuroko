import { z } from "zod"
import { isoTimeSchema } from "../contract"

// What Linear answers, read with `z.object` at every level: a member a reply gains is Linear growing, not drift.
// A state's type and a team's visibility are any text: a word Linear adds is the mapping's to place, and no misfit.

/**
 * A time as Linear sends it, read into the form every time has. One that names no zone does not fit, since it would be read
 * in this Mac's own; neither does a moment that form cannot write.
 */
const timeSchema = z.iso
  .datetime({ offset: true })
  .transform((text) => new Date(Date.parse(text)).toISOString())
  .pipe(isoTimeSchema)
/** A day with no time of day, as Linear sends a due date and a target date. */
const daySchema = z.iso.date()
const idSchema = z.string().min(1)
/** A link as an event carries one: the event schema takes no text for a link that is none. */
const urlSchema = z.string().url()
const namedSchema = z.object({ id: idSchema, name: z.string() })
/** An issue's state, and a project's status. */
const stateSchema = namedSchema.extend({ type: z.string() })
/** Whether a list goes on: all that is asked of a list read in one request, which is not taken for whole when it does. */
const moreSchema = z.object({ hasNextPage: z.boolean() })

/** Where a list goes on. Linear gives no cursor for an empty page. */
export const pageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().min(1).nullable() })

/** A page of a list. Its items are read one by one, each by its own schema: one that does not fit is no failure of the page. */
export const pageSchema = z.object({ nodes: z.array(z.unknown()), pageInfo: pageInfoSchema })
/** A list read in one request, its items left to be read as a page's are. */
export const listSchema = z.object({ nodes: z.array(z.unknown()), pageInfo: moreSchema })

/** One entry of an issue's history. A side that is null was unset or did not change: a field changed where its two sides differ. */
export const historyEntrySchema = z.object({
  id: idSchema,
  createdAt: timeSchema,
  actorId: idSchema.nullable(),
  fromAssigneeId: idSchema.nullable(),
  toAssigneeId: idSchema.nullable(),
  fromStateId: idSchema.nullable(),
  toStateId: idSchema.nullable(),
  fromDueDate: daySchema.nullable(),
  toDueDate: daySchema.nullable(),
  fromPriority: z.number().nullable(),
  toPriority: z.number().nullable()
})
export type HistoryEntry = z.output<typeof historyEntrySchema>
export const historySchema = z.object({ nodes: z.array(historyEntrySchema), pageInfo: pageInfoSchema })

export const issueSchema = z.object({
  id: idSchema,
  identifier: z.string().min(1),
  title: z.string(),
  description: z.string().nullable(),
  url: urlSchema,
  priority: z.number(),
  priorityLabel: z.string(),
  dueDate: daySchema.nullable(),
  createdAt: timeSchema,
  updatedAt: timeSchema,
  trashed: z.boolean().nullable(),
  previousIdentifiers: z.array(z.string().min(1)),
  state: stateSchema,
  assignee: namedSchema.nullable(),
  creator: namedSchema.nullable(),
  project: namedSchema.nullable(),
  /** The first page of the issue's history. */
  history: historySchema
})
export type IssueNode = z.output<typeof issueSchema>

export const commentSchema = z.object({
  id: idSchema,
  body: z.string(),
  url: urlSchema,
  createdAt: timeSchema,
  updatedAt: timeSchema,
  quotedText: z.string().nullable(),
  // Linear's schema lets a comment be on no issue. The stream asks for comments on issues, and one on none has no parent to name.
  issueId: idSchema,
  issue: z.object({ trashed: z.boolean().nullable() }),
  user: namedSchema.extend({ app: z.boolean() }).nullable(),
  externalUser: namedSchema.nullable(),
  /** The bot Linear credits a comment to. With one and no external person, or written by an app's user, a comment is a bot's. */
  botActor: z.object({ type: z.string() }).nullable()
})
export type CommentNode = z.output<typeof commentSchema>

/** The first of a project's teams, for its visibility: a list that goes on does not say that every team is public. */
const teamsSchema = z.object({ nodes: z.array(z.object({ visibility: z.string() })), pageInfo: moreSchema })

export const projectSchema = z.object({
  id: idSchema,
  name: z.string(),
  description: z.string(),
  content: z.string().nullable(),
  url: urlSchema,
  createdAt: timeSchema,
  updatedAt: timeSchema,
  trashed: z.boolean().nullable(),
  targetDate: daySchema.nullable(),
  status: stateSchema,
  lead: namedSchema.nullable(),
  creator: namedSchema.nullable(),
  teams: teamsSchema
})
export type ProjectNode = z.output<typeof projectSchema>

export const userSchema = z.object({
  id: idSchema,
  // A person's event needs a name to show them by. Their nick name and their address may be empty.
  name: z.string().min(1),
  displayName: z.string(),
  email: z.string(),
  app: z.boolean(),
  url: urlSchema,
  createdAt: timeSchema,
  updatedAt: timeSchema
})
export type UserNode = z.output<typeof userSchema>

/** What a read's first request asks of its stream: one item at most, and whether the list goes on. */
export const changedSchema = z.object({ nodes: z.array(z.object({ id: idSchema })), pageInfo: moreSchema })
/** The workspace, which Linear calls an organization: when it was made. */
export const organizationSchema = z.object({ createdAt: timeSchema })
/**
 * The stream's team as the key sees it now: a list of one, and of none for a team the key no longer shows. An empty list
 * that says it goes on does not fit, since a team is not called gone on a list that is not whole.
 */
export const teamOfStreamSchema = z
  .object({ nodes: z.array(z.object({ id: idSchema, visibility: z.string() })), pageInfo: moreSchema })
  .refine(({ nodes, pageInfo }) => nodes.length > 0 || !pageInfo.hasNextPage, { path: ["pageInfo", "hasNextPage"] })

/** What `Viewer` answers: who the key acts as, and one page of the teams it shows. */
export const viewerSchema = z.object({
  viewer: namedSchema,
  teams: z.object({
    nodes: z.array(z.object({ id: idSchema, key: z.string(), name: z.string(), visibility: z.string() })),
    pageInfo: pageInfoSchema
  })
})
/** What `UserNames` answers: the names of the people a history names by their ids. */
export const userNamesSchema = z.object({ users: z.object({ nodes: z.array(namedSchema), pageInfo: moreSchema }) })
/** What `StateNames` answers: the names and the types of the states a history names by their ids. */
export const stateNamesSchema = z.object({ workflowStates: z.object({ nodes: z.array(stateSchema), pageInfo: moreSchema }) })
/** What `IssueHistory` answers: a further page of one issue's history, in a list that is empty once the issue is gone. */
export const moreHistorySchema = z.object({ issues: z.object({ nodes: z.array(z.object({ id: idSchema, history: historySchema })) }) })

/**
 * All that a deletion takes of an issue: its id, when Linear last updated it, and Linear's word that it is in the trash. An
 * issue that fits no other schema is read by this one, so that no other member of it can keep its deletion from being told.
 */
export const trashedSchema = z.object({ id: idSchema, updatedAt: timeSchema, trashed: z.literal(true) })
/** The same of a project, with the teams that label it. Teams that cannot be read are read as none shown: it is deleted all the same. */
export const trashedProjectSchema = trashedSchema.extend({ teams: teamsSchema.catch({ nodes: [], pageInfo: { hasNextPage: false } }) })

/** What a listing reads of an issue, and of a project: its id, and whether it is in the trash. */
export const issueIdSchema = z.object({ id: idSchema, trashed: z.boolean().nullable() })
/** What a listing reads of a comment: its id, and what says whether it is a bot's or on an issue that is in the trash. */
export const commentIdSchema = z.object({
  id: idSchema,
  user: z.object({ app: z.boolean() }).nullable(),
  externalUser: z.object({ id: idSchema }).nullable(),
  botActor: z.object({ type: z.string() }).nullable(),
  issue: z.object({ trashed: z.boolean().nullable() })
})
