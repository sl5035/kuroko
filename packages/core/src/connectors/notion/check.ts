import { z } from "zod"
import { personRef, type CheckResult, type Container } from "../contract"
import { AuthFailedError, SchemaDriftError } from "../errors"
import { readBody } from "../transport"
import { searchBody } from "./bodies"
import type { NotionClient } from "./client"
import { notionId, SOURCE } from "./names"
import { MARKDOWN_VERSION } from "./pages"
import { listSchema, meSchema, pageSchema, titleOf, type NotionPage } from "./schemas"
import { PAGE_SIZE } from "./stream"

/** The most replies of search a check reads, a hundred pages each. */
export const CHECK_PAGES = 50
/** Notion's name for the capability without which a token reads nothing of a page. */
export const READ_CONTENT = "Read content"

// Who a credential acts as is called so where Notion names neither them nor the workspace.
const NAMELESS = "Notion"
// A reply of search, each result read as the rest of the connector reads a page.
const searchReplySchema = listSchema.extend({ results: z.array(pageSchema) })

/** A name as Notion gives it; null for none, and for one of blanks, which would show as none. */
function named(name: string | null | undefined): string | null {
  return name === null || name === undefined || name.trim() === "" ? null : name
}

/** The pages search shows the token, newest edit first, as far as a check reads; null where Notion refuses the search. */
async function searched(client: NotionClient, signal: AbortSignal): Promise<NotionPage[] | null> {
  const shown: NotionPage[] = []
  let startCursor: string | null = null
  for (let replies = 1; ; replies++) {
    const body = searchBody({ trash: false, pageSize: PAGE_SIZE, startCursor })
    const reply = await client.ask("POST", "/v1/search", signal, { body, reads: [403, 404] })
    if (reply.status === 403) return null
    // A connection that no page has been shared with yet may be answered so: it sees nothing to offer.
    if (reply.status === 404) return []
    const list = readBody(reply, searchReplySchema)
    shown.push(...list.results)
    // The check offers what it read: fifty replies hold 5,000 pages, short of the 10,000 at which Notion cuts a result.
    if (!list.has_more || replies === CHECK_PAGES) return shown
    // Asked again from its start, a search that goes on and names no cursor would show its first reply without end.
    if (list.next_cursor === null) throw new SchemaDriftError("next_cursor")
    startCursor = list.next_cursor
  }
}

/**
 * The pages at the top of what the token sees, each once, in the order shown: each whose parent is the workspace and, for a
 * connection, which sees only what is shared with it, each whose page above no reply showed.
 */
function offered(shown: readonly NotionPage[], connection: boolean): Container[] {
  const seen = new Set(shown.map(({ id }) => id))
  const containers = new Map<string, Container>()
  for (const page of shown) {
    const { parent } = page
    // A page in a block of a page out of sight is not: no request shows the block, and asking for it would answer 404.
    const top = parent.type === "workspace" || (connection && parent.type === "page" && !seen.has(parent.id))
    if (!top || containers.has(page.id)) continue
    containers.set(page.id, { id: page.id, name: named(titleOf(page)) ?? page.id, visibility: "private" })
  }
  return [...containers.values()]
}

/**
 * Asks Notion who the token acts as, which pages lie at the top of what it sees, and whether it may read a page's content.
 * `chosen` are the pages the account reads now: the content is read of the first of them, never of a page nobody chose.
 */
export async function checkCredential(client: NotionClient, chosen: readonly string[], signal: AbortSignal): Promise<CheckResult> {
  const nothing = { identity: null, missing: [], containers: [], expiresAt: null }
  const refused: Pick<CheckResult, "problem" | "missing"> = { problem: "forbidden", missing: [READ_CONTENT] }
  try {
    const me = await client.ask("GET", "/v1/users/me", signal, { reads: [403] })
    if (me.status === 403) return { ...nothing, ...refused }
    const { id, name, bot } = readBody(me, meSchema)
    // A personal access token acts as the person who made it, anything else as its own bot: a colleague's token sees other pages.
    const who = bot.owner.type === "user" ? bot.owner.user : { id, name }
    const identity =
      who === undefined ? null : { ref: personRef(SOURCE, who.id), name: named(who.name) ?? named(bot.workspace_name) ?? NAMELESS }
    const shown = await searched(client, signal)
    if (shown === null) return { ...nothing, ...refused, identity }
    const containers = offered(shown, bot.owner.type === "workspace")
    const result: CheckResult = { problem: null, identity, missing: [], containers, expiresAt: null }
    const own = chosen.find((page) => notionId(page) === page)
    const probed = own ?? containers[0]?.id
    if (probed === undefined) return result
    // A page nobody chose is asked for alone, which shows little more than search did; only a chosen page's Markdown is read.
    const reply =
      own === undefined
        ? await client.ask("GET", `/v1/pages/${probed}`, signal, { reads: [403, 404] })
        : await client.ask("GET", `/v1/pages/${own}/markdown`, signal, { query: MARKDOWN_VERSION, reads: [403, 404] })
    // A page deleted, or closed to the token, says nothing of what the token may read.
    return reply.status === 403 ? { ...result, ...refused } : result
  } catch (err) {
    // A token Notion refuses at any of these requests, or one that could not be sent at all, has failed.
    if (err instanceof AuthFailedError) return { problem: "auth_failed", ...nothing }
    throw err
  }
}
