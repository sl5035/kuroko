import { z } from "zod"
import type { RecordedResponse } from "./recordedHttp"
import type { SlackWorkspace, SlackWorkspaceConversation, SlackWorkspaceMessage, SlackWorkspaceUser } from "./slackWorkspace"

// Slack's Web API as the connector asks it, with no server behind it: written from Slack's reference as it stood on 2026-12-06
// (the pages of the seven methods and the guide to paging), not recorded. It refuses every request the connector does not make.

/** The workspace, and the moment it is answered as of, in epoch milliseconds. */
interface Standing {
  workspace: SlackWorkspace
  now: number
}

/** A method the connector asks: the verb it asks it with, and the reply to a request's arguments as the workspace stands. */
interface Method {
  verb: "GET" | "POST"
  answer(args: unknown, standing: Standing): object
}

/** A message as Slack writes it, with the ts that orders and bounds it. */
interface ShownMessage {
  ts: string
  [member: string]: unknown
}

/** A page of a list: the items it holds, whether more follow, and the cursor of the next page, empty at the end. */
interface Page<Item> {
  held: Item[]
  hasMore: boolean
  next: string
}

/** Thrown for a request that is not the connector's: a method or a verb it does not ask, or arguments of another form. */
class RefusedRequestError extends Error {}

const CONTENT_TYPE = "application/json; charset=utf-8"
// What Slack shows in place of a first message deleted while a reply of its thread lives on.
const PLACEHOLDER = { type: "message", subtype: "tombstone", user: "USLACKBOT", text: "This message was deleted." }
const TYPES = ["public_channel", "private_channel", "mpim", "im"] as const

// Each argument in the form the connector writes it: Slack's ts of ten digits and six, a page of 1 to 999, a flag, kinds.
const tsSchema = z.string().regex(/^\d{10}\.\d{6}$/)
const limitSchema = z
  .string()
  .regex(/^[1-9]\d{0,2}$/)
  .transform(Number)
const flagSchema = z.enum(["true", "false"]).transform((flag) => flag === "true")
const typesSchema = z
  .string()
  .transform((types) => types.split(","))
  .pipe(z.array(z.enum(TYPES)))
// Every argument the connector sends is needed but a later page's cursor, and one it never sends is refused.
const authTestQuerySchema = z.strictObject({})
const userConversationsQuerySchema = z.strictObject({
  types: typesSchema,
  exclude_archived: flagSchema,
  limit: limitSchema,
  cursor: z.string().optional()
})
const conversationInfoQuerySchema = z.strictObject({ channel: z.string() })
const historyQuerySchema = z.strictObject({
  channel: z.string(),
  limit: limitSchema,
  oldest: tsSchema,
  latest: tsSchema,
  inclusive: flagSchema,
  cursor: z.string().optional()
})
const repliesQuerySchema = z.strictObject({
  channel: z.string(),
  ts: tsSchema,
  limit: limitSchema,
  latest: tsSchema,
  inclusive: flagSchema,
  cursor: z.string().optional()
})
const userInfoQuerySchema = z.strictObject({ user: z.string() })
const usersListQuerySchema = z.strictObject({ limit: limitSchema, cursor: z.string().optional() })

const METHODS: ReadonlyMap<string, Method> = new Map<string, Method>([
  ["auth.test", { verb: "POST", answer: authTest }],
  ["users.conversations", { verb: "GET", answer: userConversations }],
  ["conversations.info", { verb: "GET", answer: conversationInfo }],
  ["conversations.history", { verb: "GET", answer: history }],
  ["conversations.replies", { verb: "GET", answer: replies }],
  ["users.info", { verb: "GET", answer: userInfo }],
  ["users.list", { verb: "GET", answer: usersList }]
])

/**
 * Answers one request to Slack's Web API from a made-up workspace as it stands at `now`, in epoch milliseconds; undefined for
 * a request of any other form, which the HTTP double then refuses as unrecorded.
 */
export function answerSlack(
  request: { method: string; url: string },
  workspace: SlackWorkspace,
  now: number
): RecordedResponse | undefined {
  try {
    const { name, method, args } = asked(request)
    const body = method.answer(args, { workspace, now })
    // Slack tells the token's scopes in a header, which the check reads of auth.test alone.
    const scopes: Record<string, string> = name === "auth.test" ? { "x-oauth-scopes": workspace.scopes.join(",") } : {}
    const headers = { "content-type": CONTENT_TYPE, date: new Date(now).toUTCString(), ...scopes }
    return { status: 200, headers, body: JSON.stringify(body) }
  } catch (err) {
    if (!(err instanceof RefusedRequestError)) throw err
    return undefined
  }
}

/** The method a request asks and the arguments its address carries; RefusedRequestError for a request of another form. */
function asked({ method: verb, url }: { method: string; url: string }): { name: string; method: Method; args: Record<string, string> } {
  if (!URL.canParse(url)) throw new RefusedRequestError()
  const { pathname, searchParams } = new URL(url)
  const [api, name = ""] = pathname.split("/").slice(-2)
  const method = METHODS.get(name)
  const names = [...searchParams.keys()]
  if (api !== "api" || method === undefined || method.verb !== verb || new Set(names).size !== names.length) {
    throw new RefusedRequestError()
  }
  return { name, method, args: Object.fromEntries(searchParams) }
}

/** What a schema reads of a request's arguments; RefusedRequestError for arguments that do not fit. */
function read<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args)
  if (!result.success) throw new RefusedRequestError()
  return result.data
}

/** Answers `auth.test`: who the token acts as, and in which workspace. */
function authTest(args: unknown, { workspace: { url, teamId, self, users } }: Standing): object {
  read(authTestQuerySchema, args)
  return { ok: true, url, user: users.find(({ id }) => id === self)?.name, team_id: teamId, user_id: self }
}

/** Answers `users.conversations`: a page of the conversations of the kinds asked for, the archived ones left out if asked. */
function userConversations(args: unknown, { workspace, now }: Standing): object {
  const { types, exclude_archived: excludeArchived, limit, cursor } = read(userConversationsQuerySchema, args)
  const listed = workspace.conversations.filter((conversation) => {
    return types.includes(typeOf(conversation, now)) && !(excludeArchived && conversation.archived)
  })
  const { held, next } = paged(listed, cursor, limit, ({ id }) => slackCursor(`team:${id}`))
  return { ok: true, channels: held.map((conversation) => conversationOf(conversation, now)), response_metadata: { next_cursor: next } }
}

/** Answers `conversations.info`: one conversation as it stands. */
function conversationInfo(args: unknown, { workspace, now }: Standing): object {
  const { channel } = read(conversationInfoQuerySchema, args)
  const conversation = workspace.conversations.find(({ id }) => id === channel)
  return conversation === undefined ? failure("channel_not_found") : { ok: true, channel: conversationOf(conversation, now) }
}

/** Answers `conversations.history`: a page of what the channel shows between the two bounds, newest first. */
function history(args: unknown, standing: Standing): object {
  const { channel, limit, oldest, latest, inclusive, cursor } = read(historyQuerySchema, args)
  const { workspace } = standing
  if (!workspace.conversations.some(({ id }) => id === channel)) return failure("channel_not_found")
  const shown = workspace.messages
    .filter((message) => message.conversation === channel)
    .flatMap((message) => historyShows(message, standing) ?? [])
    .filter(({ ts }) => within(ts, oldest, latest, inclusive))
    .toSorted((one, other) => byTs(other, one))
  const { held, hasMore, next } = paged(shown, cursor, limit, messageCursor)
  return { ok: true, messages: held, has_more: hasMore, response_metadata: { next_cursor: next } }
}

/** Answers `conversations.replies`: a page of the thread a ts names, up to `latest`, its first message first. */
function replies(args: unknown, standing: Standing): object {
  const { channel, ts, limit, latest, inclusive, cursor } = read(repliesQuerySchema, args)
  if (!standing.workspace.conversations.some(({ id }) => id === channel)) return failure("channel_not_found")
  const thread = threadOf(channel, ts, standing)
  if (thread === undefined) return failure("thread_not_found")
  const shown = thread.filter((message) => within(message.ts, null, latest, inclusive))
  const { held, hasMore, next } = paged(shown, cursor, limit, messageCursor)
  return { ok: true, messages: held, has_more: hasMore, response_metadata: { next_cursor: next } }
}

/** Answers `users.info`: one person as they stand. */
function userInfo(args: unknown, { workspace }: Standing): object {
  const { user } = read(userInfoQuerySchema, args)
  const person = workspace.users.find(({ id }) => id === user)
  return person === undefined ? failure("user_not_found") : { ok: true, user: userOf(person, workspace) }
}

/** Answers `users.list`: a page of the workspace's people, as they stand whatever the moment. */
function usersList(args: unknown, { workspace }: Standing): object {
  const { limit, cursor } = read(usersListQuerySchema, args)
  const { held, next } = paged(workspace.users, cursor, limit, ({ id }) => slackCursor(`user:${id}`))
  return { ok: true, members: held.map((person) => userOf(person, workspace)), response_metadata: { next_cursor: next } }
}

/** Slack's answer that it did not do what it was asked, with the code of why. */
function failure(error: string): object {
  return { ok: false, error }
}

/** The type Slack lists a conversation under at `now`: a public channel is private from the moment it was made so. */
function typeOf({ kind, madePrivateAt }: SlackWorkspaceConversation, now: number): (typeof TYPES)[number] {
  if (kind === "im" || kind === "mpim") return kind
  return kind === "private" || happened(madePrivateAt, now) ? "private_channel" : "public_channel"
}

/** A conversation as Slack describes one: a direct message by its other person, with none of the flags Slack does not set on it. */
function conversationOf(conversation: SlackWorkspaceConversation, now: number): object {
  const { id, name, kind, otherUser, archived, extShared = false } = conversation
  if (kind === "im") return { id, is_im: true, user: otherUser, ...(extShared ? { is_ext_shared: true } : {}) }
  const group = kind === "mpim"
  return {
    id,
    name,
    is_channel: !group,
    is_group: group,
    is_im: false,
    is_mpim: group,
    is_private: typeOf(conversation, now) !== "public_channel",
    is_archived: archived,
    is_ext_shared: extShared
  }
}

/** A person as Slack's lists of people write one: a name the person did not give is empty, which Slack's pages allow. */
function userOf({ id, name, realName, displayName, bot, deleted, updated }: SlackWorkspaceUser, { teamId }: SlackWorkspace): object {
  const profile = { real_name: realName, display_name: displayName ?? "" }
  return { id, team_id: teamId, name, deleted, real_name: realName, profile, is_bot: bot, updated }
}

/** A message as history shows it at `now`: a first message, or a reply also sent to the channel; undefined for any other. */
function historyShows(message: SlackWorkspaceMessage, standing: Standing): ShownMessage | undefined {
  if (message.threadTs === undefined) return firstShown(message, standing)
  return message.broadcast === true ? replyShown(message, standing.now) : undefined
}

/** The thread a ts names at `now`, a first message's or that of a reply in it, first message first; undefined where none shows. */
function threadOf(channel: string, ts: string, standing: Standing): ShownMessage[] | undefined {
  const { workspace, now } = standing
  const posted = (at: string): SlackWorkspaceMessage | undefined => {
    return workspace.messages.find((message) => message.conversation === channel && message.ts === at)
  }
  const named = posted(ts)
  // A reply names the thread it is in for as long as it shows in it.
  if (named === undefined || (named.threadTs !== undefined && replyShown(named, now) === undefined)) return undefined
  const first = named.threadTs === undefined ? named : posted(named.threadTs)
  const head = first === undefined ? undefined : firstShown(first, standing)
  if (first === undefined || head === undefined) return undefined
  return [head, ...repliesOf(first, workspace).flatMap((reply) => replyShown(reply, now) ?? [])]
}

/**
 * A first message as Slack shows it at `now`: with its thread's ts from its first reply on, and the counts of the replies that
 * live on; Slack's placeholder once it is deleted while one does, and undefined before it is posted or once nothing of it shows.
 */
function firstShown(first: SlackWorkspaceMessage, { workspace, now }: Standing): ShownMessage | undefined {
  if (momentOf(first.ts) > now) return undefined
  const posted = repliesOf(first, workspace).filter(({ ts }) => momentOf(ts) <= now)
  const live = posted.filter(({ deletedAt }) => !happened(deletedAt, now))
  const last = live.at(-1)
  // A first message keeps its thread's ts once every reply is deleted, and then shows no count.
  const thread = {
    ...(posted.length === 0 ? {} : { thread_ts: first.ts }),
    ...(last === undefined ? {} : { reply_count: live.length, latest_reply: last.ts })
  }
  if (!happened(first.deletedAt, now)) return { ...postOf(first, now), ...thread, ts: first.ts }
  return last === undefined ? undefined : { ...PLACEHOLDER, ...thread, ts: first.ts }
}

/** A reply as its thread shows it at `now`, and as history does one also sent to the channel; undefined before it or once deleted. */
function replyShown(reply: SlackWorkspaceMessage, now: number): ShownMessage | undefined {
  if (momentOf(reply.ts) > now || happened(reply.deletedAt, now)) return undefined
  return { ...postOf(reply, now), thread_ts: reply.threadTs, ts: reply.ts }
}

/** What Slack shows of a message someone posted, at `now`: its author, the text of its last edit made by then, its files. */
function postOf(message: SlackWorkspaceMessage, now: number): Record<string, unknown> {
  const { user, subtype, broadcast = false, bot = false, files, edits = [] } = message
  const edit = edits.filter(({ at }) => Date.parse(at) <= now).at(-1)
  const shownSubtype = broadcast ? "thread_broadcast" : subtype
  return {
    type: "message",
    ...(shownSubtype === undefined ? {} : { subtype: shownSubtype }),
    user,
    // A bot posts under an id of its own beside its user's, which the workspace does not hold: made up from the user's.
    ...(bot ? { bot_id: `B${user.slice(1)}` } : {}),
    text: edit?.text ?? message.text,
    // Slack leaves out what a file was not given, a title among it.
    ...(files === undefined ? {} : { files: files.map(({ id, name, title }) => (title === null ? { id, name } : { id, name, title })) }),
    // Slack times an edit by its whole second.
    ...(edit === undefined ? {} : { edited: { user, ts: `${Math.floor(Date.parse(edit.at) / 1_000)}.000000` } })
  }
}

/** The replies ever posted in the thread of a first message, oldest first, whatever became of them since. */
function repliesOf(first: SlackWorkspaceMessage, workspace: SlackWorkspace): SlackWorkspaceMessage[] {
  return workspace.messages
    .filter(({ conversation, threadTs }) => conversation === first.conversation && threadTs === first.ts)
    .toSorted(byTs)
}

/** Whether a ts lies after `oldest` and before `latest`, a ts at either taken in only where `inclusive`; a null `oldest` bounds nothing. */
function within(ts: string, oldest: string | null, latest: string, inclusive: boolean): boolean {
  const afterOldest = oldest === null || ts > oldest || (inclusive && ts === oldest)
  return afterOldest && (ts < latest || (inclusive && ts === latest))
}

/** A page of a list from the item a cursor names, or from its start: `limit` items at most, and the cursor of the next page. */
function paged<Item>(items: readonly Item[], cursor: string | undefined, limit: number, cursorOf: (item: Item) => string): Page<Item> {
  const start = cursor === undefined ? 0 : items.findIndex((item) => cursorOf(item) === cursor)
  // Nobody has seen what Slack makes of a cursor that its list did not give, so none is followed here.
  if (start === -1) throw new RefusedRequestError()
  const following = items[start + limit]
  return {
    held: items.slice(start, start + limit),
    hasMore: following !== undefined,
    next: following === undefined ? "" : cursorOf(following)
  }
}

/** The cursor of a page of messages that begins at a message: Slack's own read as `next_ts:` and the ts without its dot. */
function messageCursor({ ts }: ShownMessage): string {
  return slackCursor(`next_ts:${ts.replace(".", "")}`)
}

/** A cursor as Slack writes one: base64 of a word and where the next page begins. */
function slackCursor(text: string): string {
  return Buffer.from(text).toString("base64")
}

/** Orders two messages by their ts, compared as text: ten digits and six sort as the times they name. */
function byTs(one: { ts: string }, other: { ts: string }): number {
  if (one.ts === other.ts) return 0
  return one.ts < other.ts ? -1 : 1
}

/** The moment a ts names, cut to the millisecond: split on its dot, since its six digits do not survive a float. */
function momentOf(ts: string): number {
  const [seconds = "", digits = ""] = ts.split(".")
  return Number(seconds) * 1_000 + Number(digits.slice(0, 3))
}

/** Whether something the workspace says happened at a time, a deletion or a channel made private, has happened by `now`. */
function happened(time: string | undefined, now: number): boolean {
  return time !== undefined && Date.parse(time) <= now
}
