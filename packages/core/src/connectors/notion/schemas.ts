import { z } from "zod"
import { isoTimeSchema } from "../contract"
import { momentOf, notionId } from "./names"

// What Notion's API answers. A reply is read with `z.object`, never `z.strictObject`: Notion adds members in every version,
// and says that a strict reader will break.

/** An id as Notion writes it, dashed or not, read into the one form Kuroko keeps. */
const idSchema = z.string().transform(notionId).pipe(z.string())
/** A time as Notion writes it, read into the form every time has. */
const timeSchema = z.string().transform(momentOf).pipe(isoTimeSchema)
/** Someone a reply names by their id alone. */
const partialUserSchema = z.object({ id: idSchema })

/** A person or a bot; since Notion's version of 2026-12-01, a person who has no name has a null one. */
export const userSchema = z.object({
  id: idSchema,
  type: z.string(),
  name: z.string().nullable(),
  // A connection that may not read email addresses is given none.
  person: z.object({ email: z.string().nullish() }).optional()
})
export type NotionUser = z.output<typeof userSchema>

/** The bot a token acts through: a personal access token's is owned by the person who made it, a connection's by the workspace. */
export const meSchema = userSchema.extend({
  bot: z.object({
    owner: z.object({ type: z.string(), user: z.object({ id: idSchema, name: z.string().nullish() }).optional() }),
    workspace_name: z.string().nullish()
  })
})

/** Where a page, a block or a database lies, as far as a read follows it. */
export type Parent = { type: "workspace" } | { type: "page" | "data_source" | "block"; id: string } | { type: "other" }
const FOLLOWED_PARENTS: ReadonlySet<string> = new Set(["workspace", "page_id", "data_source_id", "block_id"])

/** A parent as Notion writes it; one of any other kind (an agent's, one Notion adds) is other, and leads a read to no page. */
export const parentSchema = z.union([
  z.object({ type: z.literal("workspace") }).transform((): Parent => ({ type: "workspace" })),
  z.object({ type: z.literal("page_id"), page_id: idSchema }).transform((parent): Parent => ({ type: "page", id: parent.page_id })),
  z
    .object({ type: z.literal("data_source_id"), data_source_id: idSchema, database_id: idSchema })
    .transform((parent): Parent => ({ type: "data_source", id: parent.data_source_id })),
  z.object({ type: z.literal("block_id"), block_id: idSchema }).transform((parent): Parent => ({ type: "block", id: parent.block_id })),
  // A kind a read follows is read as that kind or not at all: one whose id is no id is never passed over as other.
  z.object({ type: z.string().refine((type) => !FOLLOWED_PARENTS.has(type)) }).transform((): Parent => ({ type: "other" }))
])

/** A page, or a database's row, which is a page; its properties are left to be read one by one, each by its type. */
export const pageSchema = z.object({
  id: idSchema,
  created_time: timeSchema,
  last_edited_time: timeSchema,
  created_by: partialUserSchema,
  last_edited_by: partialUserSchema,
  parent: parentSchema,
  // `archived` is gone since Notion's version of 2026-03-11, and a row's `is_archived` is a state of the row, not the trash.
  in_trash: z.boolean(),
  url: z.string(),
  properties: z.record(z.string(), z.unknown())
})
export type NotionPage = z.output<typeof pageSchema>

/** A page of a search's or a query's results, each still to be read by its own schema. */
export const listSchema = z.object({
  results: z.array(z.unknown()),
  next_cursor: z.string().min(1).nullable(),
  has_more: z.boolean(),
  /** "incomplete" where Notion cut the results short. */
  request_status: z.object({ type: z.string() }).optional()
})

/** A page's content as Notion-flavored Markdown, where a block Notion could not load is an `<unknown>` tag whose id is named. */
export const markdownSchema = z.object({
  id: idSchema,
  markdown: z.string(),
  truncated: z.boolean(),
  unknown_block_ids: z.array(idSchema)
})

/** A database's data source, read for where its database lies: its rows lie there too. */
export const dataSourceSchema = z.object({ id: idSchema, database_parent: parentSchema, in_trash: z.boolean() })

/** A block, read for where it lies: a page in a toggle or a column lies in a block. */
export const blockSchema = z.object({ id: idSchema, parent: parentSchema, in_trash: z.boolean() })

/** What a failure's body says: a limited request's names the limit it met, one of which Notion says never to retry. */
export const errorSchema = z.object({
  code: z.string(),
  additional_data: z.object({ rate_limit_reason: z.string().optional() }).optional()
})

// The property that holds a page's title, whatever its name: a row's is named as its database names it.
const titlePropertySchema = z.object({ type: z.literal("title"), title: z.array(z.object({ plain_text: z.string() })) })

/** The plain text of a page's title; "" for a page with none. */
export function titleOf(page: NotionPage): string {
  for (const property of Object.values(page.properties)) {
    const title = titlePropertySchema.safeParse(property)
    if (title.success) return title.data.title.map((run) => run.plain_text).join("")
  }
  return ""
}
