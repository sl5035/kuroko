import { describe, expect, test } from "vitest"
import type { Connector, SyncWindow } from "../../../src/connectors/contract"
import { RateLimitedError, SecretNotHeldError, StreamGoneError, UnavailableError } from "../../../src/connectors/errors"
import {
  createLinearConnector,
  IDLE_REQUESTS_AN_HOUR,
  linearOptionsSchema,
  POLL_SECONDS,
  type LinearConnectorOptions
} from "../../../src/connectors/linear/index"
import { commentEvent } from "../../../src/connectors/linear/mapping"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { ADA, comment, entry, historyOf, idOf, MEMBER, numbered } from "./nodes"
import {
  AFTER,
  answered,
  askedOf,
  asking,
  commentsChanged,
  commentsPage,
  ended,
  failureOf,
  firstReply,
  further,
  json,
  KEY,
  LATELY,
  NEVER,
  NOW,
  pageOf,
  platformOn,
  SINCE,
  STAND_IN,
  UNCHANGED,
  UNTIL
} from "./scripted"

// Two teams of a made-up workspace as `Viewer` lists them: one that everybody of the workspace sees, and one that is its members' alone.
const ENG = { id: "5b0e4d1c-0000-4000-8000-0000000000e1", key: "ENG", name: "Engineering", visibility: "public" }
const OPS = { id: "5b0e4d1c-0000-4000-8000-0000000000e2", key: "OPS", name: "Operations", visibility: "private" }

/** A connector, with the platform it asks through. */
interface Connecting {
  platform: TestPlatform
  connector: Connector
}

/**
 * A connector that is answered with `replies` in their order: of an account that reads the team t1 from the start of
 * everything, 50 items a page and with a key, unless `rest` says otherwise.
 */
function connecting(replies: RecordedResponse[] = [], rest: Partial<LinearConnectorOptions> = {}): Connecting {
  const platform = platformOn(replies, rest.baseUrl)
  const { http, clock, logger } = platform
  const connector = createLinearConnector({ http, clock, logger, apiKey: () => Promise.resolve(KEY), teams: ["t1"], since: null, ...rest })
  return { platform, connector }
}

/** The window of a read that begins where a platform's clock stands. */
function windowAt({ clock }: TestPlatform): SyncWindow {
  return { end: new Date(clock.now()).toISOString() }
}

/**
 * What `Viewer` answers: Ada as the one the key acts as, and a page of the teams it shows: the last, unless `after` is the
 * cursor that the next one follows.
 */
function teamsPage(nodes: object[], after: string | null = null): RecordedResponse {
  const endCursor = after ?? (nodes.length === 0 ? null : "the-cursor-of-the-last-team")
  return answered({ viewer: ADA, teams: { nodes, pageInfo: { hasNextPage: after !== null, endCursor } } })
}

/** A reply that tells one failure by Linear's two words for it, as an entry of `errors` does. */
function erred(extensions: Record<string, string>): RecordedResponse {
  return json(200, { errors: [{ message: "a sentence of Linear's own", extensions }] })
}

/** The ids of so many made-up teams. */
function teamIds(count: number): string[] {
  return Array.from({ length: count }, (_, at) => `t${at + 1}`)
}

describe("the check of a Linear key", () => {
  test("says who a good key acts as and which teams it shows", async () => {
    const legal = { id: "5b0e4d1c-0000-4000-8000-0000000000e3", key: "LEG", name: "Legal", visibility: "restricted" }
    const lab = { id: "5b0e4d1c-0000-4000-8000-0000000000e4", key: "LAB", name: "Lab", visibility: "secret" }
    // An account checks its key before it has chosen a team: what the check offers is what it chooses from.
    const { connector } = connecting([teamsPage([ENG, OPS, legal, lab])], { teams: [] })

    // A team is public only where Linear calls it so: a word it adds later is taken for the closer of the two.
    expect(await connector.check(NEVER)).toStrictEqual({
      problem: null,
      identity: { ref: "linear:user:5b0e4d1c-0000-4000-8000-000000000101", name: "Ada Lindqvist" },
      missing: [],
      containers: [
        { id: "5b0e4d1c-0000-4000-8000-0000000000e1", name: "Engineering (ENG)", visibility: "public" },
        { id: "5b0e4d1c-0000-4000-8000-0000000000e2", name: "Operations (OPS)", visibility: "private" },
        { id: "5b0e4d1c-0000-4000-8000-0000000000e3", name: "Legal (LEG)", visibility: "private" },
        { id: "5b0e4d1c-0000-4000-8000-0000000000e4", name: "Lab (LAB)", visibility: "private" }
      ],
      expiresAt: null
    })
  })

  test("asks for the teams Linear has not archived", async () => {
    const { platform, connector } = connecting([teamsPage([ENG])])

    await connector.check(NEVER)

    // Linear lists an archived team only where it is asked to, and a team it has archived is one it is deleting.
    expect(askedOf(platform)).toEqual([asking("Viewer", { after: null })])
    expect(QUERIES.Viewer.text).not.toContain("includeArchived")
  })

  test("reads every page of the teams", async () => {
    const { platform, connector } = connecting([teamsPage([ENG], AFTER), teamsPage([OPS])])

    const { identity, containers } = await connector.check(NEVER)

    expect(askedOf(platform)).toEqual([asking("Viewer", { after: null }), asking("Viewer", { after: AFTER })])
    expect(identity).toEqual({ ref: `linear:user:${ADA.id}`, name: ADA.name })
    expect(containers.map(({ name }) => name)).toEqual(["Engineering (ENG)", "Operations (OPS)"])
  })

  test("answers that a refused key has failed, and does not throw", async () => {
    const refusals: RecordedResponse[][] = [
      [{ status: 401, body: "<html>sign in</html>" }],
      [erred({ code: "AUTHENTICATION_ERROR" })],
      // A key that is refused between two pages: no team of the first page is offered.
      [teamsPage([ENG], AFTER), erred({ type: "authentication error", code: "AUTHENTICATION_ERROR" })]
    ]

    const answers: unknown[] = []
    for (const replies of refusals) answers.push(await connecting(replies).connector.check(NEVER))

    const failed = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
    expect(answers).toStrictEqual([failed, failed, failed])
  })

  // No reply of Linear's to a key that may not read was seen: the word is from the error map of its SDK, as the client's test says.
  test("answers that a key may not read, with no permission named", async () => {
    const refusals: RecordedResponse[][] = [
      [erred({ type: "forbidden" })],
      [{ status: 403, body: "<html>not for this key</html>" }],
      [teamsPage([ENG], AFTER), erred({ type: "forbidden" })]
    ]

    const answers: unknown[] = []
    for (const replies of refusals) answers.push(await connecting(replies).connector.check(NEVER))

    const forbidden = { problem: "forbidden", identity: null, missing: [], containers: [], expiresAt: null }
    expect(answers).toStrictEqual([forbidden, forbidden, forbidden])
  })

  test("rejects when Linear could not be asked, or no key is held", async () => {
    const notHeld = new SecretNotHeldError("apiKey")
    const reason = new Error("paused")
    const stopped = new AbortController()
    stopped.abort(reason)
    const limited = connecting([{ status: 429, headers: { "retry-after": "60" } }])
    const down = connecting([{ status: 503 }])
    const drifted = connecting([answered({ viewer: ADA })])
    const keyless = connecting([teamsPage([ENG])], { apiKey: () => Promise.reject(notHeld) })
    const calledOff = connecting([teamsPage([ENG])])

    const failures = [
      await failureOf(limited.connector.check(NEVER)),
      await failureOf(down.connector.check(NEVER)),
      await failureOf(drifted.connector.check(NEVER)),
      await failureOf(keyless.connector.check(NEVER)),
      await failureOf(calledOff.connector.check(stopped.signal))
    ]

    expect(failures[0]).toBeInstanceOf(RateLimitedError)
    expect(failures[0]).toMatchObject({ retryAt: NOW + 60_000 })
    expect(failures[1]).toBeInstanceOf(UnavailableError)
    expect(failures[2]).toMatchObject({ code: "schema_drift", path: "data.teams" })
    expect(failures.slice(3)).toEqual([notHeld, reason])
    expect([keyless.platform.http.requests, calledOff.platform.http.requests]).toEqual([[], []])
  })

  test("gives up on a list of teams that never ends", async () => {
    const pages = Array.from({ length: 21 }, (_, at) => teamsPage([{ ...ENG, id: idOf(at + 1) }], `after-${at + 1}`))
    const endless = connecting(pages)
    // Twenty pages are 5,000 teams, and a list that ends with its twentieth page is read whole.
    const long = connecting([...pages.slice(0, 19), teamsPage([{ ...ENG, id: idOf(20) }])])

    const failure = await failureOf(endless.connector.check(NEVER))
    const whole = await long.connector.check(NEVER)

    expect(failure).toMatchObject({ code: "schema_drift", path: "data.teams.pageInfo.hasNextPage" })
    expect(endless.platform.http.requests).toHaveLength(20)
    expect(whole.containers.map(({ id }) => id)).toEqual(Array.from({ length: 20 }, (_, at) => idOf(at + 1)))
    expect(long.platform.http.requests).toHaveLength(20)
  })

  test("offers no list of teams it could not read to its end", async () => {
    const noCursor = answered({ viewer: ADA, teams: { nodes: [ENG], pageInfo: { hasNextPage: true, endCursor: null } } })
    // Each list says that another page follows, and gives no cursor or the one it was asked with: the walk cannot go on.
    const lists = [
      connecting([noCursor, teamsPage([OPS])]),
      connecting([teamsPage([ENG], AFTER), noCursor, teamsPage([OPS])]),
      connecting([teamsPage([ENG], AFTER), teamsPage([OPS], AFTER), teamsPage([])])
    ]

    const failures: unknown[] = []
    for (const { connector } of lists) failures.push(await failureOf(connector.check(NEVER)))

    const drift = { code: "schema_drift", path: "data.teams.pageInfo.endCursor" }
    expect(failures).toMatchObject([drift, drift, drift])
    expect(lists.map(({ platform }) => platform.http.requests.length)).toEqual([1, 2, 2])
  })
})

describe("what the Linear connector says of itself", () => {
  test("is Linear's, and lists issues, comments and documents", () => {
    const { connector } = connecting()

    expect(connector.source).toBe("linear")
    expect(connector.capabilities).toStrictEqual({
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["issue", "comment", "document"],
      pollSeconds: 120
    })
  })

  test("polls every 120 seconds, and less often once its polls alone would take over a quarter of the hour's requests", () => {
    const pace = (teams: string[]): number => connecting([], { teams }).connector.capabilities.pollSeconds

    expect([POLL_SECONDS, IDLE_REQUESTS_AN_HOUR]).toEqual([120, 625])
    // A poll is a request at least. The people and three streams a team: 19 streams at 120 seconds are 570 an hour, and 22 are 660.
    expect([0, 1, 6, 7, 10, 30].map((count) => pace(teamIds(count)))).toEqual([120, 120, 120, 127, 179, 525])
    // 79 streams take 625 requests an hour at 455.04 seconds, and 175 at exactly 1,008: only a part of a second is rounded up.
    expect([26, 58].map((count) => pace(teamIds(count)))).toEqual([456, 1_008])
    // A team that is named twice has its streams once.
    expect(pace([...teamIds(6), "t1"])).toBe(120)
  })

  test("has the streams of its teams, and none before a team is chosen", async () => {
    const chosen = connecting([], { teams: ["t1", "t2"] })
    const nothingChosen = connecting([], { teams: [] })

    const streams = await chosen.connector.streams()
    // Whoever is handed the list may change it: the next one to ask is handed its own.
    streams.push("issues:t3")

    const named = ["people", "issues:t1", "comments:t1", "projects:t1", "issues:t2", "comments:t2", "projects:t2"]
    expect(streams).toEqual([...named, "issues:t3"])
    expect(await chosen.connector.streams()).toEqual(named)
    expect(await nothingChosen.connector.streams()).toEqual([])
    expect([chosen.platform.http.requests, nothingChosen.platform.http.requests]).toEqual([[], []])
  })

  test("takes a page size from 1 to 50 as an account's option, and no option it does not know", () => {
    const takes = (options: unknown): boolean => linearOptionsSchema.safeParse(options).success

    expect([{}, { pageSize: 1 }, { pageSize: 50 }].map(takes)).toEqual([true, true, true])
    const refused = [{ pageSize: 0 }, { pageSize: 51 }, { pageSize: 2.5 }, { pageSize: "3" }, { pageSize: null }, { teams: [] }]
    expect(refused.map(takes)).toEqual([false, false, false, false, false, false])
    expect([linearOptionsSchema.parse({}), linearOptionsSchema.parse({ pageSize: 3 })]).toEqual([{}, { pageSize: 3 }])
  })

  test("asks a stand-in in Linear's place, where it is built with that address", async () => {
    const { platform, connector } = connecting([teamsPage([ENG]), firstReply({ list: UNCHANGED })], { baseUrl: STAND_IN })

    await connector.check(NEVER)
    const { failure } = await ended(connector.sync("comments:t1", null, windowAt(platform), NEVER))

    expect(failure).toBeUndefined()
    expect(platform.http.requests.map(({ url }) => url)).toEqual(["http://localhost:4010/graphql", "http://localhost:4010/graphql"])
  })
})

describe("a read of a stream through the Linear connector", () => {
  test("reads a stream of its account from the account's since, with the page size it was built with", async () => {
    const [older, newer] = [comment({ id: idOf(1), user: MEMBER }), comment({ id: idOf(2) })]
    const { platform, connector } = connecting([firstReply(), pageOf([older]), pageOf([newer])], { since: SINCE, pageSize: 3 })

    const { batches, failure } = await ended(connector.sync("comments:t1", null, windowAt(platform), NEVER))

    expect(failure).toBeUndefined()
    expect(askedOf(platform)).toEqual([
      commentsChanged(SINCE),
      commentsPage(SINCE, "2026-11-27T00:00:00.000Z", { first: 3 }),
      commentsPage("2026-11-26T23:59:00.000Z", UNTIL, { first: 3 })
    ])
    expect(batches).toStrictEqual([
      {
        events: [commentEvent(older, "public", "backfill")],
        cursor: { v: 1, through: "2026-11-27T00:00:00.000Z", caughtUp: false, spanMs: 1_209_600_000 },
        failures: []
      },
      { events: [commentEvent(newer, "public", "backfill")], cursor: { v: 1, through: UNTIL, caughtUp: true }, failures: [] }
    ])
  })

  test("judges a stream's name before anything is asked", async () => {
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      return Promise.resolve(KEY)
    }
    const { platform, connector } = connecting([firstReply({ field: "issues" })], { apiKey })

    // The account reads the team t1: a stream of any other team is none of its streams.
    const { batches, failure } = await ended(connector.sync("issues:t9", null, windowAt(platform), NEVER))

    expect(failure).toBeInstanceOf(StreamGoneError)
    expect([batches, platform.http.requests, keysAsked]).toEqual([[], [], 0])
  })

  test("keeps nothing between two reads but the cursor", async () => {
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      return Promise.resolve(KEY)
    }
    const idle = firstReply({ list: UNCHANGED })
    const { platform, connector } = connecting([idle, idle], { apiKey, since: SINCE })

    const first = await ended(connector.sync("comments:t1", null, windowAt(platform), NEVER))
    const askedByFirst = keysAsked
    platform.clock.advance(120_000)
    const next = await ended(connector.sync("comments:t1", first.batches.at(-1)?.cursor ?? null, windowAt(platform), NEVER))

    // The key is asked for anew by each read, and the second read begins 60,000 ms before where the first one's cursor says it ended.
    expect([askedByFirst, keysAsked]).toEqual([1, 2])
    expect(askedOf(platform)).toEqual([commentsChanged(SINCE), commentsChanged("2026-12-06T11:58:55.000Z")])
    expect([first, next].map(({ batches }) => batches.map(({ cursor }) => cursor))).toEqual([
      [{ v: 1, through: UNTIL, caughtUp: true }],
      [{ v: 1, through: "2026-12-06T12:01:55.000Z", caughtUp: true }]
    ])
  })

  test("counts the twenty requests of a batch from its own read's first, whatever the connector asked before", async () => {
    const late = entry({ toDueDate: "2026-10-30" })
    // Issues that each need one request more: the first page of each one's history says that another follows.
    const needy = Array.from({ length: 16 }, (_, at) => numbered(at + 1, { history: historyOf([], `after-${at + 1}`) }))
    const replies = [
      teamsPage([ENG]),
      firstReply({ field: "issues" }),
      pageOf(needy, null, { field: "issues" }),
      ...needy.map(({ id }) => further(id, historyOf([late])))
    ]
    const { platform, connector } = connecting(replies, { since: LATELY })

    await connector.check(NEVER)
    const { batches, failure } = await ended(connector.sync("issues:t1", null, windowAt(platform), NEVER))

    // Sixteen histories fit beside a read's first request, its page and the two requests kept for names. A read that counted
    // the check's request as its own would leave the sixteenth issue unread.
    expect(failure).toBeUndefined()
    expect(batches.map(({ events, failures }) => [events.length, failures])).toEqual([[16, []]])
    expect(platform.http.requests).toHaveLength(19)
  })

  test("passes on that no key is held, and a stop", async () => {
    const notHeld = new SecretNotHeldError("apiKey")
    const reason = new Error("paused")
    const stopped = new AbortController()
    stopped.abort(reason)
    const keyless = connecting([firstReply()], { apiKey: () => Promise.reject(notHeld) })
    const calledOff = connecting([firstReply()])

    const withNoKey = await ended(keyless.connector.sync("comments:t1", null, windowAt(keyless.platform), NEVER))
    const afterTheStop = await ended(calledOff.connector.sync("comments:t1", null, windowAt(calledOff.platform), stopped.signal))

    expect([withNoKey, afterTheStop]).toEqual([
      { batches: [], failure: notHeld },
      { batches: [], failure: reason }
    ])
    expect([keyless.platform.http.requests, calledOff.platform.http.requests]).toEqual([[], []])
  })
})
