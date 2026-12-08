import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { Logger } from "../../platform/logger"
import type { Connector } from "../contract"
import { StreamGoneError } from "../errors"
import { checkCredential } from "./check"
import { conversationPace, createSlackClient } from "./client"
import { syncConversation } from "./conversation"
import { PAGE_SIZE } from "./cursor"
import { SOURCE } from "./mapping"
import { syncPeople } from "./people"
import { CONVERSATION_ID } from "./schemas"

/** The name of the one stream that is no conversation's: the people of the workspace. */
export const PEOPLE = "people"

export interface SlackConnectorOptions {
  http: Http
  clock: Clock
  logger: Logger
  /** The account's user token, which starts `xoxp-`. It is asked for before each request, and what this rejects with is passed on. */
  userToken(): Promise<string>
  /** The conversations to read, each by Slack's id. */
  conversations: readonly string[]
  /** Nothing older than this is read, and nothing older than 90 days before the walk that reads it whatever it says. */
  since: string | null
  /** Whether direct messages and group direct messages may be offered and read. */
  directMessages: boolean
  /** What a page holds: messages of history or of a thread, or the workspace's people; 200 when omitted. */
  pageSize?: number
  /** Where requests go in place of Slack's own address. */
  baseUrl?: string
}

/** An account's own options. `pageSize` is for a recording too small to fill a page: no user sets it and no panel offers it. */
export const slackOptionsSchema = z.strictObject({
  directMessages: z.boolean().optional(),
  pageSize: z.int().min(1).max(PAGE_SIZE).optional()
})

/** Builds the connector to Slack's Web API for one account: one user token, and the conversations it chose. */
export function createSlackConnector(options: SlackConnectorOptions): Connector {
  const { clock, logger, since, directMessages, pageSize } = options
  const client = createSlackClient(options)
  // Only an id of Slack's form names a stream, so no other text reaches an address.
  const conversations = options.conversations.filter((id) => CONVERSATION_ID.test(id))
  // Until a conversation is chosen nothing is read, the people included: what an account reads is its user's to choose.
  const streams = conversations.length === 0 ? [] : [PEOPLE, ...conversations]
  // All of them may walk at once: each keeps to its share, so that together they stay within Slack's tier.
  const pace = conversationPace(conversations.length)

  return {
    source: SOURCE,
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 120 },
    check: (signal) => checkCredential(client, { directMessages }, signal),
    streams: () => Promise.resolve([...streams]),
    // A stream's name is read inside the read: one that is none of the account's then rejects, and nothing throws at the call.
    async *sync(stream, cursor, window, signal) {
      if (!streams.includes(stream)) throw new StreamGoneError()
      if (stream === PEOPLE) yield* syncPeople({ client, clock, pageSize }, cursor, window, signal)
      else yield* syncConversation({ client, clock, logger, since, directMessages, pace, pageSize }, stream, cursor, window, signal)
    }
  }
}
