import { KurokoError } from "../../platform/errors"
import { readBody } from "../transport"
import type { SlackClient } from "./client"
import { personName, type Place } from "./mapping"
import { userInfoSchema } from "./schemas"
import type { Names } from "./text"

// A person Slack has no record of, or shows to nobody the token acts for, has no name here: that is no failure of the read.
const NO_SUCH_PERSON = { user_not_found: "answer", user_not_visible: "answer" } as const

/** The names one read meets: each person's is asked of Slack once a read, before a message's text is made from it. */
export interface ReadNames extends Names {
  /** Asks Slack, one request after another, for each person of `ids` this read has not asked for yet. */
  prepare(ids: readonly string[]): Promise<void>
}

/** A person's name as the people's read gives it, by one `users.info` its caller counts in its pace; null for one Slack does not show. */
export async function askName(client: SlackClient, id: string, signal: AbortSignal): Promise<string | null> {
  const { reply, body } = await client.get("users.info", { user: id }, NO_SUCH_PERSON, signal)
  return body.ok ? personName(readBody(reply, userInfoSchema).user) : null
}

/**
 * The names of one read of the conversation `place`: a person's by `users.info`, and a conversation's only for the place
 * itself. `countRequest` is called as each request goes, so that the read keeps it in its pace.
 */
export function createNames(client: SlackClient, place: Place, signal: AbortSignal, countRequest: () => void): ReadNames {
  const asked = new Map<string, string | null>()
  return {
    async prepare(ids) {
      for (const id of ids) {
        if (asked.has(id)) continue
        countRequest()
        asked.set(id, await askName(client, id, signal))
      }
    },
    user(id) {
      const name = asked.get(id)
      // A text written without a name its read could not ask for would keep that text under the version's name for good.
      if (name === undefined) throw new KurokoError("a person's name was asked for before the read asked Slack for it")
      return name
    },
    conversation: (id) => (id === place.id ? place.name : null)
  }
}
