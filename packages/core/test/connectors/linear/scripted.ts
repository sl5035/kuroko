import { z } from "zod"
import {
  createLinearClient,
  LINEAR_HOSTS,
  LINEAR_RATE_PROFILE,
  type LinearClient,
  type LinearClientOptions
} from "../../../src/connectors/linear/client"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { IssueNode } from "../../../src/connectors/linear/schemas"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"
import type { Named, State } from "./nodes"

/** Where the clock of every test stands. */
export const NOW = Date.parse("2026-12-06T12:00:00.000Z")
export const HOUR_MS = 3_600_000
const GRAPHQL = "https://api.linear.app/graphql"
/** The address of a stand-in for Linear on this Mac, as the setting that puts one in Linear's place holds it. */
export const STAND_IN = "http://localhost:4010"
/** Of no vendor's form, so that no secret scan takes it for a key. */
const KEY = "made-up-key"
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal
/** What Linear gives a key in an hour: requests, and complexity points. */
const WHOLE = { requests: 2_500, complexity: 3_000_000 }

// What every request of the connector holds: a query's whole text, and its variables.
const SENT_SCHEMA = z.object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })

/**
 * A platform whose clock stands at NOW and whose HTTP double answers each request to `url` with the next of `replies`.
 * Linear's host is allowed with its profile, as a core allows it; with `endpoint`, the host of that address is, in its place.
 */
export function platformOn(
  replies: RecordedResponse[],
  endpoint?: string,
  url = endpoint === undefined ? GRAPHQL : `${STAND_IN}/graphql`
): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: LINEAR_HOSTS, rateProfile: LINEAR_RATE_PROFILE }, endpoint)
  const recordings = replies.map((response) => ({ request: { method: "POST", url }, response }))
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** A client on a platform's seams that holds the made-up key, unless `rest` says otherwise. */
export function clientOf({ http, clock, logger }: TestPlatform, rest: Partial<LinearClientOptions> = {}): LinearClient {
  return createLinearClient({ http, clock, logger, apiKey: () => Promise.resolve(KEY), ...rest })
}

/** What a promise rejects with, or undefined when it resolves. */
export function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** A reply whose body is JSON. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers, body: JSON.stringify(body) }
}

/** The reply that answers a query with `data`. */
export function answered(data: unknown, headers: Record<string, string> = {}): RecordedResponse {
  return json(200, { data }, headers)
}

/** What `IssueHistory` answers for an issue: a further page of its history. */
export function further(id: string, history: IssueNode["history"]): RecordedResponse {
  return answered({ issues: { nodes: [{ id, history }] } })
}

/** What `UserNames` answers: these people, in a list that ends there unless `more`. */
export function userNames(nodes: Named[], more = false): RecordedResponse {
  return answered({ users: { nodes, pageInfo: { hasNextPage: more } } })
}

/** What `StateNames` answers: these states, in a list that ends there unless `more`. */
export function stateNames(nodes: State[], more = false): RecordedResponse {
  return answered({ workflowStates: { nodes, pageInfo: { hasNextPage: more } } })
}

/**
 * The headers a reply tells Linear's two budgets by: what is left of each (all of it, unless `left` says less), its reset an
 * hour after the reply, and its size in the reply's own words: what Linear gives a key unless `sizes` says another, none for null.
 */
export function budgets(
  left: Partial<typeof WHOLE> = {},
  sizes: Partial<Record<keyof typeof WHOLE, string>> | null = {}
): Record<string, string> {
  return {
    ...(sizes === null
      ? {}
      : {
          "x-ratelimit-requests-limit": sizes.requests ?? String(WHOLE.requests),
          "x-ratelimit-complexity-limit": sizes.complexity ?? String(WHOLE.complexity)
        }),
    "x-ratelimit-requests-remaining": String(left.requests ?? WHOLE.requests),
    "x-ratelimit-requests-reset": String(NOW + HOUR_MS),
    "x-ratelimit-complexity-remaining": String(left.complexity ?? WHOLE.complexity),
    // A millisecond after the requests' reset, so that neither is read for the other.
    "x-ratelimit-complexity-reset": String(NOW + HOUR_MS + 1)
  }
}

/**
 * A request as a test tells one: its query's name, and its variables as the JSON they are sent as. The order of the variables
 * is part of it: a recorded reply answers a request's body to the letter.
 */
export function asking(query: keyof typeof QUERIES, variables: Record<string, unknown>): string {
  return `${query} ${JSON.stringify(variables)}`
}

/** What a platform's HTTP double was asked, each request told as `asking` tells one. A text that is none of the queries has no name. */
export function askedOf(platform: TestPlatform): string[] {
  return platform.http.requests.map(({ body }) => {
    const { query, variables } = SENT_SCHEMA.parse(JSON.parse(body))
    return `${Object.values(QUERIES).find((one) => one.text === query)?.name} ${JSON.stringify(variables)}`
  })
}
