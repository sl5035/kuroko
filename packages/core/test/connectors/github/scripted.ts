import { ConnectorError, SchemaDriftError } from "../../../src/connectors/errors"
import { createClient, GITHUB_HOSTS, GITHUB_RATE_PROFILE, type Client, type ClientOptions } from "../../../src/connectors/github/client"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"

// What a test that asks GitHub stands on: the replies it plays back, the platform that plays them, and a client on that platform.

/** GitHub's own address. */
export const API = "https://api.github.com"
/** The address of a stand-in for GitHub on this Mac, as the setting that puts one in GitHub's place holds it. */
export const STAND_IN = "http://localhost:4010"
/** Where the clock of every test stands: after everything the made-up repository holds. */
export const NOW = Date.parse("2026-10-10T10:00:00.000Z")
/** Of no vendor's form, so that no secret scan takes it for a token. */
export const TOKEN = "made-up-token"
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal

/** A reply whose body is JSON. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers, body: JSON.stringify(body) }
}

/** A GET of a path and the reply played back for it, at GitHub's own address unless `base` names another. */
export function get(path: string, response: RecordedResponse, base = API): RecordedExchange {
  return { request: { method: "GET", url: `${base}${path}` }, response }
}

/**
 * A platform whose clock stands at NOW and whose HTTP double plays `recordings` back. GitHub's host is allowed with its
 * profile, as a core allows it; with `endpoint`, the host of that address is, in its place.
 */
export function platformOn(recordings: RecordedExchange[], endpoint?: string): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: GITHUB_HOSTS, rateProfile: GITHUB_RATE_PROFILE }, endpoint)
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** A client on a platform's seams that holds the made-up token, unless `rest` says otherwise. */
export function clientOf({ http, clock }: TestPlatform, rest: Partial<ClientOptions> = {}): Client {
  return createClient({ http, clock, token: () => Promise.resolve(TOKEN), ...rest })
}

/** What a promise rejects with, or undefined when it resolves. */
export function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A failure in a word: a typed error's code, with where a reply did not fit. Anything else stays as it is, for a comparison to show. */
export function wordOf(failure: unknown): unknown {
  if (failure instanceof SchemaDriftError) return `${failure.code} at ${failure.path}`
  return failure instanceof ConnectorError ? failure.code : failure
}

/** Gives the code under test its turns with no time passing: it runs on until it waits for a reply or for the clock. */
export async function turns(platform: TestPlatform): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await platform.clock.turn()
}

/** The path and query of each request made so far, in the order they were made. */
export function askedOf(platform: TestPlatform): string[] {
  return platform.http.requests.map(({ url }) => {
    const { pathname, search } = new URL(url)
    return `${pathname}${search}`
  })
}
