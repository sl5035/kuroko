import { describe, expect, test } from "vitest"
import type { z } from "zod"
import * as schemas from "../../../src/connectors/slack/schemas"
import {
  CONVERSATION_ID,
  USER_ID,
  authTestSchema,
  conversationInfoSchema,
  conversationSchema,
  conversationsPageSchema,
  envelopeSchema,
  historyPageSchema,
  messageSchema,
  repliesPageSchema,
  tsSchema,
  userInfoSchema,
  userSchema,
  usersPageSchema,
  type SlackConversation,
  type SlackMessage,
  type SlackUser
} from "../../../src/connectors/slack/schemas"
import { readItems } from "../../../src/connectors/transport"

// A reply named after a method is copied from the examples on its page, docs.slack.dev/reference/methods/<method>, and one
// copied from another of Slack's pages names that page: all as the pages stood on 2026-12-06, with Slack's own ids and texts.

// The two forms of an id are read by the test of ids: every other export is a schema.
type SchemaName = Exclude<keyof typeof schemas, "CONVERSATION_ID" | "USER_ID">

/** auth.test, answering a user token. */
const AUTH_TEST = {
  ok: true,
  url: "https://subarachnoid.slack.com/",
  team: "Subarachnoid Workspace",
  user: "grace",
  team_id: "T12345678",
  user_id: "W12345678"
}

/** users.conversations, of public channels alone. */
const USERS_CONVERSATIONS = {
  ok: true,
  channels: [
    {
      id: "C012AB3CD",
      name: "general",
      is_channel: true,
      is_group: false,
      is_im: false,
      created: 1449252889,
      creator: "U012A3CDE",
      is_archived: false,
      is_general: true,
      unlinked: 0,
      name_normalized: "general",
      is_shared: false,
      is_ext_shared: false,
      is_org_shared: false,
      pending_shared: [],
      is_pending_ext_shared: false,
      is_private: false,
      is_mpim: false,
      topic: { value: "Company-wide announcements and work-based matters", creator: "", last_set: 0 },
      purpose: {
        value: "This channel is for team-wide communication and announcements. All team members are in this channel.",
        creator: "",
        last_set: 0
      },
      previous_names: []
    },
    {
      id: "C061EG9T2",
      name: "random",
      is_channel: true,
      is_group: false,
      is_im: false,
      created: 1449252889,
      creator: "U061F7AUR",
      is_archived: false,
      is_general: false,
      unlinked: 0,
      name_normalized: "random",
      is_shared: false,
      is_ext_shared: false,
      is_org_shared: false,
      pending_shared: [],
      is_pending_ext_shared: false,
      is_private: false,
      is_mpim: false,
      topic: { value: "Non-work banter and water cooler conversation", creator: "", last_set: 0 },
      purpose: {
        value:
          "A place for non-work-related flimflam, faffing, hodge-podge or jibber-jabber you'd prefer to keep out of more focused work-related channels.",
        creator: "",
        last_set: 0
      },
      previous_names: []
    }
  ],
  response_metadata: { next_cursor: "dGVhbTpDMDYxRkE1UEI=" }
}

/** users.conversations, of conversations of other kinds: a direct message among several people, and two between two. */
const USERS_CONVERSATIONS_MIXED = {
  ok: true,
  channels: [
    {
      id: "G0AKFJBEU",
      name: "mpdm-mr.banks--slactions-jackson--beforebot-1",
      is_channel: false,
      is_group: true,
      is_im: false,
      created: 1493657761,
      creator: "U061F7AUR",
      is_archived: false,
      is_general: false,
      unlinked: 0,
      name_normalized: "mpdm-mr.banks--slactions-jackson--beforebot-1",
      is_shared: false,
      is_ext_shared: false,
      is_org_shared: false,
      pending_shared: [],
      is_pending_ext_shared: false,
      is_private: true,
      is_mpim: true,
      is_open: true,
      topic: { value: "Group messaging", creator: "U061F7AUR", last_set: 1493657761 },
      purpose: { value: "Group messaging with: @mr.banks @slactions-jackson @beforebot", creator: "U061F7AUR", last_set: 1493657761 },
      priority: 0
    },
    { id: "D0C0F7S8Y", created: 1498500348, is_im: true, is_org_shared: false, user: "U0BS9U4SV", is_user_deleted: false, priority: 0 },
    { id: "D0BSHH4AD", created: 1498511030, is_im: true, is_org_shared: false, user: "U0C0NS9HN", is_user_deleted: false, priority: 0 }
  ],
  response_metadata: { next_cursor: "aW1faWQ6RDBCSDk1RExI" }
}

/** conversations.info, of a public channel. */
const CONVERSATIONS_INFO = {
  ok: true,
  channel: {
    id: "C012AB3CD",
    name: "general",
    is_channel: true,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: false,
    created: 1654868334,
    is_archived: false,
    is_general: true,
    unlinked: 0,
    name_normalized: "general",
    is_shared: false,
    is_frozen: false,
    is_org_shared: false,
    is_pending_ext_shared: false,
    pending_shared: [],
    context_team_id: "T123ABC456",
    updated: 1723130875818,
    parent_conversation: null,
    creator: "U123ABC456",
    is_ext_shared: false,
    shared_team_ids: ["T123ABC456"],
    pending_connected_team_ids: [],
    topic: { value: "For public discussion of generalities", creator: "W012A3BCD", last_set: 1449709364 },
    purpose: { value: "This part of the workspace is for fun. Make fun here.", creator: "W012A3BCD", last_set: 1449709364 },
    properties: {
      tabs: [
        { id: "workflows", label: "", type: "workflows" },
        { id: "files", label: "", type: "files" },
        { id: "bookmarks", label: "", type: "bookmarks" }
      ]
    },
    previous_names: []
  }
}

/** conversations.info, of a direct message between two people. */
const CONVERSATIONS_INFO_IM = {
  ok: true,
  channel: {
    id: "C012AB3CD",
    created: 1507235627,
    is_im: true,
    is_org_shared: false,
    user: "U27FFLNF4",
    last_read: "1513718191.000038",
    latest: { type: "message", user: "U5R3PALPN", text: "Psssst!", ts: "1513718191.000038" },
    unread_count: 0,
    unread_count_display: 0,
    is_open: true,
    locale: "en-US",
    priority: 0.043016851216706
  }
}

/** conversations.history, of a channel's messages. */
const CONVERSATIONS_HISTORY = {
  ok: true,
  messages: [
    { type: "message", user: "U123ABC456", text: "I find you punny and would like to smell your nose letter", ts: "1512085950.000216" },
    { type: "message", user: "U222BBB222", text: "What, you want to smell my shoes better?", ts: "1512104434.000490" }
  ],
  has_more: true,
  pin_count: 0,
  response_metadata: { next_cursor: "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz" }
}

/** conversations.history, of messages one of which carries what an app attached to it. */
const CONVERSATIONS_HISTORY_ATTACHED = {
  ok: true,
  messages: [
    { type: "message", user: "U123ABC456", text: "I find you punny and would like to smell your nose letter", ts: "1512085950.000216" },
    {
      type: "message",
      user: "U222BBB222",
      text: "Isn't this whether dreadful? <https://badpuns.example.com/puns/123>",
      attachments: [
        {
          service_name: "Leg end nary a laugh, Ink.",
          text: "This is likely a pun about the weather.",
          fallback: "We're withholding a pun from you",
          thumb_url: "https://badpuns.example.com/puns/123.png",
          thumb_width: 1920,
          thumb_height: 700,
          id: 1
        }
      ],
      ts: "1512085950.218404"
    }
  ],
  has_more: true,
  pin_count: 0,
  response_metadata: { next_cursor: "bmV4dF90czoxNTEyMTU0NDA5MDAwMjU2" }
}

/** conversations.replies, of a thread's first message and its replies. */
const CONVERSATIONS_REPLIES = {
  messages: [
    {
      type: "message",
      user: "U061F7AUR",
      text: "island",
      thread_ts: "1482960137.003543",
      reply_count: 3,
      subscribed: true,
      last_read: "1484678597.521003",
      unread_count: 0,
      ts: "1482960137.003543"
    },
    {
      type: "message",
      user: "U061F7AUR",
      text: "one island",
      thread_ts: "1482960137.003543",
      parent_user_id: "U061F7AUR",
      ts: "1483037603.017503"
    },
    {
      type: "message",
      user: "U061F7AUR",
      text: "two island",
      thread_ts: "1482960137.003543",
      parent_user_id: "U061F7AUR",
      ts: "1483051909.018632"
    },
    {
      type: "message",
      user: "U061F7AUR",
      text: "three for the land",
      thread_ts: "1482960137.003543",
      parent_user_id: "U061F7AUR",
      ts: "1483125339.020269"
    }
  ],
  has_more: true,
  ok: true,
  response_metadata: { next_cursor: "bmV4dF90czoxNDg0Njc4MjkwNTE3MDkx" }
}

/** users.list, of two people. */
const USERS_LIST = {
  ok: true,
  members: [
    {
      id: "W012A3CDE",
      team_id: "T012AB3C4",
      name: "spengler",
      deleted: false,
      color: "9f69e7",
      real_name: "spengler",
      tz: "America/Los_Angeles",
      tz_label: "Pacific Daylight Time",
      tz_offset: -25200,
      profile: {
        avatar_hash: "ge3b51ca72de",
        status_text: "Print is dead",
        status_emoji: ":books:",
        real_name: "Egon Spengler",
        display_name: "spengler",
        real_name_normalized: "Egon Spengler",
        display_name_normalized: "spengler",
        email: "spengler@ghostbusters.example.com",
        image_24: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        image_32: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        image_48: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        image_72: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        image_192: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        image_512: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
        team: "T012AB3C4"
      },
      is_admin: true,
      is_owner: false,
      is_primary_owner: false,
      is_restricted: false,
      is_ultra_restricted: false,
      is_bot: false,
      updated: 1502138686,
      is_app_user: false,
      has_2fa: false
    },
    {
      id: "W07QCRPA4",
      team_id: "T0G9PQBBK",
      name: "glinda",
      deleted: false,
      color: "9f69e7",
      real_name: "Glinda Southgood",
      tz: "America/Los_Angeles",
      tz_label: "Pacific Daylight Time",
      tz_offset: -25200,
      profile: {
        avatar_hash: "8fbdd10b41c6",
        image_24: "https://a.slack-edge.com...png",
        image_32: "https://a.slack-edge.com...png",
        image_48: "https://a.slack-edge.com...png",
        image_72: "https://a.slack-edge.com...png",
        image_192: "https://a.slack-edge.com...png",
        image_512: "https://a.slack-edge.com...png",
        image_1024: "https://a.slack-edge.com...png",
        image_original: "https://a.slack-edge.com...png",
        first_name: "Glinda",
        last_name: "Southgood",
        title: "Glinda the Good",
        phone: "",
        skype: "",
        real_name: "Glinda Southgood",
        real_name_normalized: "Glinda Southgood",
        display_name: "Glinda the Fairly Good",
        display_name_normalized: "Glinda the Fairly Good",
        email: "glenda@south.oz.coven"
      },
      is_admin: true,
      is_owner: false,
      is_primary_owner: false,
      is_restricted: false,
      is_ultra_restricted: false,
      is_bot: false,
      updated: 1480527098,
      has_2fa: false
    }
  ],
  cache_ts: 1498777272,
  response_metadata: { next_cursor: "dXNlcjpVMEc5V0ZYTlo=" }
}

/** users.info, of one person. */
const USERS_INFO = {
  ok: true,
  user: {
    id: "W012A3CDE",
    team_id: "T012AB3C4",
    name: "spengler",
    deleted: false,
    color: "9f69e7",
    real_name: "Egon Spengler",
    tz: "America/Los_Angeles",
    tz_label: "Pacific Daylight Time",
    tz_offset: -25200,
    profile: {
      avatar_hash: "ge3b51ca72de",
      status_text: "Print is dead",
      status_emoji: ":books:",
      real_name: "Egon Spengler",
      display_name: "spengler",
      real_name_normalized: "Egon Spengler",
      display_name_normalized: "spengler",
      email: "spengler@ghostbusters.example.com",
      image_original: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_24: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_32: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_48: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_72: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_192: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      image_512: "https://.../avatar/e3b51ca72dee4ef87916ae2b9240df50.jpg",
      team: "T012AB3C4"
    },
    is_admin: true,
    is_owner: false,
    is_primary_owner: false,
    is_restricted: false,
    is_ultra_restricted: false,
    is_bot: false,
    updated: 1502138686,
    is_app_user: false,
    has_2fa: false
  }
}

/** The failures the pages show: auth.test's two, then those of conversations.history, .replies, users.list and users.info. */
const FAILURES = ["invalid_auth", "not_authed", "channel_not_found", "thread_not_found", "invalid_cursor", "user_not_found"].map(
  (error) => ({ ok: false, error })
)

/** A reply sent to its channel as well, as the page of the event `thread_broadcast` shows it with its thread's first message. */
const BROADCAST = {
  type: "message",
  subtype: "thread_broadcast",
  text: "broadcasting this reply",
  user: "U123ABC456",
  ts: "1673464745.620769",
  thread_ts: "1673464730.703009",
  root: {
    client_msg_id: "123abc456-...",
    type: "message",
    text: "This is the original message",
    user: "U123ABC456",
    ts: "1673464730.703009",
    blocks: [
      {
        type: "rich_text",
        block_id: "qTg",
        elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "This is the original message" }] }]
      }
    ],
    team: "T123ABC456",
    thread_ts: "1673464730.703009",
    reply_count: 1,
    reply_users_count: 1,
    latest_reply: "1673464745.620769",
    reply_users: ["U123ABC456"],
    is_locked: false
  },
  blocks: [
    {
      type: "rich_text",
      block_id: "BVp",
      elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "broadcasting this reply" }] }]
    }
  ],
  client_msg_id: "123abc456-...",
  channel: "C123ABC456",
  event_ts: "1673464745.620769",
  channel_type: "channel"
}

/** What a conversation reads as when Slack sets none of its flags. */
const UNFLAGGED = {
  is_im: false,
  is_mpim: false,
  is_private: false,
  is_archived: false,
  is_ext_shared: false,
  is_pending_ext_shared: false
}

// Made up, each with every member its schema reads, so that read, each comes out as it went in.
const MAYA = {
  id: "U0123ABCD",
  name: "mokafor",
  deleted: false,
  is_bot: false,
  updated: 1733400000,
  profile: { display_name: "Maya", real_name: "Maya Okafor" }
} satisfies SlackUser
const THEO = {
  id: "W0456EFGH",
  name: "tbrandt",
  deleted: true,
  is_bot: false,
  updated: 1733300000,
  profile: { display_name: null, real_name: "Theo Brandt" }
} satisfies SlackUser
const CHANNEL = { id: "C0123ABCD", name: "ledger", ...UNFLAGGED, is_private: true } satisfies SlackConversation
const IM = { id: "D0123ABCD", ...UNFLAGGED, is_im: true, is_private: true, user: MAYA.id } satisfies SlackConversation
const MESSAGE = {
  ts: "1733400000.123456",
  user: MAYA.id,
  text: "The ledger write moves to <#C0123ABCD|ledger> on Monday.",
  subtype: "file_share",
  thread_ts: "1733400000.123456",
  reply_count: 2,
  latest_reply: "1733400100.000200",
  edited: { user: MAYA.id, ts: "1733400060.000000" },
  files: [{ id: "F0123ABCD", name: "ledger-write.pdf", title: "Ledger write plan" }]
} satisfies SlackMessage
const BOT_POST = { ts: "1733400200.000300", text: "Deploy finished.", subtype: "bot_message", bot_id: "B0123ABCD" } satisfies SlackMessage
const AUTH = { url: "https://tallybrook.slack.com/", team_id: "T0123ABCD", user_id: MAYA.id, user: MAYA.name }

/** For each schema of the file, values that hold no member but those it reads. */
const SAMPLES: Record<SchemaName, readonly unknown[]> = {
  tsSchema: [MESSAGE.ts],
  envelopeSchema: [
    { ok: true, response_metadata: { next_cursor: "bmV4dF9wYWdl" } },
    { ok: false, error: "channel_not_found" }
  ],
  authTestSchema: [AUTH],
  conversationSchema: [CHANNEL, IM],
  conversationInfoSchema: [{ channel: CHANNEL }],
  conversationsPageSchema: [{ channels: [] }],
  historyPageSchema: [{ messages: [], has_more: false }],
  repliesPageSchema: [{ messages: [], has_more: true }],
  usersPageSchema: [{ members: [] }],
  messageSchema: [MESSAGE, BOT_POST],
  userSchema: [MAYA, THEO],
  userInfoSchema: [{ user: MAYA }]
}
const NAMES = Object.keys(SAMPLES) as SchemaName[]

/** Where a value does not fit a schema, as the connector tells a misfit; undefined for a value that fits. */
function misfitAt(schema: z.ZodType, value: unknown): string | undefined {
  return readItems([value], schema).misfits[0]?.path
}

/** The value with a member more in every object it holds, as a reply has them the day Slack's API grows. */
function grown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(grown)
  if (typeof value !== "object" || value === null) return value
  return { ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, grown(member)])), something_new: 1 }
}

/** What every schema of the file makes of its samples, once each went through `written`. */
function readAll(written: (sample: unknown) => unknown): Record<string, unknown[]> {
  return Object.fromEntries(NAMES.map((name) => [name, SAMPLES[name].map((sample) => schemas[name].parse(written(sample)))]))
}

/** The sample without one of its members. */
function without(sample: object, member: string): object {
  return Object.fromEntries(Object.entries(sample).filter(([name]) => name !== member))
}

/** For each member of a sample, what its schema takes in the member's place: nothing, null, either, or neither. */
function leniency(schema: z.ZodType, sample: object): Record<string, string> {
  return Object.fromEntries(
    Object.keys(sample).map((member) => {
      const leftOut = misfitAt(schema, without(sample, member)) === undefined ? ["left out"] : []
      const empty = misfitAt(schema, { ...sample, [member]: null }) === undefined ? ["null"] : []
      return [member, [...leftOut, ...empty].join(" or ") || "needed"]
    })
  )
}

describe("the reading of Slack's replies", () => {
  test("reads who a token acts as, and the workspace's address, from what auth.test answers", () => {
    expect(envelopeSchema.parse(AUTH_TEST)).toEqual({ ok: true })
    expect(authTestSchema.parse(AUTH_TEST)).toEqual({
      url: "https://subarachnoid.slack.com/",
      team_id: "T12345678",
      user_id: "W12345678",
      user: "grace"
    })
  })

  test("reads the conversations a user is in, a page at a time, each of them by its flags", () => {
    const channels = conversationsPageSchema.parse(USERS_CONVERSATIONS).channels
    const mixed = conversationsPageSchema.parse(USERS_CONVERSATIONS_MIXED).channels

    expect(envelopeSchema.parse(USERS_CONVERSATIONS)).toEqual({ ok: true, response_metadata: { next_cursor: "dGVhbTpDMDYxRkE1UEI=" } })
    expect(readItems(channels, conversationSchema)).toEqual({
      items: [
        { id: "C012AB3CD", name: "general", ...UNFLAGGED },
        { id: "C061EG9T2", name: "random", ...UNFLAGGED }
      ],
      misfits: []
    })
    // A direct message names the other person, and Slack leaves out of it the flags it does not set.
    expect(readItems(mixed, conversationSchema)).toEqual({
      items: [
        { id: "G0AKFJBEU", name: "mpdm-mr.banks--slactions-jackson--beforebot-1", ...UNFLAGGED, is_mpim: true, is_private: true },
        { id: "D0C0F7S8Y", ...UNFLAGGED, is_im: true, user: "U0BS9U4SV" },
        { id: "D0BSHH4AD", ...UNFLAGGED, is_im: true, user: "U0C0NS9HN" }
      ],
      misfits: []
    })
  })

  test("reads one conversation as conversations.info answers, a channel or a direct message", () => {
    expect(conversationInfoSchema.parse(CONVERSATIONS_INFO)).toEqual({ channel: { id: "C012AB3CD", name: "general", ...UNFLAGGED } })
    expect(conversationInfoSchema.parse(CONVERSATIONS_INFO_IM)).toEqual({
      channel: { id: "C012AB3CD", ...UNFLAGGED, is_im: true, user: "U27FFLNF4" }
    })
  })

  test("reads a page of history: its messages, whether more follow, and Slack's cursor for the next", () => {
    const page = historyPageSchema.parse(CONVERSATIONS_HISTORY)
    const attached = historyPageSchema.parse(CONVERSATIONS_HISTORY_ATTACHED)

    expect(envelopeSchema.parse(CONVERSATIONS_HISTORY).response_metadata).toEqual({ next_cursor: "bmV4dF90czoxNTEyMDg1ODYxMDAwNTQz" })
    expect(page.has_more).toBe(true)
    expect(readItems(page.messages, messageSchema)).toEqual({
      items: [
        { ts: "1512085950.000216", user: "U123ABC456", text: "I find you punny and would like to smell your nose letter" },
        { ts: "1512104434.000490", user: "U222BBB222", text: "What, you want to smell my shoes better?" }
      ],
      misfits: []
    })
    // What an app attaches to a message arrives after it, under the same version: of such a message only its text is read.
    expect(readItems(attached.messages, messageSchema).items[1]).toEqual({
      ts: "1512085950.218404",
      user: "U222BBB222",
      text: "Isn't this whether dreadful? <https://badpuns.example.com/puns/123>"
    })
  })

  test("reads a page of a thread: its first message with the count of its replies, then the replies", () => {
    const page = repliesPageSchema.parse(CONVERSATIONS_REPLIES)
    const reply = (ts: string, text: string): SlackMessage => ({ ts, user: "U061F7AUR", text, thread_ts: "1482960137.003543" })

    expect(page.has_more).toBe(true)
    expect(readItems(page.messages, messageSchema)).toEqual({
      items: [
        { ts: "1482960137.003543", user: "U061F7AUR", text: "island", thread_ts: "1482960137.003543", reply_count: 3 },
        reply("1483037603.017503", "one island"),
        reply("1483051909.018632", "two island"),
        reply("1483125339.020269", "three for the land")
      ],
      misfits: []
    })
  })

  test("reads a reply sent to its channel as well, and of its thread's first message when the last reply came", () => {
    expect(messageSchema.parse(BROADCAST)).toEqual({
      ts: "1673464745.620769",
      user: "U123ABC456",
      text: "broadcasting this reply",
      subtype: "thread_broadcast",
      thread_ts: "1673464730.703009"
    })
    expect(messageSchema.parse(BROADCAST.root)).toEqual({
      ts: "1673464730.703009",
      user: "U123ABC456",
      text: "This is the original message",
      thread_ts: "1673464730.703009",
      reply_count: 1,
      latest_reply: "1673464745.620769"
    })
  })

  test("reads the people of users.list a page at a time, and the one person of users.info", () => {
    const spengler = {
      id: "W012A3CDE",
      name: "spengler",
      deleted: false,
      is_bot: false,
      updated: 1502138686,
      profile: { real_name: "Egon Spengler", display_name: "spengler" }
    }
    const glinda = {
      id: "W07QCRPA4",
      name: "glinda",
      deleted: false,
      is_bot: false,
      updated: 1480527098,
      profile: { real_name: "Glinda Southgood", display_name: "Glinda the Fairly Good" }
    }

    expect(envelopeSchema.parse(USERS_LIST).response_metadata).toEqual({ next_cursor: "dXNlcjpVMEc5V0ZYTlo=" })
    expect(readItems(usersPageSchema.parse(USERS_LIST).members, userSchema)).toEqual({ items: [spengler, glinda], misfits: [] })
    expect(userInfoSchema.parse(USERS_INFO)).toEqual({ user: spengler })
  })

  test("reads the code of each failure the method pages show", () => {
    expect(FAILURES.map((reply) => envelopeSchema.parse(reply))).toEqual(FAILURES)
  })

  test("reads each value as it is written, also with a member more at every level", () => {
    expect(readAll((sample) => sample)).toEqual(SAMPLES)
    expect(readAll(grown)).toEqual(SAMPLES)
  })

  // Whatever is not named here as left out or as null, a reply has to hold: without it the reply, or its item, does not fit.
  test("takes a member left out, or null, exactly where Slack may leave it so", () => {
    expect(leniency(messageSchema, { ...MESSAGE, bot_id: BOT_POST.bot_id })).toEqual({
      ts: "needed",
      user: "left out",
      text: "left out",
      subtype: "left out",
      bot_id: "left out",
      thread_ts: "left out",
      reply_count: "left out",
      latest_reply: "left out",
      edited: "left out",
      files: "left out"
    })
    expect(leniency(userSchema, MAYA)).toEqual({
      id: "needed",
      name: "left out",
      deleted: "left out",
      is_bot: "left out",
      updated: "left out",
      profile: "left out"
    })
    expect(leniency(conversationSchema, IM)).toEqual({
      id: "needed",
      is_im: "left out",
      is_mpim: "left out",
      is_private: "left out",
      is_archived: "left out",
      is_ext_shared: "left out",
      is_pending_ext_shared: "left out",
      user: "left out"
    })
    expect(leniency(conversationSchema, CHANNEL).name).toBe("left out")
    expect(leniency(authTestSchema, AUTH)).toEqual({ url: "needed", team_id: "needed", user_id: "needed", user: "needed" })
    expect(leniency(envelopeSchema, { ok: false, error: "channel_not_found", response_metadata: {} })).toEqual({
      ok: "needed",
      error: "left out",
      response_metadata: "left out"
    })
    expect(leniency(historyPageSchema, { messages: [], has_more: false })).toEqual({ messages: "needed", has_more: "needed" })
    expect(leniency(repliesPageSchema, { messages: [], has_more: false })).toEqual({ messages: "needed", has_more: "left out" })
    expect(leniency(conversationsPageSchema, { channels: [] })).toEqual({ channels: "needed" })
    expect(leniency(usersPageSchema, { members: [] })).toEqual({ members: "needed" })
    expect(leniency(conversationInfoSchema, { channel: CHANNEL })).toEqual({ channel: "needed" })
    expect(leniency(userInfoSchema, { user: MAYA })).toEqual({ user: "needed" })
  })

  test("refuses a ts of nine digits, of five decimals or given as a number, wherever a message holds one", () => {
    const places: [string, (ts: unknown) => unknown][] = [
      ["ts", (ts) => ({ ...MESSAGE, ts })],
      ["thread_ts", (ts) => ({ ...MESSAGE, thread_ts: ts })],
      ["latest_reply", (ts) => ({ ...MESSAGE, latest_reply: ts })],
      ["edited.ts", (ts) => ({ ...MESSAGE, edited: { user: MAYA.id, ts } })]
    ]
    const misfits = (ts: unknown): unknown[] => places.map(([, put]) => misfitAt(messageSchema, put(ts)))
    const each = places.map(([path]) => path)
    // Eleven digits, seven decimals, no dot, a comma for it, and anything before or after it, a line break included.
    const otherwise = ["17334000000.123456", "1733400000.1234567", "1733400000123456", "1733400000,123456", " 1733400000.123456"]

    expect(misfits("1733400000.123456")).toEqual(each.map(() => undefined))
    expect(misfits("173340000.123456")).toEqual(each)
    expect(misfits("1733400000.12345")).toEqual(each)
    expect(misfits(1733400000.123456)).toEqual(each)
    expect([...otherwise, "1733400000.123456\n", ""].map(misfits)).toEqual([...otherwise, "", ""].map(() => each))
    expect(["1733400000.123456", "173340000.123456", "1733400000.12345"].map((ts) => tsSchema.safeParse(ts).success)).toEqual([
      true,
      false,
      false
    ])
  })

  // The time of an edit that a real payload showed, made in the second of its post: Slack writes it as a whole second, which
  // here lies before the post's own ts.
  test("takes the time of an edit as Slack writes it, a whole second", () => {
    const post = { type: "message", user: MAYA.id, text: "The ledger write moves to Monday.", ts: "1586016596.005200" }
    // As the page of the event `message` shows an edit.
    const shown = { type: "message", channel: "C123ABC456", user: "U123ABC456", text: "Hello, world!", ts: "1355517523.000005" }

    expect(messageSchema.parse({ ...post, edited: { user: MAYA.id, ts: "1586016596.000000" } })).toEqual({
      ts: "1586016596.005200",
      user: MAYA.id,
      text: "The ledger write moves to Monday.",
      edited: { user: MAYA.id, ts: "1586016596.000000" }
    })
    expect(messageSchema.parse({ ...shown, edited: { user: "U123ABC456", ts: "1355517536.000001" } }).edited).toEqual({
      user: "U123ABC456",
      ts: "1355517536.000001"
    })
  })

  test("takes a message with neither a text nor a person, its text then empty", () => {
    const bare = { type: "message", ts: "1733400000.123456" }

    expect(messageSchema.parse(bare)).toEqual({ ts: bare.ts, text: "" })
    expect(messageSchema.parse({ ...BOT_POST, text: undefined })).toEqual({ ...BOT_POST, text: "" })
    // A text that is there is kept as it is, and one that is no text does not fit.
    expect(messageSchema.parse({ ...bare, text: " " }).text).toBe(" ")
    expect([7, null, ["a text"]].map((text) => misfitAt(messageSchema, { ...bare, text }))).toEqual(["text", "text", "text"])
  })

  test("reads a flag Slack leaves out as not set: a conversation without `is_ext_shared` is not shared with another company", () => {
    const flags = ["is_im", "is_mpim", "is_private", "is_archived", "is_ext_shared", "is_pending_ext_shared"] as const
    const flagged = {
      id: CHANNEL.id,
      is_im: true,
      is_mpim: true,
      is_private: true,
      is_archived: true,
      is_ext_shared: true,
      is_pending_ext_shared: true
    }

    expect(conversationSchema.parse(flagged)).toEqual(flagged)
    expect(flags.map((flag) => conversationSchema.parse(without(flagged, flag))[flag])).toEqual(flags.map(() => false))
    expect(conversationSchema.parse(USERS_CONVERSATIONS_MIXED.channels[1]).is_ext_shared).toBe(false)
    // A flag is said or left out: null, a text and a number are taken for neither.
    expect(flags.map((flag) => [null, "true", 1].map((value) => misfitAt(conversationSchema, { ...CHANNEL, [flag]: value })))).toEqual(
      flags.map((flag) => [flag, flag, flag])
    )
  })

  test("takes the ids of people and of conversations in Slack's forms alone", () => {
    const people: [z.ZodType, (id: unknown) => unknown, string][] = [
      [messageSchema, (id) => ({ ...MESSAGE, user: id }), "user"],
      [messageSchema, (id) => ({ ...MESSAGE, edited: { ...MESSAGE.edited, user: id } }), "edited.user"],
      [conversationSchema, (id) => ({ ...IM, user: id }), "user"],
      [userSchema, (id) => ({ ...MAYA, id }), "id"],
      [authTestSchema, (id) => ({ ...AUTH, user_id: id }), "user_id"]
    ]
    const personMisfits = (id: unknown): unknown[] => people.map(([schema, put]) => misfitAt(schema, put(id)))
    const conversationMisfit = (id: unknown): unknown => misfitAt(conversationSchema, { ...CHANNEL, id })
    // `U`, or `W` in an organization, then two capitals or digits at least: Slackbot's id is one.
    const personIds = ["U12", "W012A3CDE", "USLACKBOT", "U061F7AUR"]
    const notPersonIds = ["U1", "B0123ABCD", "T12345678", "u061f7aur", "U061f7AUR", " U061F7AUR", "U061F7AUR\n", "", 12345678]
    // `C`, `D` or `G`, then eight capitals or digits at least.
    const conversationIds = ["C12345678", "D0C0F7S8Y", "G0AKFJBEU", "C0123ABCDEFGH"]
    const notConversationIds = ["C1234567", "T12345678", "U0123ABCD", "c012ab3cd", "C012ab3CD", "general", "C012AB3CD ", "", 123456789]

    expect(personIds.map(personMisfits)).toEqual(personIds.map(() => people.map(() => undefined)))
    expect(notPersonIds.map(personMisfits)).toEqual(notPersonIds.map(() => people.map(([, , path]) => path)))
    expect(conversationIds.map(conversationMisfit)).toEqual(conversationIds.map(() => undefined))
    expect(notConversationIds.map(conversationMisfit)).toEqual(notConversationIds.map(() => "id"))
    // The forms say of a text what the schemas say of it.
    expect([...personIds, "U1", "B0123ABCD"].map((id) => USER_ID.test(id))).toEqual([true, true, true, true, false, false])
    expect([...conversationIds, "C1234567", "T12345678"].map((id) => CONVERSATION_ID.test(id))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false
    ])
  })

  // A message that does not fit is one failure, and the rest of its page is read: so a page is read without its items.
  test("leaves the items of a page as they came, to be read one by one, and takes no page whose list is none", () => {
    const items = [MESSAGE, { ...MESSAGE, ts: 1733400000.123456 }, "a message", null]
    const pages: [z.ZodType, string][] = [
      [conversationsPageSchema, "channels"],
      [historyPageSchema, "messages"],
      [repliesPageSchema, "messages"],
      [usersPageSchema, "members"]
    ]

    expect(conversationsPageSchema.parse({ channels: items })).toEqual({ channels: items })
    expect(historyPageSchema.parse({ messages: items, has_more: true })).toEqual({ messages: items, has_more: true })
    expect(repliesPageSchema.parse({ messages: items })).toEqual({ messages: items })
    expect(usersPageSchema.parse({ members: items })).toEqual({ members: items })
    expect(readItems(items, messageSchema)).toEqual({
      items: [MESSAGE],
      misfits: [
        { index: 1, item: items[1], path: "ts" },
        { index: 2, item: "a message", path: "(root)" },
        { index: 3, item: null, path: "(root)" }
      ]
    })
    expect(pages.map(([schema, list]) => misfitAt(schema, { has_more: false, [list]: { [list]: items } }))).toEqual(
      pages.map(([, list]) => list)
    )
    // Only history has to say whether more follow, and it says so as a flag.
    expect(misfitAt(historyPageSchema, { messages: [], has_more: "false" })).toBe("has_more")
    expect(misfitAt(repliesPageSchema, { messages: [], has_more: "false" })).toBe("has_more")
  })

  test("reads where a list goes on, and takes a cursor that is empty, null or left out for its end", () => {
    const ends = [{ next_cursor: "" }, { next_cursor: null }, {}]

    expect(ends.map((metadata) => envelopeSchema.parse({ ok: true, response_metadata: metadata }).response_metadata)).toEqual(ends)
    expect(envelopeSchema.parse({ ok: true })).toEqual({ ok: true })
    expect(misfitAt(envelopeSchema, { ok: true, response_metadata: { next_cursor: 7 } })).toBe("response_metadata.next_cursor")
    expect(misfitAt(envelopeSchema, { ok: true, response_metadata: "dXNlcjpVMEc5V0ZYTlo=" })).toBe("response_metadata")
  })

  // Slack's words beside a code would reach whatever logs or tells a failure: none of them is read.
  test("reads of an envelope whether the reply is an answer, its code, and its cursor, and none of Slack's words beside them", () => {
    // As Slack's page on its Web API shows a reply, a failure and a warning.
    const shown = [
      { ok: true, stuff: "This is good" },
      { ok: false, error: "something_bad" },
      { ok: true, warning: "something_problematic", stuff: "Your requested information" }
    ]
    const refused = {
      ok: false,
      error: "invalid_arguments",
      response_metadata: { messages: ["[ERROR] a text written into a refusal"], warnings: ["missing_charset"] }
    }

    expect(shown.map((reply) => envelopeSchema.parse(reply))).toEqual([{ ok: true }, { ok: false, error: "something_bad" }, { ok: true }])
    expect(envelopeSchema.parse(refused)).toEqual({ ok: false, error: "invalid_arguments", response_metadata: {} })
    expect([{ error: "invalid_auth" }, { ok: "true" }].map((reply) => misfitAt(envelopeSchema, reply))).toEqual(["ok", "ok"])
    expect(misfitAt(envelopeSchema, { ok: false, error: 7 })).toBe("error")
    expect(["ok", null, [AUTH_TEST]].map((reply) => misfitAt(envelopeSchema, reply))).toEqual(["(root)", "(root)", "(root)"])
  })

  test("reads of a file its id, its name and its title, each where it is said", () => {
    // A file of a channel shared with another company, as Slack's page on such channels shows one: only its id is said.
    const unchecked = { id: "F123ABC456", mode: "file_access", file_access: "check_file_info", created: 0, timestamp: 0, user: "" }
    const plan = { id: "F0123ABCD", name: "ledger-write.pdf", title: "Ledger write plan", mimetype: "application/pdf", size: 52_000 }
    const members = ["id", "name", "title"]
    const misfits = (value: unknown): unknown[] =>
      members.map((member) => misfitAt(messageSchema, { ...MESSAGE, files: [plan, { [member]: value }] }))

    expect(messageSchema.parse({ ...MESSAGE, files: [plan, unchecked] }).files).toEqual([MESSAGE.files[0], { id: "F123ABC456" }])
    expect(messageSchema.parse({ ...MESSAGE, files: [{}] }).files).toEqual([{}])
    // A member is said as a text or left out: null is neither.
    expect([7, null].map(misfits)).toEqual([7, null].map(() => members.map((member) => `files.1.${member}`)))
    expect(misfitAt(messageSchema, { ...MESSAGE, files: [plan, "a file"] })).toBe("files.1")
    expect(misfitAt(messageSchema, { ...MESSAGE, files: plan })).toBe("files")
  })

  test("takes an edit whose editor is not said, and none without its time", () => {
    expect(messageSchema.parse({ ...MESSAGE, edited: { ts: MESSAGE.edited.ts } }).edited).toEqual({ ts: MESSAGE.edited.ts })
    expect(misfitAt(messageSchema, { ...MESSAGE, edited: { user: MAYA.id } })).toBe("edited.ts")
    expect(misfitAt(messageSchema, { ...MESSAGE, edited: true })).toBe("edited")
  })

  test("takes a count of replies that is a whole number, nought included", () => {
    expect([0, 3].map((count) => messageSchema.parse({ ...MESSAGE, reply_count: count }).reply_count)).toEqual([0, 3])
    expect([-1, 1.5, "3", null].map((count) => misfitAt(messageSchema, { ...MESSAGE, reply_count: count }))).toEqual(
      Array(4).fill("reply_count")
    )
  })

  // Slack's pages on people say that a name a person did not give "may not be present at all, may be null or may contain the
  // empty string".
  test("takes a person's display name and real name left out, null or empty", () => {
    const profiles = [{}, { display_name: null, real_name: null }, { display_name: "", real_name: "" }]

    expect(profiles.map((profile) => userSchema.parse({ ...MAYA, profile }).profile)).toEqual(profiles)
    expect(misfitAt(userSchema, { ...MAYA, profile: { display_name: 7 } })).toBe("profile.display_name")
    expect(misfitAt(userSchema, { ...MAYA, profile: { real_name: ["Maya Okafor"] } })).toBe("profile.real_name")
    expect([null, "Maya"].map((profile) => misfitAt(userSchema, { ...MAYA, profile }))).toEqual(["profile", "profile"])
  })

  test("reads when a person was last updated as whole seconds of ten digits at most", () => {
    const misfit = (updated: unknown): string | undefined => misfitAt(userSchema, { ...MAYA, updated })
    // Slackbot, as Slack's guide to paging shows it: updated at nought, and with no display name.
    const slackbot = {
      id: "USLACKBOT",
      team_id: "T0123ABC456",
      name: "slackbot",
      deleted: false,
      color: "757575",
      real_name: "slackbot",
      tz: null,
      tz_label: "Pacific Daylight Time",
      tz_offset: -25200,
      profile: {
        first_name: "slackbot",
        last_name: "",
        image_24: "https://a.slack-edge.com...png",
        image_32: "https://a.slack-edge.com...png",
        image_48: "https://a.slack-edge.com...png",
        image_72: "https://a.slack-edge.com...png",
        image_192: "https://a.slack-edge.com...png",
        image_512: "https://a.slack-edge.com...png",
        avatar_hash: "sv1444671949",
        always_active: true,
        real_name: "slackbot",
        real_name_normalized: "slackbot",
        fields: null
      },
      is_admin: false,
      is_owner: false,
      is_primary_owner: false,
      is_restricted: false,
      is_ultra_restricted: false,
      is_bot: false,
      updated: 0
    }

    expect([0, 1502138686, 9_999_999_999].map(misfit)).toEqual([undefined, undefined, undefined])
    expect([10_000_000_000, -1, 1502138686.5, "1502138686", null].map(misfit)).toEqual(Array(5).fill("updated"))
    expect(userSchema.parse(slackbot)).toEqual({
      id: "USLACKBOT",
      name: "slackbot",
      deleted: false,
      is_bot: false,
      updated: 0,
      profile: { real_name: "slackbot" }
    })
  })

  test("refuses what is no name, no mark and no word where a reply reads one", () => {
    const wrong: [z.ZodType, object, string][] = [
      [messageSchema, { ...MESSAGE, subtype: 7 }, "subtype"],
      [messageSchema, { ...BOT_POST, bot_id: true }, "bot_id"],
      [conversationSchema, { ...CHANNEL, name: 7 }, "name"],
      [userSchema, { ...MAYA, name: null }, "name"],
      [userSchema, { ...MAYA, deleted: "no" }, "deleted"],
      [userSchema, { ...MAYA, is_bot: 0 }, "is_bot"],
      [authTestSchema, { ...AUTH, url: 7 }, "url"],
      [authTestSchema, { ...AUTH, team_id: "" }, "team_id"],
      [authTestSchema, { ...AUTH, user: 7 }, "user"],
      [conversationInfoSchema, { channel: { ...CHANNEL, id: "general" } }, "channel.id"],
      [userInfoSchema, { user: { ...MAYA, id: "B0123ABCD" } }, "user.id"]
    ]

    expect(wrong.map(([schema, value]) => misfitAt(schema, value))).toEqual(wrong.map(([, , path]) => path))
  })
})
