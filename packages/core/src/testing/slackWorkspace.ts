// Tallybrook, a made-up company's Slack workspace, small enough to read whole: what a stand-in answers Slack's Web API from.
// Nothing in it is anybody's: the people and every id are invented, its links lead nowhere, and no request goes to its address.

/** A member of the made-up workspace, as Slack's list of people describes one. */
export interface SlackWorkspaceUser {
  id: string
  /** The handle, which Slack calls `name`. */
  name: string
  realName: string
  displayName: string | null
  bot: boolean
  /** Deactivated: Slack still lists such a person. */
  deleted: boolean
  /** When the profile last changed, in whole seconds since 1970, as Slack tells it. */
  updated: number
}

/** A conversation of the made-up workspace: a channel, or a direct message between two people or among several. */
export interface SlackWorkspaceConversation {
  id: string
  /** A channel's name, without its `#`; null for a direct message between two people. */
  name: string | null
  kind: "public" | "private" | "im" | "mpim"
  /** The person on the other side of a direct message between two. */
  otherUser?: string
  archived: boolean
  /** Shared with another company. */
  extShared?: boolean
  /** When a public channel was made private; it is public before. */
  madePrivateAt?: string
}

/** A message of the made-up workspace as it was posted, with what became of it afterwards. */
export interface SlackWorkspaceMessage {
  conversation: string
  ts: string
  user: string
  /** The text as it was posted, in Slack's markup: its edits say what it became. */
  text: string
  /** The ts of its thread's first message, for a reply; a reply also sent to the channel says so. */
  threadTs?: string
  broadcast?: boolean
  subtype?: string
  /** Posted by a bot, as the bot's own user. */
  bot?: boolean
  files?: { id: string; name: string; title: string | null }[]
  /** Each edit, oldest first: when it was made, to the millisecond, and the text after it; Slack shows its whole second. */
  edits?: { at: string; text: string }[]
  /** When it was deleted: a first message with live replies then shows as Slack's placeholder. */
  deletedAt?: string
}

/** A Slack workspace as plain data, which a stand-in answers from as it stands at a given moment. */
export interface SlackWorkspace {
  /** The workspace's own address: only a link's text holds it. */
  url: string
  teamId: string
  /** The user the token is of, and the scopes it was granted. */
  self: string
  scopes: readonly string[]
  users: readonly SlackWorkspaceUser[]
  conversations: readonly SlackWorkspaceConversation[]
  messages: readonly SlackWorkspaceMessage[]
}

/** A Slack ts: a moment's whole seconds, written to the second, a dot and six digits more. */
function ts(moment: string, digits: string): string {
  return `${Date.parse(moment) / 1_000}.${digits}`
}

/** A person of the workspace, neither a bot nor deactivated, whose profile last changed at `changed`. */
function person(id: string, name: string, realName: string, displayName: string | null, changed: string): SlackWorkspaceUser {
  return { id, name, realName, displayName, bot: false, deleted: false, updated: Date.parse(changed) / 1_000 }
}

/** A message posted in a conversation, which nothing became of afterwards unless `rest` says so. */
function message(
  conversation: SlackWorkspaceConversation,
  posted: string,
  author: SlackWorkspaceUser,
  text: string,
  rest: Partial<SlackWorkspaceMessage> = {}
): SlackWorkspaceMessage {
  return { conversation: conversation.id, ts: posted, user: author.id, text, ...rest }
}

/** A reply in the thread of `first`, which nothing became of afterwards unless `rest` says so. */
function reply(
  first: SlackWorkspaceMessage,
  posted: string,
  author: SlackWorkspaceUser,
  text: string,
  rest: Partial<SlackWorkspaceMessage> = {}
): SlackWorkspaceMessage {
  return { conversation: first.conversation, ts: posted, user: author.id, text, threadTs: first.ts, ...rest }
}

const MAYA = person("U0123ABCD", "mokafor", "Maya Okafor", "Maya", "2026-09-15T08:00:00Z")
// The one profile changed between the two moments a recorded file reads at, so only the later reading of the people brings it.
const JONAS = person("U0789IJKL", "jlinde", "Jonas Linde", "Jonas at cinder-wharf", "2026-10-09T18:00:00Z")
const THEO = person("W0456EFGH", "tbrandt", "Theo Brandt", null, "2026-09-15T08:05:00Z")
const TALLYBOT: SlackWorkspaceUser = { ...person("U0246MNOP", "tallybot", "Tallybot", null, "2026-09-15T08:10:00Z"), bot: true }

const GENERAL: SlackWorkspaceConversation = { id: "C0456EFGH", name: "general", kind: "public", archived: false }
const CINDER_WHARF: SlackWorkspaceConversation = { id: "C0123ABCD", name: "cinder-wharf", kind: "private", archived: false }
const WITH_JONAS: SlackWorkspaceConversation = { id: "D0123ABCD", name: null, kind: "im", otherUser: JONAS.id, archived: false }
const QUAYSIDE: SlackWorkspaceConversation = { id: "C0789IJKL", name: "quayside-shared", kind: "public", archived: false, extShared: true }

const FLOOR_PLAN = message(
  CINDER_WHARF,
  ts("2026-10-05T09:12:30Z", "481207"),
  MAYA,
  `cinder-wharf wants the floor plan by Friday. <@${THEO.id}>, can you take it?`
)
// Deleted while a reply lives on, so Slack shows its placeholder in its place.
const REVIEW_MOVED = message(CINDER_WHARF, ts("2026-10-07T11:40:02Z", "008411"), THEO, "Moving the review to Thursday.", {
  deletedAt: "2026-10-08T08:15:00.000Z"
})
const BUILD_DEPLOYED = message(CINDER_WHARF, ts("2026-10-08T16:30:00Z", "120000"), TALLYBOT, "Build 4410 deployed to staging.", {
  bot: true
})
const REVIEW_TIME = message(CINDER_WHARF, ts("2026-10-08T17:05:44Z", "310000"), MAYA, "The review is on Thursday at 10.", {
  edits: [{ at: "2026-10-08T17:15:02.500Z", text: `The review is on Thursday at 11, in <#${GENERAL.id}|general>.` }]
})

/** The made-up workspace itself: its people, its conversations, and every message posted in them. */
export const SLACK_WORKSPACE: SlackWorkspace = {
  url: "https://tallybrook.slack.com/",
  teamId: "T0123ABCD",
  self: MAYA.id,
  scopes: [
    "channels:history",
    "groups:history",
    "channels:read",
    "groups:read",
    "users:read",
    "im:history",
    "mpim:history",
    "im:read",
    "mpim:read"
  ],
  users: [MAYA, JONAS, THEO, TALLYBOT],
  conversations: [GENERAL, CINDER_WHARF, WITH_JONAS, QUAYSIDE],
  messages: [
    message(GENERAL, ts("2026-09-28T09:00:12Z", "000100"), MAYA, `Welcome to Tallybrook, <@${JONAS.id}>!`),
    message(GENERAL, ts("2026-09-28T09:03:40Z", "220000"), JONAS, "Thanks, glad to be here."),
    FLOOR_PLAN,
    // Corrected inside the second it was posted in: Slack shows the edit's whole second, which comes before the post's own ts.
    reply(FLOOR_PLAN, ts("2026-10-05T09:20:11Z", "104882"), THEO, "On it, the draft is <https://drive.tallybrook.test/plan-6|plan 6>.", {
      edits: [{ at: "2026-10-05T09:20:11.900Z", text: "On it, the draft is <https://drive.tallybrook.test/plan-7|plan 7>." }]
    }),
    reply(FLOOR_PLAN, ts("2026-10-05T09:25:00Z", "000300"), JONAS, "Wrong thread, sorry.", { deletedAt: "2026-10-05T09:25:40.000Z" }),
    // Posted 2,000 ms before the earlier moment a recorded file reads at: Slack counts it then, though the reading leaves it unread.
    reply(FLOOR_PLAN, ts("2026-10-09T08:59:58Z", "000000"), JONAS, "The client signed plan 7 off."),
    message(CINDER_WHARF, ts("2026-10-06T14:03:51Z", "672310"), JONAS, "The second draft for cinder-wharf, with the stairs moved.", {
      subtype: "file_share",
      files: [{ id: "F0123ABCD", name: "floor-plan-2.pdf", title: "Floor plan for cinder-wharf, second draft" }]
    }),
    REVIEW_MOVED,
    reply(REVIEW_MOVED, ts("2026-10-07T11:42:19Z", "551000"), MAYA, "Thursday works."),
    BUILD_DEPLOYED,
    reply(BUILD_DEPLOYED, ts("2026-10-08T16:41:07Z", "903114"), JONAS, "Checked: the floor plan renders."),
    REVIEW_TIME,
    reply(REVIEW_TIME, ts("2026-10-09T15:22:10Z", "703114"), THEO, "I will bring the printed plan."),
    message(CINDER_WHARF, ts("2026-10-10T08:47:33Z", "091552"), JONAS, "<!here> the call with the client moved to 15:00."),
    message(WITH_JONAS, ts("2026-10-07T18:22:05Z", "400200"), JONAS, "Can you look at my notes before the review?"),
    message(QUAYSIDE, ts("2026-10-02T10:00:00Z", "500000"), MAYA, "Welcome to the shared channel, Quayside team.")
  ]
}
