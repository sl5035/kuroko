import { z } from "zod"
import type { Batch, ReadProgress } from "../../../src/connectors/contract"
import {
  createLinearClient,
  LINEAR_HOSTS,
  LINEAR_RATE_PROFILE,
  type LinearClient,
  type LinearClientOptions
} from "../../../src/connectors/linear/client"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { IssueNode } from "../../../src/connectors/linear/schemas"
import type { StreamKind } from "../../../src/connectors/linear/streams"
import { allowSource, CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { createAllowList, type Http } from "../../../src/platform/http"
import {
  createTestPlatform,
  FakeClock,
  type ConnectorSubject,
  type LoadedRecordedSource,
  type RecordedResponse,
  type TestPlatform
} from "../../../src/testing/index"
import { idOf, type Named, type State } from "./nodes"

/** Where the clock of every test stands. */
export const NOW = Date.parse("2026-12-06T12:00:00.000Z")
export const HOUR_MS = 3_600_000
const GRAPHQL = "https://api.linear.app/graphql"
/** The address of a stand-in for Linear on this Mac, as the setting that puts one in Linear's place holds it. */
export const STAND_IN = "http://localhost:4010"
/** Of no vendor's form, so that no secret scan takes it for a key. */
export const KEY = "made-up-key"
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal
/** What Linear gives a key in an hour: requests, and complexity points. */
const WHOLE = { requests: 2_500, complexity: 3_000_000 }
/** Where a read ends whose window ends where the tests' clock stands, at noon: 5,000 ms before it. */
export const UNTIL = "2026-12-06T11:59:55.000Z"
/** Where an account's reading starts, in a test whose read takes more than one slice to its window. */
export const SINCE = "2026-11-20T00:00:00.000Z"
/** Where an account's reading starts, in a test whose read reaches its window with its first slice. */
export const LATELY = "2026-12-01T00:00:00.000Z"

/** How far a first read from `start` to the window has got once everything changed before `through` is stored. */
export function progressFrom(start: string, through: string): ReadProgress {
  return { done: Date.parse(through) - Date.parse(start), total: Date.parse(UNTIL) - Date.parse(start) }
}
/** When the made-up workspace was made, unless a test says another time. */
const MADE = "2026-09-15T08:00:00.000Z"
/** A cursor of Linear's own, as a page that has a next one gives it. */
export const AFTER = "a-cursor-of-linear"
// What a read's first request holds of its stream: an item that was changed, none in a list that ends, none in one that goes on.
export const CHANGED = { nodes: [{ id: idOf(1) }], pageInfo: { hasNextPage: false } }
export const UNCHANGED = { nodes: [], pageInfo: { hasNextPage: false } }
export const MAY_HAVE_CHANGED = { nodes: [], pageInfo: { hasNextPage: true } }

/** The member of a query's data that a kind of stream has its items under. */
export type Field = StreamKind["field"]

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

/**
 * What the shared suite is handed for a recorded source of Linear: the connector as the registry builds it from the file's own
 * configuration, with the hosts and the rate profile of Linear's entry. `through` stands between it and the platform's HTTP double.
 */
export function subjectOn(recorded: LoadedRecordedSource, through: (http: Http) => Http = (http) => http): ConnectorSubject {
  return {
    build: ({ files, http, sockets, workers, clock, logger }) =>
      createConnector(CONNECTORS, "linear", {
        config: recorded.config,
        files,
        http: through(http),
        sockets,
        workers,
        clock,
        logger,
        secret: () => Promise.resolve(KEY)
      }),
    hosts: [...CONNECTORS.linear.hosts],
    rateProfile: CONNECTORS.linear.rateProfile,
    reads: ["/graphql"],
    recorded
  }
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

/** The batches a read yields, and what it rejects with where it does not end by itself. With `stop`, the read is left after so many. */
export async function ended(read: AsyncIterable<Batch>, stop = Infinity): Promise<{ batches: Batch[]; failure: unknown }> {
  const batches: Batch[] = []
  try {
    for await (const batch of read) {
      batches.push(batch)
      if (batches.length === stop) break
    }
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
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

/** The list a query asks for the team t1 in, as a key that shows the team sees it. */
export function shown(visibility = "public"): object {
  return { nodes: [{ id: "t1", visibility }], pageInfo: { hasNextPage: false } }
}

/**
 * What a read's first request answers: something was changed among the comments of a team the key shows as public, in a
 * workspace made at MADE, unless `rest` says otherwise. The people's reply, under `users`, holds no team.
 */
export function firstReply(rest: { field?: Field; list?: object; teams?: object; made?: string } = {}): RecordedResponse {
  const { field = "comments", list = CHANGED, teams = shown(), made = MADE } = rest
  return answered({ organization: { createdAt: made }, ...(field === "users" ? {} : { teams }), [field]: list })
}

/**
 * A page of a stream's items, of comments unless `rest` names another list: the last of its slice, unless `after` is the
 * cursor that the next one follows. As Linear does, a last page tells the cursor of its last item, and none when it is empty.
 */
export function pageOf(
  nodes: unknown[] = [],
  after: string | null = null,
  rest: { field?: Field; headers?: Record<string, string> } = {}
): RecordedResponse {
  const { field = "comments", headers } = rest
  const endCursor = after ?? (nodes.length === 0 ? null : "the-cursor-of-the-last-item")
  return answered({ [field]: { nodes, pageInfo: { hasNextPage: after !== null, endCursor } } }, headers)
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

/** A read's first request for the comments of t1, as a test tells a request. */
export function commentsChanged(from: string): string {
  return asking("CommentChanged", { team: "t1", from })
}

/** The request for a page of the comments of t1: 50 of them and the first page of its slice, unless `rest` says otherwise. */
export function commentsPage(from: string, to: string, rest: { first?: number; after?: string } = {}): string {
  return asking("Comments", { team: "t1", from, to, first: rest.first ?? 50, after: rest.after ?? null })
}
