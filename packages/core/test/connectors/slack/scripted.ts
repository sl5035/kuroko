import { ConnectorError, SchemaDriftError } from "../../../src/connectors/errors"
import { allowSource, CONNECTORS, createConnector } from "../../../src/connectors/registry"
import {
  createSlackClient,
  SLACK_HOSTS,
  SLACK_RATE_PROFILE,
  type SlackClient,
  type SlackClientOptions
} from "../../../src/connectors/slack/client"
import { createAllowList, type Http } from "../../../src/platform/http"
import {
  answerSlack,
  createTestPlatform,
  FakeClock,
  type ConnectorSubject,
  type LoadedRecordedSource,
  type RecordedExchange,
  type RecordedResponse,
  type SlackWorkspace,
  type TestPlatform
} from "../../../src/testing/index"

// What a test that asks Slack stands on: the replies it plays back, the platform that plays them, and a client on that platform.

/** Slack's own address for its Web API. */
export const API = "https://slack.com/api"
/** Where the clock of every test stands. */
export const NOW = Date.parse("2024-12-06T12:00:00.000Z")
/** A user token of Slack's form and of no real one's length, so that no secret scan takes it for one. */
export const TOKEN = "xoxp-made-up-token"
/** A signal nothing aborts. */
export const NEVER = new AbortController().signal

/** A reply whose body is JSON. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): RecordedResponse {
  return { status, headers, body: JSON.stringify(body) }
}

/** A GET of an address after `/api/`, and the reply played back for it, at Slack's own address unless `api` names another. */
export function get(sent: string, response: RecordedResponse, api = API): RecordedExchange {
  return { request: { method: "GET", url: `${api}/${sent}` }, response }
}

/** auth.test, and the reply played back for it. */
export function authTest(response: RecordedResponse, api = API): RecordedExchange {
  return { request: { method: "POST", url: `${api}/auth.test` }, response }
}

/**
 * A platform whose clock stands at NOW and whose HTTP double plays `recordings` back. Slack's host is allowed with its profile,
 * as a core allows it; with `endpoint`, the host of that address is, in its place.
 */
export function platformOn(recordings: RecordedExchange[], endpoint?: string): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: SLACK_HOSTS, rateProfile: SLACK_RATE_PROFILE }, endpoint)
  return createTestPlatform({ clock: new FakeClock(NOW), allowList, recordings })
}

/** A platform whose clock stands at NOW and whose stand-in answers as `workspace` stands at the clock's moment. */
export function platformAnswering(workspace: SlackWorkspace): TestPlatform {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: SLACK_HOSTS, rateProfile: SLACK_RATE_PROFILE }, undefined)
  const clock = new FakeClock(NOW)
  return createTestPlatform({ clock, allowList, standIn: (request) => answerSlack(request, workspace, clock.now()) })
}

/**
 * What the shared suite is handed for a recorded source of Slack: the connector as the registry builds it from the file's own
 * configuration, with the hosts and the rate profile of Slack's entry. `through` stands between it and the platform's HTTP double.
 */
export function subjectOn(
  recorded: LoadedRecordedSource,
  through: (platform: TestPlatform) => Http = ({ http }) => http
): ConnectorSubject {
  return {
    build: (platform) => {
      const { files, sockets, workers, clock, logger } = platform
      const http = through(platform)
      return createConnector(CONNECTORS, "slack", {
        config: recorded.config,
        files,
        http,
        sockets,
        workers,
        clock,
        logger,
        secret: () => Promise.resolve(TOKEN)
      })
    },
    hosts: [...CONNECTORS.slack.hosts],
    // Handed over so that the suite allows the host as a core does, and reads a limit by Slack's profile.
    rateProfile: CONNECTORS.slack.rateProfile,
    // auth.test is asked by a POST with no body: it tells who the token acts as, and changes nothing.
    reads: ["/api/auth.test"],
    recorded
  }
}

/** A client on a platform's seams that holds the made-up token, unless `rest` says otherwise. */
export function clientOf(platform: TestPlatform, rest: Partial<SlackClientOptions> = {}): SlackClient {
  const { http, clock, logger } = platform
  return createSlackClient({ http, clock, logger, userToken: () => Promise.resolve(TOKEN), ...rest })
}

/** Each request made so far as its address reads after `/api/`: the method, and its arguments as they were sent. */
export function askedOf(platform: TestPlatform): string[] {
  return platform.http.requests.map(({ url }) => url.slice(url.indexOf("/api/") + "/api/".length))
}

/** A read's check of its pace that never finds a wait. */
export function neverWaits(): boolean {
  return false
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
