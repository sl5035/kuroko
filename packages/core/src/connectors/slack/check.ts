import { personRef, type CheckResult, type Container, type Visibility } from "../contract"
import { AuthFailedError, ForbiddenError, SchemaDriftError } from "../errors"
import { readBody, readItems, type Reply } from "../transport"
import type { SlackClient } from "./client"
import { CHANNEL_SCOPES, DIRECT_MESSAGE_SCOPES } from "./manifest"
import { SOURCE } from "./mapping"
import { askName } from "./names"
import { conversationSchema, conversationsPageSchema, type SlackConversation } from "./schemas"

/** The most pages of conversations a check reads. */
export const CONVERSATION_PAGES = 10
// The conversations a page holds, as Slack advises for its lists.
const PAGE_LIMIT = 200
/** A workspace's own address at Slack, an Enterprise organization's included: every message's link is built on it. */
export const WORKSPACE_URL = /^https:\/\/[a-z0-9][a-z0-9-]*(\.enterprise)?\.slack\.com\/$/

/**
 * Asks Slack who the token acts as, which of the scopes the account needs it lacks, and which conversations the account may
 * choose: a direct message only where it reads them.
 */
export async function checkCredential(
  client: SlackClient,
  { directMessages }: { directMessages: boolean },
  signal: AbortSignal
): Promise<CheckResult> {
  const nothing = { identity: null, missing: [], containers: [], expiresAt: null }
  let identity: CheckResult["identity"] = null
  try {
    const { reply, body } = await client.authTest(signal)
    if (!WORKSPACE_URL.test(body.url)) throw new SchemaDriftError("url")
    identity = { ref: personRef(SOURCE, body.user_id), name: body.user }
    const granted = scopesOf(reply)
    const missing = [...CHANNEL_SCOPES, ...(directMessages ? DIRECT_MESSAGE_SCOPES : [])].filter((scope) => !granted.has(scope))
    if (missing.length > 0) return { problem: "forbidden", identity, missing, containers: [], expiresAt: null }
    // With rotation off, as the manifest makes the app, a user token does not expire.
    return { problem: null, identity, missing: [], containers: await conversationsOf(client, directMessages, signal), expiresAt: null }
  } catch (err) {
    // Of a token Slack refuses at any request, or that is no user token, nothing learnt before is passed on.
    if (err instanceof AuthFailedError) return { problem: "auth_failed", ...nothing }
    // A refused request names no scope that is read here: who the token acts as stands where Slack said it, and nothing is offered.
    if (err instanceof ForbiddenError) return { problem: "forbidden", ...nothing, identity }
    throw err
  }
}

/** The scopes Slack's header says the token holds, as it sends with every reply; none where the header is not there. */
function scopesOf(reply: Reply): ReadonlySet<string> {
  return new Set((reply.headers.get("x-oauth-scopes") ?? "").split(",").map((scope) => scope.trim()))
}

/** The conversations the account may choose, in Slack's order, from ten pages of `users.conversations` at most. */
async function conversationsOf(client: SlackClient, directMessages: boolean, signal: AbortSignal): Promise<Container[]> {
  const types = directMessages ? "public_channel,private_channel,mpim,im" : "public_channel,private_channel"
  const containers: Container[] = []
  let cursor: string | undefined
  for (let pages = 0; pages < CONVERSATION_PAGES; pages++) {
    const query = { types, exclude_archived: true, limit: PAGE_LIMIT, cursor }
    const { reply, body } = await client.get("users.conversations", query, {}, signal)
    // A conversation that does not fit can be neither named nor read: it is not offered, and the rest are.
    const { items } = readItems(readBody(reply, conversationsPageSchema).channels, conversationSchema)
    for (const conversation of items.filter((item) => offered(item, directMessages))) {
      containers.push({ id: conversation.id, name: await nameOf(client, conversation, signal), visibility: visibilityOf(conversation) })
    }
    const next = body.response_metadata?.next_cursor
    // Slack ends a list with a cursor that is empty, null or left out, and may end a page short while more follow.
    if (next === undefined || next === null || next === "") break
    cursor = next
  }
  return containers
}

/** Whether the account may choose a conversation: one it may read, and nothing archived. */
function offered(conversation: SlackConversation, directMessages: boolean): boolean {
  return !conversation.is_archived && mayRead(conversation, directMessages)
}

/**
 * Whether the account may read a conversation: nothing shared with another company or waiting to be, as Slack says to treat
 * it, and no direct message unless it reads them.
 */
export function mayRead({ is_ext_shared, is_pending_ext_shared, is_im, is_mpim }: SlackConversation, directMessages: boolean): boolean {
  return !is_ext_shared && !is_pending_ext_shared && (directMessages || (!is_im && !is_mpim))
}

/** Who may read what is said in a conversation: Slack calls a direct message private too, so that is told first. */
export function visibilityOf({ is_im, is_mpim, is_private }: SlackConversation): Visibility {
  if (is_im || is_mpim) return "dm"
  return is_private ? "private" : "public"
}

/** A channel's name or a group direct message's as Slack gives it, and a direct message's other person's; else its id. */
async function nameOf(client: SlackClient, { id, name, is_im, user }: SlackConversation, signal: AbortSignal): Promise<string> {
  if (!is_im) return name ?? id
  return (user === undefined ? null : await askName(client, user, signal)) ?? id
}
