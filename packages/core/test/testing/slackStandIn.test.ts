import { describe, expect, test } from "vitest"
import { z } from "zod"
import { createSlackClient } from "../../src/connectors/slack/client"
import {
  authTestSchema,
  conversationInfoSchema,
  conversationSchema,
  conversationsPageSchema,
  envelopeSchema,
  historyPageSchema,
  messageSchema,
  repliesPageSchema,
  userInfoSchema,
  userSchema,
  usersPageSchema
} from "../../src/connectors/slack/schemas"
import { createAllowList } from "../../src/platform/http"
import { FakeClock } from "../../src/testing/fakeClock"
import { MemoryLogger } from "../../src/testing/memoryLogger"
import { RecordedHttp, UnrecordedRequestError, type RecordedResponse } from "../../src/testing/recordedHttp"
import { answerSlack } from "../../src/testing/slackStandIn"
import { SLACK_WORKSPACE, type SlackWorkspace, type SlackWorkspaceMessage } from "../../src/testing/slackWorkspace"
import { NEVER, TOKEN } from "../connectors/slack/scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the pages of the seven methods
// the connector asks (their arguments, replies and errors), the page on retrieving messages and threads, and the guide to paging.

/** A request's arguments, in the order they are written. */
type Args = Record<string, string | number | boolean>

/** Slack's own address for its Web API. */
const API = "https://slack.com/api"
// The two moments a recorded file reads the workspace at: the later one, and a day and an hour before it.
const AT = Date.parse("2026-10-10T10:00:00.000Z")
const DURING = Date.parse("2026-10-09T09:00:00.000Z")
/** The private channel a recorded file reads, and the public one. */
const READ = "C0123ABCD"
const GENERAL = "C0456EFGH"
/** Bounds that hold everything the workspace ever held. */
const EVER = { oldest: "0000000000.000000", latest: "9999999999.999999" }
// What every reply is sent with, at the later moment.
const HEADERS = { "content-type": "application/json; charset=utf-8", date: "Sat, 10 Oct 2026 10:00:00 GMT" }
const SCOPES = "channels:history,groups:history,channels:read,groups:read,users:read,im:history,mpim:history,im:read,mpim:read"
// The kinds of conversation the connector asks for when it reads direct messages too: all four.
const EVERY_KIND = { types: "public_channel,private_channel,mpim,im", exclude_archived: true, limit: 200 }

// The read channel's first messages, newest first, and the replies these tests look at.
const HERE = "1791622053.091552"
const REVIEW_TIME = "1791479144.310000"
const BUILD = "1791477000.120000"
const REVIEW_MOVED = "1791373202.008411"
const FILE_SHARED = "1791295431.672310"
const FLOOR_PLAN = "1791191550.481207"
const PLAN_DRAFT = "1791192011.104882"
const WRONG_THREAD = "1791192300.000300"
const SIGNED_OFF = "1791536398.000000"
const THURSDAY = "1791373339.551000"
const RENDERS = "1791477667.903114"
const PRINTED = "1791559330.703114"

/** A message as Slack writes one, read for what a test looks at. */
interface Written {
  [member: string]: unknown
}

/** A conversation as Slack describes one. */
interface Described extends Written {
  id: string
}

// The read channel's first messages at the later moment, newest first, as Slack writes each.
const HERE_POST: Written = { type: "message", user: "U0789IJKL", text: "<!here> the call with the client moved to 15:00.", ts: HERE }
const REVIEW_TIME_POST: Written = {
  type: "message",
  user: "U0123ABCD",
  text: "The review is on Thursday at 11, in <#C0456EFGH|general>.",
  edited: { user: "U0123ABCD", ts: "1791479702.000000" },
  thread_ts: REVIEW_TIME,
  reply_count: 1,
  latest_reply: PRINTED,
  ts: REVIEW_TIME
}
/** The bot's post before its first reply, and after it. */
const BOT_ALONE: Written = { type: "message", user: "U0246MNOP", bot_id: "B0246MNOP", text: "Build 4410 deployed to staging.", ts: BUILD }
const BOT_POST: Written = { ...BOT_ALONE, thread_ts: BUILD, reply_count: 1, latest_reply: RENDERS }
const PLACEHOLDER: Written = {
  type: "message",
  subtype: "tombstone",
  user: "USLACKBOT",
  text: "This message was deleted.",
  thread_ts: REVIEW_MOVED,
  reply_count: 1,
  latest_reply: THURSDAY,
  ts: REVIEW_MOVED
}
const FILE_POST: Written = {
  type: "message",
  subtype: "file_share",
  user: "U0789IJKL",
  text: "The second draft for cinder-wharf, with the stairs moved.",
  files: [{ id: "F0123ABCD", name: "floor-plan-2.pdf", title: "Floor plan for cinder-wharf, second draft" }],
  ts: FILE_SHARED
}
const FLOOR_PLAN_POST: Written = {
  type: "message",
  user: "U0123ABCD",
  text: "cinder-wharf wants the floor plan by Friday. <@W0456EFGH>, can you take it?",
  thread_ts: FLOOR_PLAN,
  reply_count: 2,
  latest_reply: SIGNED_OFF,
  ts: FLOOR_PLAN
}
const READ_HISTORY = [HERE_POST, REVIEW_TIME_POST, BOT_POST, PLACEHOLDER, FILE_POST, FLOOR_PLAN_POST]
const READ_TS = [HERE, REVIEW_TIME, BUILD, REVIEW_MOVED, FILE_SHARED, FLOOR_PLAN]
/** Theo's reply to the floor plan, as edited inside the second it was posted in. */
const DRAFT_REPLY: Written = {
  type: "message",
  user: "W0456EFGH",
  text: "On it, the draft is <https://drive.tallybrook.test/plan-7|plan 7>.",
  edited: { user: "W0456EFGH", ts: "1791192011.000000" },
  thread_ts: FLOOR_PLAN,
  ts: PLAN_DRAFT
}

/** The people at either moment, as Slack's lists write each: a name that was not given is empty. */
const PEOPLE = [
  {
    id: "U0123ABCD",
    team_id: "T0123ABCD",
    name: "mokafor",
    deleted: false,
    real_name: "Maya Okafor",
    profile: { real_name: "Maya Okafor", display_name: "Maya" },
    is_bot: false,
    updated: 1_789_459_200
  },
  {
    id: "U0789IJKL",
    team_id: "T0123ABCD",
    name: "jlinde",
    deleted: false,
    real_name: "Jonas Linde",
    profile: { real_name: "Jonas Linde", display_name: "Jonas at cinder-wharf" },
    is_bot: false,
    updated: 1_791_568_800
  },
  {
    id: "W0456EFGH",
    team_id: "T0123ABCD",
    name: "tbrandt",
    deleted: false,
    real_name: "Theo Brandt",
    profile: { real_name: "Theo Brandt", display_name: "" },
    is_bot: false,
    updated: 1_789_459_500
  },
  {
    id: "U0246MNOP",
    team_id: "T0123ABCD",
    name: "tallybot",
    deleted: false,
    real_name: "Tallybot",
    profile: { real_name: "Tallybot", display_name: "" },
    is_bot: true,
    updated: 1_789_459_800
  }
]

/** A channel as Slack describes one: public, unless its flags say otherwise. */
function channel(id: string, name: string, flags: { is_private?: boolean; is_ext_shared?: boolean } = {}): Described {
  return {
    id,
    name,
    is_channel: true,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: false,
    is_archived: false,
    is_ext_shared: false,
    ...flags
  }
}

/** The workspace's conversations, as Slack describes each: a direct message by its other person, and no flag it does not set. */
const CONVERSATIONS: Described[] = [
  channel(GENERAL, "general"),
  channel(READ, "cinder-wharf", { is_private: true }),
  { id: "D0123ABCD", is_im: true, user: "U0789IJKL" },
  channel("C0789IJKL", "quayside-shared", { is_ext_shared: true })
]

// A page of messages, and one of a list of people or conversations, read for what a test looks at.
const MESSAGES_PAGE = z.object({
  messages: z.array(z.looseObject({ ts: z.string() })),
  has_more: z.boolean(),
  response_metadata: z.strictObject({ next_cursor: z.string() })
})
const LIST_PAGE = z.object({
  channels: z.array(z.looseObject({ id: z.string() })).optional(),
  members: z.array(z.looseObject({ id: z.string() })).optional(),
  response_metadata: z.strictObject({ next_cursor: z.string() })
})

/** What the stand-in answers a request of the connector's at `now`: a method, and its arguments in the order they are written. */
function answer(method: string, args: Args = {}, now = AT, workspace: SlackWorkspace = SLACK_WORKSPACE): RecordedResponse | undefined {
  const query = new URLSearchParams(Object.entries(args).map(([name, value]): [string, string] => [name, String(value)])).toString()
  const url = `${API}/${method}${query === "" ? "" : `?${query}`}`
  return answerSlack({ method: method === "auth.test" ? "POST" : "GET", url }, workspace, now)
}

/** The arguments of a page of history as the connector writes them: of the read channel, everything it ever held, 200 at most. */
function historyArgs(rest: Args = {}): Args {
  return { channel: READ, limit: 200, ...EVER, inclusive: false, ...rest }
}

/** The same of a page of a thread: the floor plan's, up to everything it ever held. */
function repliesArgs(rest: Args = {}): Args {
  return { channel: READ, ts: FLOOR_PLAN, limit: 200, latest: EVER.latest, inclusive: true, ...rest }
}

/** The JSON of a reply's body: a reply of the stand-in's always holds one. */
function bodyOf(reply: RecordedResponse | undefined): unknown {
  if (reply?.body === undefined) throw new Error("the stand-in answered nothing")
  return JSON.parse(reply.body)
}

/** The messages of a page of history or of a thread, each as Slack writes it. */
function messagesOf(reply: RecordedResponse | undefined): z.output<typeof MESSAGES_PAGE>["messages"] {
  return MESSAGES_PAGE.parse(bodyOf(reply)).messages
}

/** The ts of each message of a page, in the order the page holds them. */
function tsOf(reply: RecordedResponse | undefined): string[] {
  return messagesOf(reply).map(({ ts }) => ts)
}

/** The one message of a page with that ts. */
function messageIn(reply: RecordedResponse | undefined, ts: string): unknown {
  return messagesOf(reply).find((message) => message.ts === ts)
}

/** A page of messages in brief: the ts of each, whether it says more follow, and its next page's cursor. */
function messagePage(reply: RecordedResponse | undefined): { held: string[]; hasMore: boolean; next: string } {
  const { messages, has_more: hasMore, response_metadata: metadata } = MESSAGES_PAGE.parse(bodyOf(reply))
  return { held: messages.map(({ ts }) => ts), hasMore, next: metadata.next_cursor }
}

/** A page of people or of conversations in brief: the id of each, and its next page's cursor. */
function listPage(reply: RecordedResponse | undefined): { held: string[]; next: string } {
  const { channels, members, response_metadata: metadata } = LIST_PAGE.parse(bodyOf(reply))
  return { held: (channels ?? members ?? []).map(({ id }) => id), next: metadata.next_cursor }
}

/** The workspace with the one message of that ts changed as `change` says. */
function withMessage(ts: string, change: Partial<SlackWorkspaceMessage>): SlackWorkspace {
  const messages = SLACK_WORKSPACE.messages.map((message) => (message.ts === ts ? { ...message, ...change } : message))
  return { ...SLACK_WORKSPACE, messages }
}

// A request of each method as the connector writes it, the schema it reads the reply by, and the list of items it holds, read
// one by one by their own schema, with how many there are.
const ASKED: [method: string, args: Args, schema: z.ZodType, items: [list: string, schema: z.ZodType, count: number] | null][] = [
  ["auth.test", {}, authTestSchema, null],
  ["users.conversations", EVERY_KIND, conversationsPageSchema, ["channels", conversationSchema, 4]],
  ["conversations.info", { channel: READ }, conversationInfoSchema, null],
  ["conversations.history", historyArgs(), historyPageSchema, ["messages", messageSchema, 6]],
  ["conversations.replies", repliesArgs(), repliesPageSchema, ["messages", messageSchema, 3]],
  ["users.info", { user: "U0789IJKL" }, userInfoSchema, null],
  ["users.list", { limit: 200 }, usersPageSchema, ["members", userSchema, 4]]
]

describe("the stand-in for Slack", () => {
  test.each(ASKED)(
    "answers %s with a reply that the connector reads, holding what the workspace has to show",
    (method, args, schema, items) => {
      const reply = answer(method, args)
      const body = bodyOf(reply)

      expect(reply?.status).toBe(200)
      expect(envelopeSchema.parse(body)).toMatchObject({ ok: true })
      expect(schema.safeParse(body).success).toBe(true)
      if (items === null) return
      const [list, itemSchema, count] = items
      const held = z.array(z.unknown()).parse(z.record(z.string(), z.unknown()).parse(body)[list])
      expect(held.filter((item) => !itemSchema.safeParse(item).success)).toEqual([])
      expect(held).toHaveLength(count)
    }
  )

  test("tells who the token acts as, in which workspace and with which scopes, and when each reply was sent", () => {
    const fewer: SlackWorkspace = { ...SLACK_WORKSPACE, scopes: ["channels:history", "users:read"] }

    expect(bodyOf(answer("auth.test"))).toEqual({
      ok: true,
      url: "https://tallybrook.slack.com/",
      user: "mokafor",
      team_id: "T0123ABCD",
      user_id: "U0123ABCD"
    })
    expect(answer("auth.test")?.headers).toEqual({ ...HEADERS, "x-oauth-scopes": SCOPES })
    expect(answer("auth.test", {}, AT, fewer)?.headers).toEqual({ ...HEADERS, "x-oauth-scopes": "channels:history,users:read" })
    // The scopes are told where the check reads them; every reply tells how it is read and when it was sent, to the second.
    expect(answer("users.list", { limit: 200 })?.headers).toEqual(HEADERS)
    expect(answer("conversations.history", historyArgs(), AT + 999)?.headers).toEqual(HEADERS)
    expect(answer("conversations.history", historyArgs(), AT + 1_000)?.headers).toEqual({
      ...HEADERS,
      date: "Sat, 10 Oct 2026 10:00:01 GMT"
    })
  })

  test("lists the conversations of the kinds asked for as Slack describes each, a direct message by its other person alone", () => {
    const more: SlackWorkspace = {
      ...SLACK_WORKSPACE,
      conversations: [
        ...SLACK_WORKSPACE.conversations,
        { id: "C0246MNOP", name: "old-site", kind: "public", archived: true },
        { id: "G0123ABCD", name: "mpdm-mokafor--jlinde--tbrandt-1", kind: "mpim", archived: false }
      ]
    }
    const group = {
      id: "G0123ABCD",
      name: "mpdm-mokafor--jlinde--tbrandt-1",
      is_channel: false,
      is_group: true,
      is_im: false,
      is_mpim: true,
      is_private: true,
      is_archived: false,
      is_ext_shared: false
    }

    expect(bodyOf(answer("users.conversations", EVERY_KIND))).toEqual({
      ok: true,
      channels: CONVERSATIONS,
      response_metadata: { next_cursor: "" }
    })
    // Channels alone, as an account that reads no direct message asks for them, and the private ones alone.
    expect(listPage(answer("users.conversations", { ...EVERY_KIND, types: "public_channel,private_channel" })).held).toEqual([
      GENERAL,
      READ,
      "C0789IJKL"
    ])
    expect(listPage(answer("users.conversations", { ...EVERY_KIND, types: "private_channel" })).held).toEqual([READ])
    // An archived channel is listed only where the request does not leave it out; a direct message among several is a group.
    expect(listPage(answer("users.conversations", EVERY_KIND, AT, more)).held).toEqual([
      GENERAL,
      READ,
      "D0123ABCD",
      "C0789IJKL",
      "G0123ABCD"
    ])
    expect(listPage(answer("users.conversations", { ...EVERY_KIND, exclude_archived: false }, AT, more)).held).toEqual([
      GENERAL,
      READ,
      "D0123ABCD",
      "C0789IJKL",
      "C0246MNOP",
      "G0123ABCD"
    ])
    expect(bodyOf(answer("users.conversations", { ...EVERY_KIND, types: "mpim" }, AT, more))).toMatchObject({ channels: [group] })
    // conversations.info describes each conversation as the list does.
    expect(CONVERSATIONS.map(({ id }) => bodyOf(answer("conversations.info", { channel: id })))).toEqual(
      CONVERSATIONS.map((conversation) => ({ ok: true, channel: conversation }))
    )
    expect(bodyOf(answer("conversations.info", { channel: "G0123ABCD" }, AT, more))).toEqual({ ok: true, channel: group })
    expect(bodyOf(answer("conversations.info", { channel: "C0246MNOP" }, AT, more))).toEqual({
      ok: true,
      channel: { ...channel("C0246MNOP", "old-site"), is_archived: true }
    })
    // A direct message shared with another company says so, the one flag it then carries.
    const shared: SlackWorkspace = {
      ...SLACK_WORKSPACE,
      conversations: SLACK_WORKSPACE.conversations.map((conversation) =>
        conversation.kind === "im" ? { ...conversation, extShared: true } : conversation
      )
    }
    expect(bodyOf(answer("conversations.info", { channel: "D0123ABCD" }, AT, shared))).toEqual({
      ok: true,
      channel: { id: "D0123ABCD", is_im: true, user: "U0789IJKL", is_ext_shared: true }
    })
  })

  test("writes each first message as Slack does: its author, its text as last edited, its files, a bot's id, its thread's counts", () => {
    const untitled = withMessage(FILE_SHARED, { files: [{ id: "F0123ABCD", name: "floor-plan-2.pdf", title: null }] })

    expect(bodyOf(answer("conversations.history", historyArgs()))).toEqual({
      ok: true,
      messages: READ_HISTORY,
      has_more: false,
      response_metadata: { next_cursor: "" }
    })
    // Slack leaves out what a file was not given, a title among it.
    expect(messageIn(answer("conversations.history", historyArgs(), AT, untitled), FILE_SHARED)).toMatchObject({
      files: [{ id: "F0123ABCD", name: "floor-plan-2.pdf" }]
    })
    expect(JSON.stringify(messageIn(answer("conversations.history", historyArgs(), AT, untitled), FILE_SHARED))).not.toContain("title")
    // The other conversations hold their own, and their replies stay in their threads.
    expect(tsOf(answer("conversations.history", historyArgs({ channel: GENERAL })))).toEqual(["1790586220.220000", "1790586012.000100"])
    expect(tsOf(answer("conversations.history", historyArgs({ channel: "D0123ABCD" })))).toEqual(["1791397325.400200"])
  })

  test("shows the first messages newest first between two bounds, taking a message at a bound in only when asked to", () => {
    const history = (args: Args): string[] => tsOf(answer("conversations.history", historyArgs(args)))

    expect(history({ oldest: FLOOR_PLAN, latest: HERE })).toEqual(READ_TS.slice(1, -1))
    expect(history({ oldest: FLOOR_PLAN, latest: HERE, inclusive: true })).toEqual(READ_TS)
    // A microsecond either side of each bound.
    expect(history({ oldest: "1791191550.481206", latest: "1791622053.091553" })).toEqual(READ_TS)
    expect(history({ oldest: "1791191550.481208", latest: "1791622053.091551", inclusive: true })).toEqual(READ_TS.slice(1, -1))
    expect(history({ oldest: HERE, latest: HERE })).toEqual([])
    expect(history({ oldest: HERE, latest: HERE, inclusive: true })).toEqual([HERE])
    // Messages are ordered by their ts, whatever order the workspace lists them in: newest first here, oldest first in a thread.
    const reversed: SlackWorkspace = { ...SLACK_WORKSPACE, messages: SLACK_WORKSPACE.messages.toReversed() }
    expect(answer("conversations.history", historyArgs(), AT, reversed)?.body).toBe(answer("conversations.history", historyArgs())?.body)
    expect(answer("conversations.replies", repliesArgs(), AT, reversed)?.body).toBe(answer("conversations.replies", repliesArgs())?.body)
  })

  test("shows a message from the millisecond its ts names, and an edit from the moment it was made, timed by its whole second", () => {
    const posted = Date.parse("2026-10-10T08:47:33.091Z")
    const edited = Date.parse("2026-10-08T17:15:02.500Z")
    const editedInItsSecond = Date.parse("2026-10-05T09:20:11.900Z")
    const history = (now: number): RecordedResponse | undefined => answer("conversations.history", historyArgs(), now)
    const thread = (now: number): RecordedResponse | undefined => answer("conversations.replies", repliesArgs(), now)

    expect(tsOf(history(posted - 1))).toEqual(READ_TS.slice(1))
    expect(tsOf(history(posted))).toEqual(READ_TS)
    expect(messageIn(history(edited - 1), REVIEW_TIME)).toEqual({
      type: "message",
      user: "U0123ABCD",
      text: "The review is on Thursday at 10.",
      ts: REVIEW_TIME
    })
    expect(messageIn(history(edited), REVIEW_TIME)).toEqual({
      type: "message",
      user: "U0123ABCD",
      text: "The review is on Thursday at 11, in <#C0456EFGH|general>.",
      edited: { user: "U0123ABCD", ts: "1791479702.000000" },
      ts: REVIEW_TIME
    })
    // An edit inside the second of its post: its whole second lies before the post's own ts.
    expect(messageIn(thread(editedInItsSecond - 1), PLAN_DRAFT)).toEqual({
      type: "message",
      user: "W0456EFGH",
      text: "On it, the draft is <https://drive.tallybrook.test/plan-6|plan 6>.",
      thread_ts: FLOOR_PLAN,
      ts: PLAN_DRAFT
    })
    expect(messageIn(thread(editedInItsSecond), PLAN_DRAFT)).toEqual(DRAFT_REPLY)
    // Two edits in one second: the text is the last made by the moment asked, the time the same whole second.
    const again = withMessage(REVIEW_TIME, {
      edits: [
        { at: "2026-10-08T17:15:02.500Z", text: "The review is on Thursday at 11." },
        { at: "2026-10-08T17:15:02.900Z", text: "The review is on Thursday at noon." }
      ]
    })
    const second = Date.parse("2026-10-08T17:15:02.900Z")
    expect(messageIn(answer("conversations.history", historyArgs(), second - 1, again), REVIEW_TIME)).toMatchObject({
      text: "The review is on Thursday at 11.",
      edited: { user: "U0123ABCD", ts: "1791479702.000000" }
    })
    expect(messageIn(answer("conversations.history", historyArgs(), second, again), REVIEW_TIME)).toMatchObject({
      text: "The review is on Thursday at noon.",
      edited: { user: "U0123ABCD", ts: "1791479702.000000" }
    })
  })

  test("counts in a first message every reply there is, whatever latest a request names, and shows its thread up to that latest", () => {
    const upTo = (latest: string, inclusive = true): RecordedResponse | undefined =>
      answer("conversations.replies", repliesArgs({ latest, inclusive }))
    // Up to five seconds before the earlier moment, as a walk then asks: the reply two seconds before it is counted, not shown.
    const walked = upTo("1791536395.000000")

    expect(messagesOf(walked)).toEqual([FLOOR_PLAN_POST, DRAFT_REPLY])
    expect(messagePage(walked)).toMatchObject({ hasMore: false, next: "" })
    expect(tsOf(upTo(SIGNED_OFF, false))).toEqual([FLOOR_PLAN, PLAN_DRAFT])
    expect(messagesOf(upTo(SIGNED_OFF)).at(-1)).toEqual({
      type: "message",
      user: "U0789IJKL",
      text: "The client signed plan 7 off.",
      thread_ts: FLOOR_PLAN,
      ts: SIGNED_OFF
    })
    expect(tsOf(upTo(FLOOR_PLAN, false))).toEqual([])
    // A reply's ts names the thread it is in; a first message with no reply is all its thread holds.
    expect(bodyOf(answer("conversations.replies", repliesArgs({ ts: SIGNED_OFF })))).toEqual(
      bodyOf(answer("conversations.replies", repliesArgs()))
    )
    expect(bodyOf(answer("conversations.replies", repliesArgs({ ts: HERE })))).toEqual({
      ok: true,
      messages: [HERE_POST],
      has_more: false,
      response_metadata: { next_cursor: "" }
    })
  })

  test("gives a first message its thread's ts from its first reply on, and keeps it, with no count, once every reply is deleted", () => {
    const replied = Date.parse("2026-10-08T16:41:07.903Z")
    const quiet = withMessage(RENDERS, { deletedAt: "2026-10-09T00:00:00.000Z" })

    expect(messageIn(answer("conversations.history", historyArgs(), replied - 1), BUILD)).toEqual(BOT_ALONE)
    expect(messageIn(answer("conversations.history", historyArgs(), replied), BUILD)).toEqual(BOT_POST)
    expect(messageIn(answer("conversations.history", historyArgs(), AT, quiet), BUILD)).toEqual({ ...BOT_ALONE, thread_ts: BUILD })
    expect(messagesOf(answer("conversations.replies", repliesArgs({ ts: BUILD }), AT, quiet))).toEqual([{ ...BOT_ALONE, thread_ts: BUILD }])
  })

  test("leaves a deleted reply out of its thread and its counts, and a deleted first message with no reply out of everything", () => {
    const gone = Date.parse("2026-10-05T09:25:40.000Z")
    const thread = (now: number, ts = FLOOR_PLAN): RecordedResponse | undefined => answer("conversations.replies", repliesArgs({ ts }), now)
    const welcome = "1790586220.220000"
    const unsaid = withMessage(welcome, { deletedAt: "2026-09-29T00:00:00.000Z" })
    const unsaidAt = Date.parse("2026-09-29T00:00:00.000Z")

    expect(tsOf(thread(gone - 1))).toEqual([FLOOR_PLAN, PLAN_DRAFT, WRONG_THREAD])
    expect(messageIn(thread(gone - 1), FLOOR_PLAN)).toMatchObject({ reply_count: 2, latest_reply: WRONG_THREAD })
    expect(tsOf(thread(gone))).toEqual([FLOOR_PLAN, PLAN_DRAFT])
    expect(messageIn(thread(gone), FLOOR_PLAN)).toMatchObject({ reply_count: 1, latest_reply: PLAN_DRAFT })
    expect(bodyOf(thread(gone - 1, WRONG_THREAD))).toEqual(bodyOf(thread(gone - 1)))
    expect(bodyOf(thread(gone, WRONG_THREAD))).toEqual({ ok: false, error: "thread_not_found" })
    // Never shown again, and never counted: at the later moment the floor plan counts the two replies that live on.
    expect(tsOf(thread(AT))).toEqual([FLOOR_PLAN, PLAN_DRAFT, SIGNED_OFF])
    expect(tsOf(answer("conversations.history", historyArgs({ channel: GENERAL }), unsaidAt - 1, unsaid))).toEqual([
      welcome,
      "1790586012.000100"
    ])
    expect(tsOf(answer("conversations.history", historyArgs({ channel: GENERAL }), unsaidAt, unsaid))).toEqual(["1790586012.000100"])
    expect(bodyOf(answer("conversations.replies", repliesArgs({ channel: GENERAL, ts: welcome }), unsaidAt, unsaid))).toEqual({
      ok: false,
      error: "thread_not_found"
    })
  })

  test("shows a first message deleted while a reply lives on as Slack's placeholder, in history and in its thread", () => {
    const deleted = Date.parse("2026-10-08T08:15:00.000Z")
    const reply = { type: "message", user: "U0123ABCD", text: "Thursday works.", thread_ts: REVIEW_MOVED, ts: THURSDAY }
    // Its last reply deleted too, it is shown nowhere, and its thread is found no more.
    const silent = withMessage(THURSDAY, { deletedAt: "2026-10-09T00:00:00.000Z" })

    expect(messageIn(answer("conversations.history", historyArgs(), deleted - 1), REVIEW_MOVED)).toEqual({
      type: "message",
      user: "W0456EFGH",
      text: "Moving the review to Thursday.",
      thread_ts: REVIEW_MOVED,
      reply_count: 1,
      latest_reply: THURSDAY,
      ts: REVIEW_MOVED
    })
    expect(messageIn(answer("conversations.history", historyArgs(), deleted), REVIEW_MOVED)).toEqual(PLACEHOLDER)
    expect(messagesOf(answer("conversations.replies", repliesArgs({ ts: REVIEW_MOVED }), deleted))).toEqual([PLACEHOLDER, reply])
    expect(bodyOf(answer("conversations.replies", repliesArgs({ ts: THURSDAY })))).toEqual(
      bodyOf(answer("conversations.replies", repliesArgs({ ts: REVIEW_MOVED })))
    )
    expect(tsOf(answer("conversations.history", historyArgs(), AT, silent))).toEqual(READ_TS.filter((ts) => ts !== REVIEW_MOVED))
    expect(bodyOf(answer("conversations.replies", repliesArgs({ ts: REVIEW_MOVED }), AT, silent))).toEqual({
      ok: false,
      error: "thread_not_found"
    })
  })

  test("shows a reply also sent to the channel in history as in its thread, and counts it among its thread's replies", () => {
    const sent = withMessage(PRINTED, { broadcast: true })
    const broadcast = {
      type: "message",
      subtype: "thread_broadcast",
      user: "W0456EFGH",
      text: "I will bring the printed plan.",
      thread_ts: REVIEW_TIME,
      ts: PRINTED
    }

    expect(tsOf(answer("conversations.history", historyArgs(), AT, sent))).toEqual([HERE, PRINTED, ...READ_TS.slice(1)])
    expect(messageIn(answer("conversations.history", historyArgs(), AT, sent), PRINTED)).toEqual(broadcast)
    expect(messagesOf(answer("conversations.replies", repliesArgs({ ts: REVIEW_TIME }), AT, sent))).toEqual([REVIEW_TIME_POST, broadcast])
    expect(tsOf(answer("conversations.history", historyArgs({ latest: PRINTED }), AT, sent))).toEqual(READ_TS.slice(1))
  })

  test("makes a public channel private from the moment the workspace says it was made so", () => {
    const madePrivateAt = "2026-10-01T00:00:00.000Z"
    const moment = Date.parse(madePrivateAt)
    const closed: SlackWorkspace = {
      ...SLACK_WORKSPACE,
      conversations: SLACK_WORKSPACE.conversations.map((conversation) =>
        conversation.id === GENERAL ? { ...conversation, madePrivateAt } : conversation
      )
    }
    const listed = (types: string, now: number): string[] =>
      listPage(answer("users.conversations", { ...EVERY_KIND, types }, now, closed)).held

    expect(bodyOf(answer("conversations.info", { channel: GENERAL }, moment - 1, closed))).toEqual({
      ok: true,
      channel: channel(GENERAL, "general")
    })
    expect(bodyOf(answer("conversations.info", { channel: GENERAL }, moment, closed))).toEqual({
      ok: true,
      channel: channel(GENERAL, "general", { is_private: true })
    })
    expect([listed("public_channel", moment - 1), listed("private_channel", moment - 1)]).toEqual([[GENERAL, "C0789IJKL"], [READ]])
    expect([listed("public_channel", moment), listed("private_channel", moment)]).toEqual([["C0789IJKL"], [GENERAL, READ]])
  })

  // Slack's cursors read as base64 of a word and where the next page begins: `next_ts:1484678290517091`, `user:U061NFTT2`.
  test("pages each list by a cursor written as Slack writes its own, history by its bounds too, and says where each ends", () => {
    const history = (args: Args): ReturnType<typeof messagePage> =>
      messagePage(answer("conversations.history", historyArgs({ limit: 2, ...args })))
    const thread = (args: Args): ReturnType<typeof messagePage> =>
      messagePage(answer("conversations.replies", repliesArgs({ limit: 2, ...args })))
    // Each next page begins at the build's post, the file's, the late reply, the bot and the shared channel.
    const [build, file, late] = ["bmV4dF90czoxNzkxNDc3MDAwMTIwMDAw", "bmV4dF90czoxNzkxMjk1NDMxNjcyMzEw", "bmV4dF90czoxNzkxNTM2Mzk4MDAwMDAw"]
    const [bot, shared] = ["dXNlcjpVMDI0Nk1OT1A=", "dGVhbTpDMDc4OUlKS0w="]

    expect(history({})).toEqual({ held: [HERE, REVIEW_TIME], hasMore: true, next: build })
    // The next page as the connector asks for it, by the oldest message read, and as Slack's cursor asks: the same two.
    expect(history({ latest: REVIEW_TIME })).toEqual({ held: [BUILD, REVIEW_MOVED], hasMore: true, next: file })
    expect(history({ cursor: build })).toEqual(history({ latest: REVIEW_TIME }))
    expect(history({ latest: REVIEW_MOVED })).toEqual({ held: [FILE_SHARED, FLOOR_PLAN], hasMore: false, next: "" })
    expect(history({ cursor: file })).toEqual(history({ latest: REVIEW_MOVED }))
    expect(history({ limit: 6 })).toEqual({ held: READ_TS, hasMore: false, next: "" })
    expect(history({ limit: 5 })).toEqual({ held: READ_TS.slice(0, 5), hasMore: true, next: "bmV4dF90czoxNzkxMTkxNTUwNDgxMjA3" })
    // A thread's first message heads its first page alone.
    expect(thread({})).toEqual({ held: [FLOOR_PLAN, PLAN_DRAFT], hasMore: true, next: late })
    expect(thread({ cursor: late })).toEqual({ held: [SIGNED_OFF], hasMore: false, next: "" })
    expect(thread({ limit: 1, cursor: late })).toEqual({ held: [SIGNED_OFF], hasMore: false, next: "" })
    expect(listPage(answer("users.list", { limit: 3 }))).toEqual({ held: ["U0123ABCD", "U0789IJKL", "W0456EFGH"], next: bot })
    expect(listPage(answer("users.list", { limit: 3, cursor: bot }))).toEqual({ held: ["U0246MNOP"], next: "" })
    expect(listPage(answer("users.list", { limit: 4 }))).toEqual({ held: PEOPLE.map(({ id }) => id), next: "" })
    expect(listPage(answer("users.conversations", { ...EVERY_KIND, limit: 3 }))).toEqual({
      held: [GENERAL, READ, "D0123ABCD"],
      next: shared
    })
    expect(listPage(answer("users.conversations", { ...EVERY_KIND, limit: 3, cursor: shared }))).toEqual({ held: ["C0789IJKL"], next: "" })
  })

  test("answers a conversation, a person or a thread the workspace does not hold with Slack's own error, in a reply like any other", () => {
    const errors = [
      answer("conversations.info", { channel: "C9999ZZZZ" }),
      answer("conversations.history", historyArgs({ channel: "C9999ZZZZ" })),
      answer("conversations.replies", repliesArgs({ channel: "C9999ZZZZ" })),
      // A ts names a message of its own conversation alone, and this one names no message at all.
      answer("conversations.replies", repliesArgs({ channel: GENERAL })),
      answer("conversations.replies", repliesArgs({ ts: "1791191550.481208" })),
      // A message not posted yet has no thread either.
      answer("conversations.replies", repliesArgs({ ts: HERE }), DURING),
      answer("users.info", { user: "U9999ZZZZ" })
    ]

    expect(errors.map(bodyOf)).toEqual([
      { ok: false, error: "channel_not_found" },
      { ok: false, error: "channel_not_found" },
      { ok: false, error: "channel_not_found" },
      { ok: false, error: "thread_not_found" },
      { ok: false, error: "thread_not_found" },
      { ok: false, error: "thread_not_found" },
      { ok: false, error: "user_not_found" }
    ])
    expect(errors.map((reply) => reply?.status)).toEqual(errors.map(() => 200))
    expect(errors.map((reply) => reply?.headers?.["content-type"])).toEqual(errors.map(() => HEADERS["content-type"]))
  })

  // The suite plays one recorded answer to a request whose address names no time at every moment it reads at.
  test("answers people and conversations as they stand whatever the moment, but for the time its reply says it was sent", () => {
    const timeless: [string, Args][] = [
      ["auth.test", {}],
      ["users.conversations", EVERY_KIND],
      ["conversations.info", { channel: READ }],
      ["users.info", { user: "U0789IJKL" }],
      ["users.list", { limit: 200 }]
    ]

    expect(timeless.map(([method, args]) => answer(method, args, DURING)?.body)).toEqual(
      timeless.map(([method, args]) => answer(method, args)?.body)
    )
    // The one profile changed after the earlier moment is listed then too: the people's reading leaves it for a later one.
    expect(bodyOf(answer("users.list", { limit: 200 }, DURING))).toEqual({
      ok: true,
      members: PEOPLE,
      response_metadata: { next_cursor: "" }
    })
    expect(bodyOf(answer("users.info", { user: "W0456EFGH" }))).toEqual({ ok: true, user: PEOPLE[2] })
    expect(answer("users.list", { limit: 200 }, DURING)?.headers).toEqual({ ...HEADERS, date: "Fri, 09 Oct 2026 09:00:00 GMT" })
    // A deactivated person is still listed, as Slack lists one.
    const left = {
      ...SLACK_WORKSPACE,
      users: SLACK_WORKSPACE.users.map((user) => (user.id === "W0456EFGH" ? { ...user, deleted: true } : user))
    }
    expect(bodyOf(answer("users.info", { user: "W0456EFGH" }, AT, left))).toEqual({ ok: true, user: { ...PEOPLE[2], deleted: true } })
  })

  test("answers nothing to a request of any other form, so that the double refuses it as unrecorded", () => {
    const history = `${API}/conversations.history?channel=${READ}&limit=200&oldest=${EVER.oldest}&latest=${EVER.latest}&inclusive=false`
    const thread = `${API}/conversations.replies?channel=${READ}&ts=${FLOOR_PLAN}&limit=2&latest=${EVER.latest}&inclusive=true`
    const without = (name: string): string => {
      const url = new URL(history)
      url.searchParams.delete(name)
      return url.href
    }
    const strays: { method: string; url: string }[] = [
      // Another verb, a method the connector never asks, a name every object answers to, and another path.
      { method: "GET", url: `${API}/auth.test` },
      { method: "POST", url: history },
      { method: "GET", url: `${API}/conversations.list?limit=200` },
      { method: "GET", url: `${API}/constructor` },
      { method: "GET", url: history.replace("/api/", "/") },
      { method: "GET", url: history.replace("/api/", "/apis/") },
      { method: "POST", url: "not an address" },
      // An argument left out, one more than the connector sends, and one sent twice.
      ...["channel", "limit", "oldest", "latest", "inclusive"].map((name) => ({ method: "GET", url: without(name) })),
      { method: "GET", url: `${history}&include_all_metadata=true` },
      { method: "GET", url: `${history}&channel=${GENERAL}` },
      { method: "POST", url: `${API}/auth.test?team_id=T0123ABCD` },
      { method: "GET", url: `${thread}&oldest=${EVER.oldest}` },
      { method: "GET", url: thread.replace(`&latest=${EVER.latest}`, "") },
      { method: "GET", url: `${API}/conversations.replies?channel=${READ}&limit=2&latest=${EVER.latest}&inclusive=true` },
      { method: "GET", url: `${API}/users.conversations?types=im&limit=200` },
      { method: "GET", url: `${API}/users.list` },
      { method: "GET", url: `${API}/users.info` },
      { method: "GET", url: `${API}/conversations.info?user=U0123ABCD` },
      { method: "GET", url: `${API}/conversations.info?channel=${READ}&include_num_members=true` },
      { method: "GET", url: `${API}/users.info?user=U0123ABCD&include_locale=true` },
      { method: "GET", url: `${API}/users.conversations?types=im&exclude_archived=true&limit=200&exclude_muted=true` },
      { method: "GET", url: `${API}/users.list?limit=200&include_locale=true` },
      // An argument of another form: a page of none or of more than Slack gives, a ts that is not Slack's, a flag, a kind.
      ...["0", "1000", "2.5", "020", "", "-1"].map((limit) => ({ method: "GET", url: history.replace("limit=200", `limit=${limit}`) })),
      ...["1791191550", "1791191550.48120", "1791191550.4812070", "now", " 1791191550.481207"].map((oldest) => ({
        method: "GET",
        url: history.replace(`oldest=${EVER.oldest}`, `oldest=${encodeURIComponent(oldest)}`)
      })),
      ...["1", "TRUE", ""].map((inclusive) => ({ method: "GET", url: history.replace("inclusive=false", `inclusive=${inclusive}`) })),
      ...["public_channel%2Cchannel", "", "public_channel%2C", "private"].map((types) => ({
        method: "GET",
        url: `${API}/users.conversations?types=${types}&exclude_archived=true&limit=200`
      })),
      { method: "GET", url: `${API}/users.conversations?types=im&exclude_archived=yes&limit=200` },
      // A cursor the stand-in did not give for the list it is asked of: Slack's own example, another list's, one of nothing.
      { method: "GET", url: `${API}/users.list?limit=3&cursor=dXNlcjpVMDYxTkZUVDI%3D` },
      { method: "GET", url: `${API}/users.list?limit=3&cursor=bmV4dF90czoxNzkxNDc3MDAwMTIwMDAw` },
      { method: "GET", url: `${history}&cursor=dXNlcjpVMDI0Nk1OT1A%3D` },
      { method: "GET", url: `${history}&cursor=bmV4dF90czoxNzkxNDc3MDAwMTIwMDA%3D` },
      { method: "GET", url: `${history}&cursor=` },
      { method: "GET", url: `${API}/users.conversations?types=private_channel&exclude_archived=true&limit=1&cursor=dGVhbTpDMDc4OUlKS0w%3D` }
    ]

    expect([history, thread].map((url) => answerSlack({ method: "GET", url }, SLACK_WORKSPACE, AT)?.status)).toEqual([200, 200])
    expect(strays.filter((request) => answerSlack(request, SLACK_WORKSPACE, AT) !== undefined)).toEqual([])
  })

  test("leaves a client of Slack's to meet a request of another form as unrecorded, never as Slack failing to answer", async () => {
    const clock = new FakeClock(AT)
    const logger = new MemoryLogger()
    const http = new RecordedHttp([], {
      allowList: createAllowList(["slack.com"]),
      clock,
      logger,
      standIn: (request) => answerSlack(request, SLACK_WORKSPACE, clock.now())
    })
    const client = createSlackClient({ http, clock, logger, userToken: () => Promise.resolve(TOKEN) })
    // A page of history that leaves out its latest bound, which Slack would page forward from the oldest end.
    const unbounded = client.get("conversations.history", { channel: READ, limit: 2, oldest: EVER.oldest, inclusive: false }, {}, NEVER)

    await expect(unbounded).rejects.toThrow(UnrecordedRequestError)
    expect((await client.authTest(NEVER)).body).toEqual({
      url: "https://tallybrook.slack.com/",
      team_id: "T0123ABCD",
      user_id: "U0123ABCD",
      user: "mokafor"
    })
    expect((await client.get("users.info", { user: "U9999ZZZZ" }, { user_not_found: "answer" }, NEVER)).body).toEqual({
      ok: false,
      error: "user_not_found"
    })
  })

  test("answers the same request the same way every time, in a reply of its own", () => {
    const first = answer("conversations.history", historyArgs())
    const body = first?.body
    if (first?.headers !== undefined) first.headers["content-type"] = "changed by whoever was handed the reply"

    expect(answer("conversations.history", historyArgs())).toEqual({ status: 200, headers: HEADERS, body })
    expect(body).toBeDefined()
  })
})
