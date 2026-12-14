import { KurokoError } from "../../platform/errors"
import { readBody } from "../transport"
import type { SlackClient } from "./client"
import { personName, type Place } from "./mapping"
import { userInfoSchema } from "./schemas"
import type { Names } from "./text"

// A person Slack has no record of, or shows to nobody the token acts for, has no name here: that is no failure of the read.
const NO_SUCH_PERSON = { user_not_found: "answer", user_not_visible: "answer" } as const

/** The names one walk meets: each person's is asked of Slack once a walk, before a message's text is made from it. */
export interface ReadNames extends Names {
  /**
   * Asks Slack, one request after another, for each person of `ids` this walk has not asked for yet, and answers true; with
   * `mayStop`, asks none and answers false where the last of those requests would wait for the pace.
   */
  prepare(ids: readonly string[], mayStop?: boolean): Promise<boolean>
  /** Every person's name asked so far, those the walk asked in its earlier runs among them. */
  held(): Record<string, string | null>
}

/** A person's name as the people's read gives it, by one `users.info` its caller counts in its pace; null for one Slack does not show. */
export async function askName(client: SlackClient, id: string, signal: AbortSignal): Promise<string | null> {
  const { reply, body } = await client.get("users.info", { user: id }, NO_SUCH_PERSON, signal)
  return body.ok ? personName(readBody(reply, userInfoSchema).user) : null
}

/**
 * The names of one walk of the conversation `place`, from those its earlier runs asked (`known`): a person's by `users.info`, and a
 * conversation's only for the place itself. `countRequest` counts each request in the read's pace as it goes, and `wouldWait(n)`
 * says whether the last of n more would wait.
 */
export function createNames(
  client: SlackClient,
  place: Place,
  signal: AbortSignal,
  countRequest: () => void,
  wouldWait: (more: number) => boolean,
  known: Readonly<Record<string, string | null>> = {}
): ReadNames {
  const asked = new Map(Object.entries(known))
  return {
    async prepare(ids, mayStop = false) {
      const unasked = [...new Set(ids)].filter((id) => !asked.has(id))
      if (mayStop && unasked.length > 0 && wouldWait(unasked.length)) return false
      for (const id of unasked) {
        countRequest()
        asked.set(id, await askName(client, id, signal))
      }
      return true
    },
    held: () => Object.fromEntries(asked),
    user(id) {
      const name = asked.get(id)
      // A text written without a name its read could not ask for would keep that text under the version's name for good.
      if (name === undefined) throw new KurokoError("a person's name was asked for before the read asked Slack for it")
      return name
    },
    conversation: (id) => (id === place.id ? place.name : null)
  }
}
