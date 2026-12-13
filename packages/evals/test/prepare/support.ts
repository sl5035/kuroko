import { withCore, type StartCoreOptions } from "@kuroko/core"
import type { ReplyStep, ScriptedLlm } from "@kuroko/core/testing"
import { homeFiles, type Linking } from "../../src/prepare/homes"
import { only } from "../support"

type Sent = ScriptedLlm["extractRequests"][number]

// The line of the small workspace's webhook thread that settles the cap: the one decision the stand-in reads, on a question that
// names no topic yet.
const DECISION = "Decision: cap webhook retries at 3"

/** A reply of the extraction model that finds the cap's decision in a unit that holds it, and nothing anywhere else. */
export function decidingTheCap(request: Sent): ReplyStep[] {
  const found = new RegExp(`^\\[(\\d+)\\] [^|]* \\| [^|]* \\| .*${DECISION}`, "m").exec(request.messages[0]?.text ?? "")
  if (found?.[1] === undefined) return [JSON.stringify({ claims: [] })]
  const empty = { basis: "", person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
  const claim = { line: Number(found[1]), quote: DECISION, speech_act: "decides", subject: "new", predicate: "decision", value: DECISION }
  return [JSON.stringify({ claims: [{ ...claim, new_topic: "What is the webhook retry cap?", ...empty }] })]
}

/** The sentence a reading for search lists for the excerpt that settles the cap. */
export const CAP_SETTLED = "Webhook retries are capped at 3."
// What a reading is said to use: enough for the catalog to price it.
const USED = { inputTokens: 900, outputTokens: 30 }

/** A reading for search that finds the cap settled in the excerpt that holds its decision, and nothing anywhere else. */
export function settlingTheCap(request: Sent): ReplyStep[] {
  const settles = (request.messages[0]?.text ?? "").includes(DECISION)
  const statements = settles ? [{ says: CAP_SETTLED, answers: "How many times is a failed webhook retried?" }] : []
  return [JSON.stringify({ statements }), { end: USED }]
}

/**
 * Puts every unit of each of a workspace's prepared homes to the extraction model of a core of test doubles, as prepare no longer
 * does, so that a command that measures the claims read from text or shows their records has them.
 */
export async function readForFacts(
  homes: string,
  workspace: string,
  linkings: readonly Linking[],
  core: Pick<StartCoreOptions, "platform" | "adapters">
): Promise<void> {
  for (const linking of linkings) {
    const home = homeFiles(homes, workspace, linking).home
    await withCore({ home, client: "test", devMethods: true, topicsByMeaning: linking === "on", ...core }, async (client) => {
      await client.call("secrets.set", { name: "openai.apiKey", value: "made-up-key-of-the-reading-for-facts" })
      const accountId = only((await client.call("sources.list", {})).accounts.filter(({ source }) => source === "fixture")).accountId
      for (const unit of (await client.call("dev.listUnits", { accountId })).units)
        await client.call("dev.extractUnit", { accountId, ...unit })
    })
  }
}
