import { KurokoError } from "../../platform/errors"
import type { RateProfile } from "../../platform/http"
import type { RecordedExchange } from "../recordedHttp"

/** A text of the throwaway account, such as its login, and the made-up text a recording holds in its place. */
export interface Replacement {
  from: string
  to: string
}

/** How an exchange with a source is written down. */
export interface RecordingRules {
  /** The response headers a recording keeps, in lower case; every other header is dropped. */
  keptHeaders: ReadonlySet<string>
  replacements: readonly Replacement[]
  /** The origin the source was asked at and the source's own, which is written in its place; none when the source itself was asked. */
  address?: { asked: string; own: string }
  /** The account's secrets: an exchange that holds one is never written down. */
  secrets: readonly string[]
}

/** A request as a recording holds it: no header of it is kept, so a credential sent as one cannot reach a file. */
export type RecordedRequest = RecordedExchange["request"]

/** Thrown for an exchange that may not be written down as it is. Its message names what was found, never the text itself. */
export class RecordingRefusedError extends KurokoError {}

// What every recording keeps of a response's headers: how it is read, when it was sent, and what a connector pages, waits or asks again by.
const ALWAYS_KEPT = ["content-type", "date", "etag", "last-modified", "link", "location", "retry-after"]
// The parameters an address carries a credential in.
const KEY_PARAMETERS: ReadonlySet<string> = new Set(["token", "key", "access_token"])

/** The response headers a recording of a source keeps: the fixed ones, those its rate profile names, and `more`. */
export function keptHeaders(profile: RateProfile | null, more: readonly string[] = []): ReadonlySet<string> {
  const budgets = profile?.budgets.flatMap(({ remainingHeader, resetHeader }) => [remainingHeader, resetHeader]) ?? []
  // A budget whose source sends no reset names none, and neither does a profile whose budgets have fixed names.
  const named = [...budgets, profile?.resourceHeader ?? null].filter((name) => name !== null)
  return new Set([...ALWAYS_KEPT, ...named, ...more].map((name) => name.toLowerCase()))
}

/** A request as it is written down and looked up: with the source's own address where a stand-in was asked. */
export function recordedRequest(asked: { method: string; url: string; body: string }, rules: RecordingRules): RecordedRequest {
  const address = new URL(readdressed(asked.url, rules))
  const body = readdressed(asked.body, rules)
  const said = [address.href, body]
  const replaced = rules.replacements.map(({ from }) => from)
  const madeUp = rules.replacements.map(({ to }) => to)
  if ([...address.searchParams.keys()].some((name) => KEY_PARAMETERS.has(name.toLowerCase()))) {
    throw new RecordingRefusedError("a request carries a credential in its address")
  }
  if (holdsAny(said, rules.secrets)) throw new RecordingRefusedError("a request holds the credential outside its headers")
  if (holdsAny(said, replaced)) {
    throw new RecordingRefusedError("a request names a text the recording replaces, so its recording could not be played back")
  }
  // The connector took it from a response as it was written down: the source would be asked for what is not the account's.
  if (holdsAny(said, madeUp)) {
    throw new RecordingRefusedError("a request names a made-up text of the recording, which the source was not asked for")
  }
  return { method: asked.method.toUpperCase(), url: address.href, ...(body === "" ? {} : { body }) }
}

/** A response as it is written down: the kept headers alone, and the throwaway account's texts replaced in them and in the body. */
export function recordedResponse(
  answered: { status: number; headers: Headers; body: string },
  rules: RecordingRules
): RecordedExchange["response"] {
  // Headers gives each name in lower case, which is how the rules name the ones to keep.
  const kept = [...answered.headers].filter(([name]) => rules.keptHeaders.has(name))
  const headers = Object.fromEntries(kept.map(([name, value]) => [name, written(value, rules)]))
  const body = written(answered.body, rules)
  // Looked for in what is kept alone: a secret in a header that is dropped reaches no file.
  if (holdsAny([...Object.values(headers), body], rules.secrets)) throw new RecordingRefusedError("a response holds the credential")
  return { status: answered.status, ...(kept.length === 0 ? {} : { headers }), ...(body === "" ? {} : { body }) }
}

/** A text with the source's own address wherever it names the stand-in that was asked in its place. */
function readdressed(text: string, { address }: RecordingRules): string {
  return address === undefined ? text : text.replaceAll(address.asked, () => address.own)
}

/** A text of a response as it is written down: the source's own address for a stand-in's, and the made-up texts for the account's. */
function written(text: string, rules: RecordingRules): string {
  // The longest text first: an address that begins with its login is written as the address, whatever order the two came in.
  const longestFirst = rules.replacements.toSorted((a, b) => b.from.length - a.from.length)
  return longestFirst.reduce((replaced, { from, to }) => replaced.replaceAll(from, () => to), readdressed(text, rules))
}

/** Whether any of the texts holds one of the samples; an empty sample is in none. */
function holdsAny(texts: readonly string[], samples: readonly string[]): boolean {
  return samples.some((sample) => sample !== "" && texts.some((text) => text.includes(sample)))
}
