import { z } from "zod"
import { personRef, type ItemFailure, type SourceEvent } from "../contract"
import { SchemaDriftError } from "../errors"
import { readBody, type Reply } from "../transport"
import type { NotionClient } from "./client"
import { childrenOf, mentionedUsers, plainText, type PageChildren } from "./markdown"
import { pageObjectId, personOf, SOURCE } from "./names"
import { propertyLines, usersOf } from "./properties"
import { markdownSchema, titleOf, userSchema, type NotionPage, type NotionUser } from "./schemas"

/**
 * How long after its last edit a page is read, in milliseconds by Notion's clock: Notion may keep an edit to the minute, and
 * a second edit within it would come under the first's version name and be dropped as that version.
 */
export const READ_AFTER_MS = 90_000

type Via = SourceEvent["via"]

const CHILD_WITHOUT_ID = "child_without_id"
const ITEM_UNREAD = "item_unread"
const SCHEMA_DRIFT = "schema_drift"
/** The form of Notion's Markdown whose tags the reader knows: the default of the version every request names, asked by name. */
export const MARKDOWN_VERSION = "markdown_version=v2"
// A connection that may not read people is answered 403, and someone Notion no longer finds 404: neither is named.
const NAMELESS: readonly number[] = [403, 404]
// Notion's API tells nobody who else sees a page, and a personal token sees its owner's private pages too.
const VISIBILITY = "private"
// What the contract takes for an event's address: a page's that is none is stored as no address.
const urlSchema = z.string().url()

/** Whether a page edited then may be read now: 90 s past its last edit by the `date` of the reply that showed it. */
export function readableAt(lastEdited: string, replyDate: string): boolean {
  return Date.parse(lastEdited) + READ_AFTER_MS <= Date.parse(replyDate)
}

/** What the pages of one read share. */
export interface PageContext {
  client: NotionClient
  /** A page last edited before this is read for what lies under it and stored as nothing; null stores everything. */
  since: string | null
  /** Each person asked for in this read, and what Notion answered: null for one it did not name. */
  users: Map<string, NotionUser | null>
  signal: AbortSignal
}

/** What reading one page came to, and how many requests it sent. */
export type PageOutcome =
  | { kind: "read"; events: SourceEvent[]; children: PageChildren; requests: number }
  | { kind: "old"; children: PageChildren; requests: number }
  | { kind: "failed"; failure: ItemFailure; requests: number }

/**
 * A page as its events, the people it names before it. `page` is the object a reply showed, held before the Markdown is asked
 * for: the text stored under its version is never older than that version, and an edit in between is read under its own.
 */
export async function readPage(context: PageContext, page: NotionPage, via: Via): Promise<PageOutcome> {
  const { client, since, users, signal } = context
  let requests = 1
  const failed = (reason: string): PageOutcome => ({ kind: "failed", failure: failureOf(page, reason), requests })
  const reply = await client.ask("GET", `/v1/pages/${page.id}/markdown`, signal, { query: MARKDOWN_VERSION, reads: [404] })
  // The page answered and its content does not: it went, or was closed to the token, in between.
  if (reply.status === 404) return failed(ITEM_UNREAD)
  const markdown = fitting(reply, markdownSchema)?.markdown
  if (markdown === undefined) return failed(SCHEMA_DRIFT)
  const children = childrenOf(markdown)
  if (children === null) return failed(CHILD_WITHOUT_ID)
  if (since !== null && page.last_edited_time < since) return { kind: "old", children, requests }
  const row = page.parent.type === "data_source"
  const named = new Set([page.created_by.id, page.last_edited_by.id, ...mentionedUsers(markdown), ...(row ? usersOf(page.properties) : [])])
  for (const id of named) {
    if (users.has(id)) continue
    requests += 1
    const answer = await client.ask("GET", `/v1/users/${id}`, signal, { reads: NAMELESS })
    const user = NAMELESS.includes(answer.status) ? null : fitting(answer, userSchema)
    if (user === undefined) return failed(SCHEMA_DRIFT)
    users.set(id, user)
  }
  const nameOf = (id: string): string | null => nameIn(users.get(id) ?? null)
  const content = plainText(markdown, nameOf)
  // A row's properties come first. Its database's title is not copied in: a renaming would leave every row's copy stale.
  const text = row ? [propertyLines(page.properties, nameOf).join("\n"), content].filter((part) => part !== "").join("\n\n") : content
  const version = page.last_edited_time
  const document: SourceEvent = {
    source: SOURCE,
    objectId: pageObjectId(page.id),
    kind: "document",
    op: "upsert",
    sourceVersion: version,
    via,
    occurredAt: version,
    actorRef: personOf(page.last_edited_by.id),
    visibility: VISIBILITY,
    payload: {
      url: urlSchema.safeParse(page.url).success ? page.url : null,
      createdAt: page.created_time,
      authorName: nameOf(page.created_by.id),
      title: titleOf(page),
      text,
      containerId: null
    }
  }
  const people = [...named].flatMap((id) => personEvents(id, users.get(id) ?? null, document))
  return { kind: "read", events: [...people, document], children, requests }
}

/**
 * The deletion of a page in the trash, or under one there, at its last edit and with no actor, named apart from the version it
 * deletes: under that version's name the log would take it for that version.
 */
export function tombstoneOf(page: Pick<NotionPage, "id" | "last_edited_time">, via: Via): SourceEvent {
  const version = page.last_edited_time
  return {
    source: SOURCE,
    objectId: pageObjectId(page.id),
    kind: "document",
    op: "tombstone",
    sourceVersion: `${version}+trashed`,
    via,
    occurredAt: version,
    actorRef: null,
    visibility: VISIBILITY,
    payload: null
  }
}

/** A person a version of a page names, as an event at that version's name and time; none for one Notion gives no name. */
function personEvents(id: string, user: NotionUser | null, shownBy: SourceEvent): SourceEvent[] {
  const displayName = nameIn(user)
  if (user === null || displayName === null) return []
  const email = user.person?.email ?? null
  return [
    {
      source: SOURCE,
      objectId: personRef(SOURCE, id),
      kind: "person",
      op: "upsert",
      sourceVersion: shownBy.sourceVersion,
      via: shownBy.via,
      occurredAt: shownBy.occurredAt,
      actorRef: null,
      visibility: VISIBILITY,
      payload: { url: null, createdAt: null, displayName, handle: null, email: email === "" ? null : email, bot: user.type === "bot" }
    }
  ]
}

/** A person's name; null where Notion gives none, or one of blanks, which names nobody either. */
function nameIn(user: NotionUser | null): string | null {
  const name = user?.name ?? null
  return name === null || name.trim() === "" ? null : name
}

/** A page that could not be read, named as its event would be. */
function failureOf(page: NotionPage, reason: string): ItemFailure {
  return { source: SOURCE, kind: "document", objectId: pageObjectId(page.id), reason }
}

/** What a reply holds by its schema; undefined for one that does not fit, which fails the page it was asked for and not the read. */
function fitting<T>(reply: Reply, schema: z.ZodType<T>): T | undefined {
  try {
    return readBody(reply, schema)
  } catch (err) {
    if (err instanceof SchemaDriftError) return undefined
    throw err
  }
}
