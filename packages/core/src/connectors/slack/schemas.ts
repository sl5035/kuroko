import { z } from "zod"

// What Slack's Web API sends. A reply is read with `z.object`, never `z.strictObject`: a member it gains is the API growing.

/** A Slack time as Slack writes it: ten digits, a dot, six digits. Compared as text, never as a number. */
export const tsSchema = z.string().regex(/^\d{10}\.\d{6}$/)

/** A person's id: `U`, or `W` in an Enterprise organization, then capitals and digits. */
export const USER_ID = /^[UW][A-Z0-9]{2,}$/
/** A conversation's id, whatever its kind: `C`, `D` or `G`, then capitals and digits. */
export const CONVERSATION_ID = /^[CDG][A-Z0-9]{8,}$/
const userIdSchema = z.string().regex(USER_ID)
const conversationIdSchema = z.string().regex(CONVERSATION_ID)

/** What every reply holds: whether it is an answer, the code of the failure when it is not, and the cursor of a list's next page. */
export const envelopeSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  // Slack's guide to paging ends a list with a cursor that is empty, null or left out.
  response_metadata: z.object({ next_cursor: z.string().nullish() }).optional()
})

/** What `auth.test` answers: the workspace's address, and who the token acts as. */
export const authTestSchema = z.object({
  url: z.string(),
  team_id: z.string().min(1),
  user_id: userIdSchema,
  user: z.string()
})

// Slack leaves out of a conversation the flags it does not set, as it does `is_ext_shared` of a direct message.
const flagSchema = z.boolean().default(false)

/** A channel, public or private, or a direct message: with one other person (`is_im`, who is `user`) or with several (`is_mpim`). */
export const conversationSchema = z.object({
  id: conversationIdSchema,
  name: z.string().optional(),
  is_im: flagSchema,
  is_mpim: flagSchema,
  is_private: flagSchema,
  is_archived: flagSchema,
  /** Shared with another company. */
  is_ext_shared: flagSchema,
  /** To be shared with another company once someone approves it. */
  is_pending_ext_shared: flagSchema,
  user: userIdSchema.optional()
})
export type SlackConversation = z.output<typeof conversationSchema>

/** What `conversations.info` answers. */
export const conversationInfoSchema = z.object({ channel: conversationSchema })

// A page's items are read one by one with `readItems`: one that does not fit is no failure of its page.

/** A page of `users.conversations`: the conversations the token's user is in. */
export const conversationsPageSchema = z.object({ channels: z.array(z.unknown()) })
/** A page of `conversations.history`: first messages, newest first, and `has_more`, which alone says whether more follow. */
export const historyPageSchema = z.object({ messages: z.array(z.unknown()), has_more: z.boolean() })
/** A page of `conversations.replies`: a thread's first message, then its replies, oldest first. */
export const repliesPageSchema = z.object({ messages: z.array(z.unknown()), has_more: z.boolean().optional() })
/** A page of `users.list`: the workspace's people. */
export const usersPageSchema = z.object({ members: z.array(z.unknown()) })

const fileSchema = z.object({ id: z.string().optional(), name: z.string().optional(), title: z.string().optional() })

/** A message of history or of a thread: one that comes without a text, as a bot's may, has an empty one. */
export const messageSchema = z.object({
  ts: tsSchema,
  user: userIdSchema.optional(),
  text: z.string().default(""),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  /** The ts of its thread's first message: its own for that first message, once the thread has a reply. */
  thread_ts: tsSchema.optional(),
  reply_count: z.int().nonnegative().optional(),
  latest_reply: tsSchema.optional(),
  /** Who last edited it, and when: a whole second, which for an edit in the second of the post lies before `ts`. */
  edited: z.object({ user: userIdSchema.optional(), ts: tsSchema }).optional(),
  files: z.array(fileSchema).optional()
})
export type SlackMessage = z.output<typeof messageSchema>

/** A person of the workspace: Slack's pages on people say that a name they did not give may be left out, null or empty. */
export const userSchema = z.object({
  id: userIdSchema,
  name: z.string().optional(),
  deleted: z.boolean().optional(),
  is_bot: z.boolean().optional(),
  // In seconds. A person's version is this number written in ten digits, so that the versions sort as the times do.
  updated: z.int().min(0).max(9_999_999_999).optional(),
  profile: z.object({ display_name: z.string().nullish(), real_name: z.string().nullish() }).optional()
})
export type SlackUser = z.output<typeof userSchema>

/** What `users.info` answers. */
export const userInfoSchema = z.object({ user: userSchema })
