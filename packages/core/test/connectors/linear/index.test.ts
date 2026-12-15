import { describe, expect, test } from "vitest"
import type { Connector, Cursor, IdPage, ItemRef, Reading, SourceEvent, SyncWindow } from "../../../src/connectors/contract"
import { RateLimitedError, SchemaDriftError, SecretNotHeldError, StreamGoneError, UnavailableError } from "../../../src/connectors/errors"
import {
  createLinearConnector,
  IDLE_REQUESTS_AN_HOUR,
  linearOptionsSchema,
  POLL_SECONDS,
  type LinearConnectorOptions
} from "../../../src/connectors/linear/index"
import { commentEvent, issueEvent, personEvent, projectEvent } from "../../../src/connectors/linear/mapping"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { HistoryEntry, IssueNode } from "../../../src/connectors/linear/schemas"
import type { RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  ADA,
  APP,
  BACKLOG,
  BRAM,
  comment,
  commentId,
  CREDITED,
  entry,
  historyOf,
  idOf,
  issue,
  MEMBER,
  numbered,
  OUTSIDER,
  person,
  project,
  TODO,
  type Named,
  type State
} from "./nodes"
import {
  AFTER,
  answered,
  askedOf,
  asking,
  budgets,
  commentsChanged,
  commentsPage,
  ended,
  failureOf,
  firstReply,
  further,
  HOUR_MS,
  json,
  KEY,
  LATELY,
  NEVER,
  NOW,
  pageOf,
  platformOn,
  progressFrom,
  shown,
  SINCE,
  STAND_IN,
  stateNames,
  UNCHANGED,
  UNTIL,
  userNames,
  type Field
} from "./scripted"

// Two teams of a made-up workspace as `Viewer` lists them: one that everybody of the workspace sees, and one that is its members' alone.
const ENG = { id: "5b0e4d1c-0000-4000-8000-0000000000e1", key: "ENG", name: "Engineering", visibility: "public" }
const OPS = { id: "5b0e4d1c-0000-4000-8000-0000000000e2", key: "OPS", name: "Operations", visibility: "private" }
// When Linear says it sent a reply by id, as its `date` holds it and in the form every time has: two months before the tests' clock.
const DATE = "Sat, 10 Oct 2026 10:00:00 GMT"
const SENT = "2026-10-10T10:00:00.000Z"
/** A reply that left nothing of either budget. */
const SPENT = { requests: 0, complexity: 0 }
/** The cursor of a listing's last page, as these tests' last pages give Linear's own: that of the page's last item. */
const AFTER_THE_LAST = { v: 1, after: "the-cursor-of-the-last-item" }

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
function teamsPage(nodes: object[], after: string | null = null, headers?: Record<string, string>): RecordedResponse {
  const endCursor = after ?? (nodes.length === 0 ? null : "the-cursor-of-the-last-team")
  return answered({ viewer: ADA, teams: { nodes, pageInfo: { hasNextPage: after !== null, endCursor } } }, headers)
}

/** A reply that tells one failure by Linear's two words for it, as an entry of `errors` does. */
function erred(extensions: Record<string, string>): RecordedResponse {
  return json(200, { errors: [{ message: "a sentence of Linear's own", extensions }] })
}

/** The ids of so many made-up teams. */
function teamIds(count: number): string[] {
  return Array.from({ length: count }, (_, at) => `t${at + 1}`)
}

/** The pages a listing yields from a cursor, from none unless one is given, and what it rejects with where it does not end by itself. */
async function listed(
  connector: Connector,
  stream: string,
  cursor: Cursor | null = null,
  signal: AbortSignal = NEVER
): Promise<{ pages: IdPage[]; failure: unknown }> {
  const { listIds } = connector
  if (listIds === undefined) throw new Error("the connector lists nothing")
  const pages: IdPage[] = []
  try {
    for await (const page of listIds.call(connector, stream, cursor, signal)) pages.push(page)
    return { pages, failure: undefined }
  } catch (err) {
    return { pages, failure: err }
  }
}

/** What a connector answers when it is asked for items of a stream by their ids. */
function fetched(connector: Connector, stream: string, items: ItemRef[], signal: AbortSignal = NEVER): Promise<Reading> {
  const { fetch } = connector
  if (fetch === undefined) throw new Error("the connector cannot be asked by id")
  return fetch.call(connector, stream, items, signal)
}

/** What a limit says: when to ask again, and of which budget. A failure that is no limit stays as it is, for a comparison to show. */
function limitOf(failure: unknown): unknown {
  return failure instanceof RateLimitedError ? { retryAt: failure.retryAt, resource: failure.resource } : failure
}

/** What a listing reads of the issues, or of the projects, with these numbers: none of them is in the trash. */
function untrashed(...numbers: number[]): object[] {
  return numbers.map((number) => ({ id: idOf(number), trashed: null }))
}

/** The request for a page of the ids of t1's issues: 250 of them and the first page, unless `rest` says otherwise. */
function issueIds(rest: { first?: number; after?: string } = {}): string {
  return asking("IssueIds", { team: "t1", first: rest.first ?? 250, after: rest.after ?? null })
}

/** Names the issue with this number, as whoever asks for it by id does. */
function issueRef(number: number): ItemRef {
  return { objectId: `issue:${idOf(number)}`, kind: "issue" }
}

/** The request for the issues of t1 with these numbers by their ids, as a test tells a request. */
function issuesByIds(...numbers: number[]): string {
  return asking("IssuesByIds", { team: "t1", ids: numbers.map(idOf), first: numbers.length })
}

/**
 * What a query by ids answers: these items of a team the key shows as public, in a list that ends there, in a reply sent at
 * SENT, unless `rest` says otherwise. The people's reply, under `users`, holds no team.
 */
function byIds(
  field: Field,
  nodes: unknown[],
  rest: { teams?: object; more?: boolean; headers?: Record<string, string> } = {}
): RecordedResponse {
  const { teams = shown(), more = false, headers = { date: DATE } } = rest
  return answered({ ...(field === "users" ? {} : { teams }), [field]: { nodes, pageInfo: { hasNextPage: more } } }, headers)
}

/** What the mapping makes of an issue that a read by id of the public team t1 shows, with its whole history and the names learnt for it. */
function polled(node: IssueNode, entries: HistoryEntry[] = [], people: Named[] = [], states: State[] = []): SourceEvent {
  const names = {
    users: new Map(people.map(({ id, name }) => [id, name])),
    states: new Map(states.map(({ id, name, type }) => [id, { name, type }]))
  }
  return issueEvent(node, entries, { team: "t1", visibility: "public", via: "poll", names })
}

/** So many issues from a number on that each need one request more: the first page of each one's history says that another follows. */
function needy(from: number, count: number): IssueNode[] {
  return Array.from({ length: count }, (_, at) => numbered(from + at, { history: historyOf([], `after-${from + at}`) }))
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
    // It can be asked by id and lists what it holds, and Linear pushes nothing over a connection that Kuroko opens.
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["function", "function", "undefined"])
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
    const replies = [
      teamsPage([ENG]),
      firstReply({ list: UNCHANGED }),
      pageOf(untrashed(1), null, { field: "issues" }),
      byIds("issues", [numbered(1)])
    ]
    const { platform, connector } = connecting(replies, { baseUrl: STAND_IN })

    await connector.check(NEVER)
    const read = await ended(connector.sync("comments:t1", null, windowAt(platform), NEVER))
    const listing = await listed(connector, "issues:t1")
    await fetched(connector, "issues:t1", [issueRef(1)])

    expect([read.failure, listing.failure]).toEqual([undefined, undefined])
    expect(platform.http.requests.map(({ url }) => url)).toEqual(Array.from({ length: 4 }, () => "http://localhost:4010/graphql"))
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
        failures: [],
        progress: progressFrom(SINCE, "2026-11-27T00:00:00.000Z")
      },
      { events: [commentEvent(newer, "public", "backfill")], cursor: { v: 1, through: UNTIL, caughtUp: true }, failures: [] }
    ])
  })

  test("yields the deletion of a trashed issue that does not fit otherwise, beside the page's other items", async () => {
    const trashed = { ...numbered(1, { trashed: true }), state: null }
    const page = pageOf([trashed, numbered(2)], null, { field: "issues" })
    const { platform, connector } = connecting([firstReply({ field: "issues" }), page], { since: LATELY })

    const { batches, failure } = await ended(connector.sync("issues:t1", null, windowAt(platform), NEVER))

    expect(failure).toBeUndefined()
    expect(batches.map(({ events, failures }) => [events.map(({ objectId, op }) => [objectId, op]), failures])).toStrictEqual([
      [
        [
          [`issue:${idOf(1)}`, "tombstone"],
          [`issue:${idOf(2)}`, "upsert"]
        ],
        []
      ]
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
    const issues = needy(1, 16)
    const replies = [
      teamsPage([ENG]),
      firstReply({ field: "issues" }),
      pageOf(issues, null, { field: "issues" }),
      ...issues.map(({ id }) => further(id, historyOf([late])))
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

describe("the listing of a Linear stream", () => {
  test("lists 250 ids a page in the stream's scope, whatever the account's since", async () => {
    const asked: string[][] = []
    for (const rest of [{}, { since: SINCE }, { pageSize: 3 }]) {
      const { platform, connector } = connecting([pageOf([], null, { field: "issues" })], rest)
      await listed(connector, "issues:t1")
      asked.push(askedOf(platform))
    }

    // A listing names every object the stream holds now. Bounded by the account's since, it would leave out what was stored
    // before the account was set to read from a later time, and a sweep would take each such object for gone.
    const whole = asking("IssueIds", { team: "t1", first: 250, after: null })
    const small = asking("IssueIds", { team: "t1", first: 3, after: null })
    expect(asked).toEqual([[whole], [whole], [small]])
  })

  test("asks each kind of stream its own listing", async () => {
    const kinds: Array<[stream: string, field: Field]> = [
      ["issues:t1", "issues"],
      ["comments:t1", "comments"],
      ["projects:t1", "projects"]
    ]

    const asked: string[] = []
    for (const [stream, field] of kinds) {
      const { platform, connector } = connecting([pageOf([], null, { field })])
      await listed(connector, stream)
      asked.push(...askedOf(platform))
    }

    const page = { team: "t1", first: 250, after: null }
    expect(asked).toEqual([asking("IssueIds", page), asking("CommentIds", page), asking("ProjectIds", page)])
  })

  test("names every issue but a trashed one, every project but a trashed one, and every comment but a bot's and one on a trashed issue", async () => {
    const trashable = [
      { id: idOf(1), trashed: null },
      { id: idOf(2), trashed: true },
      { id: idOf(3), trashed: false }
    ]
    const anApps = commentId(idOf(2), { user: { app: true } })
    const comments = [
      commentId(idOf(1)),
      anApps,
      commentId(idOf(3), { user: null, botActor: CREDITED }),
      commentId(idOf(4), { user: null, externalUser: { id: OUTSIDER.id }, botActor: CREDITED }),
      commentId(idOf(5), { issue: { trashed: true } })
    ]
    const ofIssues = connecting([pageOf(trashable, null, { field: "issues" })])
    const ofProjects = connecting([pageOf(trashable, null, { field: "projects" })])
    const ofComments = connecting([pageOf(comments)])
    // A page that holds a bot's comments alone is a page all the same: it names nothing, and the listing goes on from its cursor.
    const ofBots = connecting([pageOf([anApps], AFTER), pageOf([commentId(idOf(1))])])

    const listings = [
      await listed(ofIssues.connector, "issues:t1"),
      await listed(ofProjects.connector, "projects:t1"),
      await listed(ofComments.connector, "comments:t1"),
      await listed(ofBots.connector, "comments:t1")
    ]

    const named = (kind: ItemRef["kind"], word: string, ...numbers: number[]): ItemRef[] =>
      numbers.map((number) => ({ objectId: `${word}${idOf(number)}`, kind }))
    expect(listings.map(({ failure }) => failure)).toEqual([undefined, undefined, undefined, undefined])
    expect(listings.map(({ pages }) => pages)).toStrictEqual([
      [{ ids: named("issue", "issue:", 1, 3), cursor: AFTER_THE_LAST }],
      [{ ids: named("document", "project:", 1, 3), cursor: AFTER_THE_LAST }],
      [{ ids: named("comment", "comment:", 1, 4), cursor: AFTER_THE_LAST }],
      [
        { ids: [], cursor: { v: 1, after: AFTER } },
        { ids: named("comment", "comment:", 1), cursor: AFTER_THE_LAST }
      ]
    ])
  })

  test("goes on after the page whose cursor it is handed", async () => {
    const pages = [pageOf(untrashed(1), AFTER, { field: "issues" }), pageOf(untrashed(2), null, { field: "issues" })]
    const walked = connecting(pages)
    const resumed = connecting(pages.slice(1))
    // Cursors no listing of this build wrote: a text, another version, a member more, an empty cursor of Linear's, and a read's own.
    const strangers: Cursor[] = [
      "a cursor no connector wrote",
      { v: 2, after: "x" },
      { v: 1, after: "x", page: 2 },
      { v: 1, after: "" },
      { v: 1, through: UNTIL, caughtUp: true }
    ]

    const whole = await listed(walked.connector, "issues:t1")
    const rest = await listed(resumed.connector, "issues:t1", whole.pages[0]?.cursor)
    const fromTheStart: string[][] = []
    for (const cursor of strangers) {
      const { platform, connector } = connecting([pageOf([], null, { field: "issues" })])
      await listed(connector, "issues:t1", cursor)
      fromTheStart.push(askedOf(platform))
    }

    expect(askedOf(walked.platform)).toEqual([issueIds(), issueIds({ after: AFTER })])
    expect(whole.pages).toStrictEqual([
      { ids: [issueRef(1)], cursor: { v: 1, after: AFTER } },
      { ids: [issueRef(2)], cursor: AFTER_THE_LAST }
    ])
    expect(askedOf(resumed.platform)).toEqual([issueIds({ after: AFTER })])
    expect(rest.pages).toEqual(whole.pages.slice(1))
    expect(fromTheStart).toEqual(strangers.map(() => [issueIds()]))
  })

  test("lists no page for a team that holds nothing", async () => {
    const { platform, connector } = connecting([pageOf([], null, { field: "issues" })])

    expect(await listed(connector, "issues:t1")).toEqual({ pages: [], failure: undefined })
    expect(platform.http.requests).toHaveLength(1)
  })

  test("yields no page when it is asked to go on after its last page", async () => {
    const { platform, connector } = connecting([pageOf([], null, { field: "issues" })])

    const beyond = await listed(connector, "issues:t1", { v: 1, after: "x" })

    // Linear gives no cursor for an empty page, and none is made up: a request carries only a cursor that Linear gave.
    expect(beyond).toEqual({ pages: [], failure: undefined })
    expect(askedOf(platform)).toEqual([issueIds({ after: "x" })])
  })

  test("takes a last page as it comes: its items under whatever cursor it gives, and no page where it holds none", async () => {
    const lastPage = (nodes: object[], endCursor: string): RecordedResponse =>
      answered({ issues: { nodes, pageInfo: { hasNextPage: false, endCursor } } })
    // Nothing is asked with a last page's cursor in the listing that met it, so it may be any, the one it was asked with too.
    const echoed = connecting([lastPage(untrashed(1), "x")])
    // An empty page is not said to give a cursor. Where it gives one, it is a page with nothing to name all the same.
    const empty = connecting([lastPage([], "y")])

    const listings = [await listed(echoed.connector, "issues:t1", { v: 1, after: "x" }), await listed(empty.connector, "issues:t1")]

    expect(listings).toStrictEqual([
      { pages: [{ ids: [issueRef(1)], cursor: { v: 1, after: "x" } }], failure: undefined },
      { pages: [], failure: undefined }
    ])
  })

  test("ends as schema_drift at a page of items that gives no cursor", async () => {
    const cursorless = (field: Field, nodes: object[]): RecordedResponse =>
      answered({ [field]: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } })
    const ofIssues = connecting([cursorless("issues", untrashed(1))])
    const ofComments = connecting([cursorless("comments", [commentId(idOf(1))])])
    // A bot's comment is an item of its page, though the page names nothing for it.
    const ofBots = connecting([cursorless("comments", [commentId(idOf(2), { user: { app: true } })])])

    const listings = [
      await listed(ofIssues.connector, "issues:t1"),
      await listed(ofComments.connector, "comments:t1"),
      await listed(ofBots.connector, "comments:t1")
    ]

    // The page's cursor is where a listing that was cut goes on: without one the page is not yielded.
    expect(listings).toMatchObject([
      { pages: [], failure: { code: "schema_drift", path: "data.issues.pageInfo.endCursor" } },
      { pages: [], failure: { code: "schema_drift", path: "data.comments.pageInfo.endCursor" } },
      { pages: [], failure: { code: "schema_drift", path: "data.comments.pageInfo.endCursor" } }
    ])
  })

  test("lists nothing for the people, and asks nothing", async () => {
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      return Promise.resolve(KEY)
    }
    const { platform, connector } = connecting([pageOf([person()], null, { field: "users" })], { apiKey })

    expect(await listed(connector, "people")).toEqual({ pages: [], failure: undefined })
    expect([platform.http.requests, keysAsked]).toEqual([[], 0])
  })

  test("ends as schema_drift when the listing's cursor does not move", async () => {
    const stuck = pageOf(untrashed(2), AFTER, { field: "issues" })
    const resumed = connecting([stuck])
    const walked = connecting([pageOf(untrashed(1), AFTER, { field: "issues" }), stuck, pageOf(untrashed(3), null, { field: "issues" })])
    const cursorless = connecting([answered({ issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } })])

    const listings = [
      await listed(resumed.connector, "issues:t1", { v: 1, after: AFTER }),
      await listed(walked.connector, "issues:t1"),
      await listed(cursorless.connector, "issues:t1")
    ]

    // Each page says that another follows, and gives the cursor it was asked with or none: a walk that does not move would never end.
    const drift = { code: "schema_drift", path: "data.issues.pageInfo.endCursor" }
    expect(listings.map(({ failure }) => failure)).toMatchObject([drift, drift, drift])
    // The page before the one that did not move was yielded, and stays.
    expect(listings.map(({ pages }) => pages.length)).toEqual([0, 1, 0])
    expect(walked.platform.http.requests).toHaveLength(2)
  })

  test("ends as schema_drift at data.issues.nodes.0.id when a listed node does not fit", async () => {
    const { connector } = connecting([pageOf([{ id: 7, trashed: null }, ...untrashed(2)], null, { field: "issues" })])

    const { pages, failure } = await listed(connector, "issues:t1")

    // A listing that cannot be read whole names nothing of the page: an object it left out would count as gone.
    expect(failure).toBeInstanceOf(SchemaDriftError)
    expect(failure).toMatchObject({ path: "data.issues.nodes.0.id" })
    expect(pages).toEqual([])
  })

  // A page of ids hands back no time to wait until, as a batch does: the listing ends the way a limit of Linear's own ends it.
  test("keeps half of each budget: after a page that leaves less, it ends as rate_limited at the time the half is back", async () => {
    // A page of the ids of issues costs 302 points, and one of comments 1,377: half of 3,000,000 stay with exactly that many more.
    const cases: Array<[stream: string, field: Field, left: Partial<typeof SPENT>]> = [
      ["issues:t1", "issues", { requests: 1_251 }],
      ["issues:t1", "issues", { requests: 1_250 }],
      ["issues:t1", "issues", { complexity: 1_500_302 }],
      ["issues:t1", "issues", { complexity: 1_500_301 }],
      ["comments:t1", "comments", { complexity: 1_501_377 }],
      ["comments:t1", "comments", { complexity: 1_501_376 }]
    ]

    const outcomes: unknown[] = []
    for (const [stream, field, left] of cases) {
      const nodes = (number: number): object[] => (field === "issues" ? untrashed(number) : [commentId(idOf(number))])
      const replies = [pageOf(nodes(1), AFTER, { field, headers: budgets(left) }), pageOf(nodes(2), null, { field })]
      const { platform, connector } = connecting(replies)
      const { pages, failure } = await listed(connector, stream)
      const limit = failure instanceof RateLimitedError ? { retryAt: failure.retryAt, resource: failure.resource } : failure
      outcomes.push([pages.length, platform.http.requests.length, limit])
    }
    // The last page of a listing ends it without a word, whatever it leaves: there is no request to hold back.
    const atItsEnd = connecting([pageOf(untrashed(1), null, { field: "issues", headers: budgets(SPENT) })])
    const whole = await listed(atItsEnd.connector, "issues:t1")

    // One request short of half of 2,500 is back in 1,440 ms, and one point short of half of 3,000,000 in 1.2 ms. The page
    // that was read before the limit is yielded, and its cursor is where the listing goes on.
    expect(outcomes).toEqual([
      [2, 2, undefined],
      [1, 1, { retryAt: NOW + 1_440, resource: null }],
      [2, 2, undefined],
      [1, 1, { retryAt: NOW + 2, resource: null }],
      [2, 2, undefined],
      [1, 1, { retryAt: NOW + 2, resource: null }]
    ])
    expect(whole).toMatchObject({ pages: [{ ids: [issueRef(1)] }], failure: undefined })
  })

  // A listing that is taken up again is a call of its own: held only after a page of its own, each such call would spend a page first.
  test("asks for no first page where an earlier call left less than half of a budget, and lists once the half is back", async () => {
    const replies = [teamsPage([ENG], null, budgets(SPENT)), pageOf(untrashed(1), null, { field: "issues" })]
    const { platform, connector } = connecting(replies)

    await connector.check(NEVER)
    const outcomes: unknown[] = []
    for (const ms of [0, 1_801_439, 1]) {
      platform.clock.advance(ms)
      const { pages, failure } = await listed(connector, "issues:t1")
      outcomes.push([pages.length, platform.http.requests.length, limitOf(failure)])
    }

    // Of 2,500 requests with none left, half and one more are back 1,801,440 ms after the reply that said so.
    const held = { retryAt: NOW + 1_801_440, resource: null }
    expect(outcomes).toEqual([
      [0, 1, held],
      [0, 1, held],
      [1, 2, undefined]
    ])
  })

  test("judges a stream's name before anything is asked", async () => {
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      return Promise.resolve(KEY)
    }
    const { platform, connector } = connecting([pageOf(untrashed(1), null, { field: "issues" })], { apiKey })

    const { pages, failure } = await listed(connector, "issues:t9")

    expect(failure).toBeInstanceOf(StreamGoneError)
    expect([pages, platform.http.requests, keysAsked]).toEqual([[], [], 0])
  })

  test("passes on that no key is held, and a stop", async () => {
    const notHeld = new SecretNotHeldError("apiKey")
    const reason = new Error("paused")
    const stopped = new AbortController()
    stopped.abort(reason)
    const page = pageOf(untrashed(1), null, { field: "issues" })
    const keyless = connecting([page], { apiKey: () => Promise.reject(notHeld) })
    const calledOff = connecting([page])

    const listings = [await listed(keyless.connector, "issues:t1"), await listed(calledOff.connector, "issues:t1", null, stopped.signal)]

    expect(listings).toEqual([
      { pages: [], failure: notHeld },
      { pages: [], failure: reason }
    ])
    expect([keyless.platform.http.requests, calledOff.platform.http.requests]).toEqual([[], []])
  })
})

describe("a read by id through the Linear connector", () => {
  test("asks for the items by Linear's own ids, in the order handed, 50 at a time", async () => {
    // Handed from the newest number down, so that an order of the connector's own would show.
    const numbers = Array.from({ length: 51 }, (_, at) => 51 - at)
    const nodes = numbers.map((number) => numbered(number))
    const { platform, connector } = connecting([byIds("issues", nodes.slice(0, 50)), byIds("issues", nodes.slice(50))])

    const reading = await fetched(connector, "issues:t1", numbers.map(issueRef))

    // An id goes out as Linear knows it: without the word that an object's id begins with.
    expect(askedOf(platform)).toEqual([issuesByIds(...numbers.slice(0, 50)), issuesByIds(1)])
    expect(reading).toStrictEqual({ events: nodes.map((node) => polled(node)), gone: [], failures: [], at: SENT })
  })

  test("answers a live item with its event, marked as polled", async () => {
    const [anIssue, aComment, aProject, aPerson] = [issue(), comment({ user: MEMBER }), project(), person()]
    const cases: Array<[stream: string, field: Field, node: { id: string }, item: ItemRef, event: SourceEvent]> = [
      ["issues:t1", "issues", anIssue, { objectId: `issue:${anIssue.id}`, kind: "issue" }, polled(anIssue)],
      [
        "comments:t1",
        "comments",
        aComment,
        { objectId: `comment:${aComment.id}`, kind: "comment" },
        commentEvent(aComment, "public", "poll")
      ],
      ["projects:t1", "projects", aProject, { objectId: `project:${aProject.id}`, kind: "document" }, projectEvent(aProject, "poll")],
      ["people", "users", aPerson, { objectId: `linear:user:${aPerson.id}`, kind: "person" }, personEvent(aPerson, "poll")]
    ]

    const asked: string[] = []
    const readings: Reading[] = []
    for (const [stream, field, node, item] of cases) {
      const { platform, connector } = connecting([byIds(field, [node])])
      readings.push(await fetched(connector, stream, [item]))
      asked.push(...askedOf(platform))
    }

    // A team's stream asks in the team's scope. The people are the workspace's: their query names no team, and its reply holds none.
    expect(asked).toEqual([
      asking("IssuesByIds", { team: "t1", ids: [anIssue.id], first: 1 }),
      asking("CommentsByIds", { team: "t1", ids: [aComment.id], first: 1 }),
      asking("ProjectsByIds", { team: "t1", ids: [aProject.id], first: 1 }),
      asking("UsersByIds", { ids: [aPerson.id], first: 1 })
    ])
    expect(readings).toStrictEqual(cases.map(([, , , , event]) => ({ events: [event], gone: [], failures: [], at: SENT })))
    expect(readings.flatMap(({ events }) => events.map(({ via }) => via))).toEqual(["poll", "poll", "poll", "poll"])
  })

  test("labels an issue and a comment by the team's visibility, as the reply by id shows it", async () => {
    const labels: unknown[] = []
    for (const visibility of ["public", "restricted", "private", "secret"]) {
      const ofIssues = connecting([byIds("issues", [numbered(1)], { teams: shown(visibility) })])
      const ofComments = connecting([byIds("comments", [comment({ id: idOf(1) })], { teams: shown(visibility) })])
      const readings = [
        await fetched(ofIssues.connector, "issues:t1", [issueRef(1)]),
        await fetched(ofComments.connector, "comments:t1", [{ objectId: `comment:${idOf(1)}`, kind: "comment" }])
      ]
      labels.push([visibility, ...readings.flatMap(({ events }) => events.map((event) => event.visibility))])
    }

    expect(labels).toEqual([
      ["public", "public", "public"],
      ["restricted", "private", "private"],
      ["private", "private", "private"],
      ["secret", "private", "private"]
    ])
  })

  test("calls an item deleted only on Linear's word, and one it is not shown hidden", async () => {
    const [live, trashed, binned] = [numbered(1), numbered(2, { trashed: true }), project({ trashed: true })]
    const ofIssues = connecting([byIds("issues", [live, trashed])])
    const ofProjects = connecting([byIds("projects", [binned])])

    const issues = await fetched(ofIssues.connector, "issues:t1", [issueRef(1), issueRef(2), issueRef(3)])
    const projects = await fetched(ofProjects.connector, "projects:t1", [{ objectId: `project:${binned.id}`, kind: "document" }])

    // The trash is Linear's only word for a deletion. An id it does not return may have moved to another team, or out of the key's reach.
    expect(issues).toStrictEqual({
      events: [polled(live)],
      gone: [
        { objectId: `issue:${idOf(2)}`, kind: "issue", how: "deleted" },
        { objectId: `issue:${idOf(3)}`, kind: "issue", how: "hidden" }
      ],
      failures: [],
      at: SENT
    })
    expect(projects).toStrictEqual({
      events: [],
      gone: [{ objectId: `project:${binned.id}`, kind: "document", how: "deleted" }],
      failures: [],
      at: SENT
    })
  })

  test("hides a bot's comment and a comment on a trashed issue that Linear still returns", async () => {
    const [members, apps, credited, outsiders, onTrashed] = [
      comment({ id: idOf(1), user: MEMBER }),
      comment({ id: idOf(2), user: APP }),
      comment({ id: idOf(3), botActor: CREDITED }),
      comment({ id: idOf(4), externalUser: OUTSIDER, botActor: CREDITED }),
      comment({ id: idOf(5), user: MEMBER, issue: { trashed: true } })
    ]
    // The list says it goes on, so nothing is hidden for being missing: each of the three is hidden because Linear returned it.
    const { connector } = connecting([byIds("comments", [members, apps, credited, outsiders, onTrashed], { more: true })])
    const ref = (number: number): ItemRef => ({ objectId: `comment:${idOf(number)}`, kind: "comment" })

    const reading = await fetched(connector, "comments:t1", [1, 2, 3, 4, 5, 6].map(ref))

    expect(reading).toStrictEqual({
      events: [commentEvent(members, "public", "poll"), commentEvent(outsiders, "public", "poll")],
      gone: [2, 3, 5].map((number) => ({ ...ref(number), how: "hidden" })),
      failures: [{ source: "linear", kind: "comment", objectId: `comment:${idOf(6)}`, reason: "unanswered" }],
      at: SENT
    })
  })

  test("calls a trashed item deleted and hides a comment that is left unread, though the item does not fit otherwise", async () => {
    // In the trash a quarter of a second after its reply's own second: the reading that removes it is dated no earlier than that.
    const trashed = { ...numbered(1, { trashed: true, updatedAt: "2026-10-10T10:00:00.250Z" }), priorityLabel: null }
    const binned = { ...project({ trashed: true }), description: null }
    const onTrashed = { ...comment({ id: idOf(5), user: MEMBER, issue: { trashed: true } }), body: null }
    const ofIssues = connecting([byIds("issues", [trashed, numbered(2)])])
    const ofProjects = connecting([byIds("projects", [binned])])
    // The list says it goes on, so the comment is hidden because Linear returned it, and not for being missing.
    const ofComments = connecting([byIds("comments", [onTrashed], { more: true })])

    const issues = await fetched(ofIssues.connector, "issues:t1", [issueRef(1), issueRef(2)])
    const projects = await fetched(ofProjects.connector, "projects:t1", [{ objectId: `project:${binned.id}`, kind: "document" }])
    const comments = await fetched(ofComments.connector, "comments:t1", [{ objectId: `comment:${idOf(5)}`, kind: "comment" }])

    expect(issues).toStrictEqual({
      events: [polled(numbered(2))],
      gone: [{ objectId: `issue:${idOf(1)}`, kind: "issue", how: "deleted" }],
      failures: [],
      at: "2026-10-10T10:00:00.250Z"
    })
    expect(projects).toStrictEqual({
      events: [],
      gone: [{ objectId: `project:${binned.id}`, kind: "document", how: "deleted" }],
      failures: [],
      at: SENT
    })
    expect(comments).toStrictEqual({
      events: [],
      gone: [{ objectId: `comment:${idOf(5)}`, kind: "comment", how: "hidden" }],
      failures: [],
      at: SENT
    })
  })

  test("calls nothing hidden on a list that says it goes on", async () => {
    const { connector } = connecting([byIds("issues", [numbered(1)], { more: true })])

    const reading = await fetched(connector, "issues:t1", [issueRef(1), issueRef(2)])

    expect(reading).toStrictEqual({
      events: [polled(numbered(1))],
      gone: [],
      failures: [{ source: "linear", kind: "issue", objectId: `issue:${idOf(2)}`, reason: "unanswered" }],
      at: SENT
    })
  })

  test("calls nothing hidden on a list that holds an item which tells no id of its own", async () => {
    const readings: Reading[] = []
    for (const id of [7, ""]) {
      const { connector } = connecting([byIds("issues", [{ ...numbered(1), id }])])
      readings.push(await fetched(connector, "issues:t1", [issueRef(1), issueRef(2)]))
    }

    // The item may be either of the two that were asked for, so neither is known to be missing.
    const unreadable = {
      events: [],
      gone: [],
      failures: [
        { source: "linear", kind: "issue", objectId: "issue:unknown", reason: "schema_drift" },
        { source: "linear", kind: "issue", objectId: `issue:${idOf(1)}`, reason: "unanswered" },
        { source: "linear", kind: "issue", objectId: `issue:${idOf(2)}`, reason: "unanswered" }
      ],
      at: SENT
    }
    expect(readings).toStrictEqual([unreadable, unreadable])
  })

  test("answers an item that does not fit with a failure under its id, and goes on to say what became of the rest", async () => {
    const undated = { ...numbered(1), updatedAt: "yesterday" }
    const { connector } = connecting([byIds("issues", [undated, numbered(2)])])

    const reading = await fetched(connector, "issues:t1", [issueRef(1), issueRef(2), issueRef(3)])

    expect(reading).toStrictEqual({
      events: [polled(numbered(2))],
      gone: [{ objectId: `issue:${idOf(3)}`, kind: "issue", how: "hidden" }],
      failures: [{ source: "linear", kind: "issue", objectId: `issue:${idOf(1)}`, reason: "schema_drift" }],
      at: SENT
    })
  })

  test("calls everything hidden when the key no longer shows the team", async () => {
    const notShown = { nodes: [], pageInfo: { hasNextPage: false } }
    // Whatever such a reply holds beside its empty list of teams, nothing is made of it: no event, and no request for a history.
    const { platform, connector } = connecting([byIds("issues", needy(1, 1), { teams: notShown })])

    const reading = await fetched(connector, "issues:t1", [issueRef(1), issueRef(2)])

    expect(reading).toStrictEqual({
      events: [],
      gone: [
        { objectId: `issue:${idOf(1)}`, kind: "issue", how: "hidden" },
        { objectId: `issue:${idOf(2)}`, kind: "issue", how: "hidden" }
      ],
      failures: [],
      at: SENT
    })
    expect(platform.http.requests).toHaveLength(1)
  })

  test("rejects, and hides nothing, when the list of teams is empty and says it goes on", async () => {
    const { connector } = connecting([byIds("issues", [], { teams: { nodes: [], pageInfo: { hasNextPage: true } } })])

    const failure = await failureOf(fetched(connector, "issues:t1", [issueRef(1)]))

    expect(failure).toMatchObject({ code: "schema_drift", path: "data.teams.pageInfo.hasNextPage" })
  })

  test("does not ask for an item that is not the stream's", async () => {
    // A comment, an id without the word of an issue's, the word alone, and an issue's id under another kind.
    const strays: ItemRef[] = [
      { objectId: `comment:${idOf(2)}`, kind: "comment" },
      { objectId: idOf(3), kind: "issue" },
      { objectId: "issue:", kind: "issue" },
      { objectId: `issue:${idOf(4)}`, kind: "comment" }
    ]
    const mixed = connecting([byIds("issues", [numbered(1)])])
    const straysAlone = connecting([byIds("issues", [])])
    const nothing = connecting([byIds("issues", [])])

    const reading = await fetched(mixed.connector, "issues:t1", [...strays.slice(0, 2), issueRef(1), ...strays.slice(2)])
    const readings = [await fetched(straysAlone.connector, "issues:t1", strays), await fetched(nothing.connector, "issues:t1", [])]

    const failures = strays.map(({ kind, objectId }) => ({ source: "linear", kind, objectId, reason: "not_of_stream" }))
    expect(askedOf(mixed.platform)).toEqual([issuesByIds(1)])
    expect(reading).toStrictEqual({ events: [polled(numbered(1))], gone: [], failures, at: SENT })
    // A call that asks Linear nothing holds nothing to time.
    expect(readings).toStrictEqual([
      { events: [], gone: [], failures, at: "1970-01-01T00:00:00.000Z" },
      { events: [], gone: [], failures: [], at: "1970-01-01T00:00:00.000Z" }
    ])
    expect([straysAlone.platform.http.requests, nothing.platform.http.requests]).toEqual([[], []])
  })

  test("times a reading by Linear's clock, or by its newest event when that is later", async () => {
    const changedAt = (number: number, updatedAt: string, rest: Partial<IssueNode> = {}): IssueNode =>
      numbered(number, { updatedAt, ...rest })
    const dated = (nodes: unknown[], date: string): RecordedResponse => byIds("issues", nodes, { headers: { date } })
    const fifty = Array.from({ length: 50 }, (_, at) => numbered(at + 1))
    const replies: RecordedResponse[][] = [
      [byIds("issues", [changedAt(1, "2026-10-10T09:30:00.000Z")])],
      [byIds("issues", [changedAt(1, "2026-10-10T10:00:00.250Z"), changedAt(2, "2026-10-10T09:59:59.000Z")])],
      // An issue that went into the trash in the second its reply was sent in: its removal is dated no earlier than that.
      [byIds("issues", [changedAt(1, "2026-10-10T10:00:00.250Z", { trashed: true })])],
      [dated(fifty, "Sat, 10 Oct 2026 10:00:02 GMT"), dated([numbered(51)], "Sat, 10 Oct 2026 10:00:01 GMT")],
      [dated(fifty, "Sat, 10 Oct 2026 10:00:01 GMT"), dated([numbered(51)], "Sat, 10 Oct 2026 10:00:02 GMT")]
    ]

    const times: string[] = []
    for (const [index, played] of replies.entries()) {
      const items = Array.from({ length: index < 3 ? 2 : 51 }, (_, at) => issueRef(at + 1))
      times.push((await fetched(connecting(played).connector, "issues:t1", items)).at)
    }

    // Linear's clock tells whole seconds, so an item can be newer than its reply says it was sent. The tests' own clock stands
    // two months later, and no reading is timed by it.
    expect(times).toEqual([
      "2026-10-10T10:00:00.000Z",
      "2026-10-10T10:00:00.250Z",
      "2026-10-10T10:00:00.250Z",
      "2026-10-10T10:00:02.000Z",
      "2026-10-10T10:00:02.000Z"
    ])
  })

  test("ends as schema_drift at headers.date when a reply by id says no time", async () => {
    const notShown = { nodes: [], pageInfo: { hasNextPage: false } }
    const replies = [
      byIds("issues", [numbered(1)], { headers: {} }),
      byIds("issues", [numbered(1)], { headers: { date: "yesterday" } }),
      // What is hidden is dated by the reading as well.
      byIds("issues", [], { teams: notShown, headers: {} })
    ]

    const failures: unknown[] = []
    for (const reply of replies) failures.push(await failureOf(fetched(connecting([reply]).connector, "issues:t1", [issueRef(1)])))

    // With no time of Linear's own a reading could only be timed by this Mac's clock, and no removal is dated by that.
    const drift = { code: "schema_drift", path: "headers.date" }
    expect(failures).toMatchObject([drift, drift, drift])
  })

  test("reads a long history and names inside the same twenty requests", async () => {
    const handover = entry({ id: idOf(601), toAssigneeId: BRAM.id })
    const move = entry({ id: idOf(602), createdAt: "2026-10-07T16:00:00.000Z", fromStateId: BACKLOG.id, toStateId: TODO.id })
    const long = numbered(1, { history: historyOf([handover], AFTER) })
    // Only the reply to the query by id tells a time: those to the requests it leads to are not asked for one.
    const replies = [byIds("issues", [long]), further(long.id, historyOf([move])), userNames([BRAM]), stateNames([BACKLOG])]
    const { platform, connector } = connecting(replies)

    const reading = await fetched(connector, "issues:t1", [issueRef(1)])

    expect(askedOf(platform)).toEqual([
      issuesByIds(1),
      asking("IssueHistory", { id: long.id, after: AFTER }),
      asking("UserNames", { ids: [BRAM.id], first: 1 }),
      asking("StateNames", { ids: [BACKLOG.id], first: 1 })
    ])
    expect(reading).toStrictEqual({ events: [polled(long, [handover, move], [BRAM], [TODO, BACKLOG])], gone: [], failures: [], at: SENT })
  })

  test("asks once in a call for a name that two of its requests by id hold", async () => {
    const handover = [entry({ toAssigneeId: BRAM.id })]
    // The first and the last of 51 issues were each handed to Bram, and the two are asked for in two requests by id.
    const [first, last] = [numbered(1, { history: historyOf(handover) }), numbered(51, { history: historyOf(handover) })]
    const between = Array.from({ length: 49 }, (_, at) => numbered(at + 2))
    const { platform, connector } = connecting([byIds("issues", [first, ...between]), userNames([BRAM]), byIds("issues", [last])])
    const items = Array.from({ length: 51 }, (_, at) => issueRef(at + 1))

    const reading = await fetched(connector, "issues:t1", items)

    expect(askedOf(platform).map((request) => request.split(" ")[0])).toEqual(["IssuesByIds", "UserNames", "IssuesByIds"])
    expect([reading.events.at(0), reading.events.at(-1)]).toEqual([polled(first, handover, [BRAM]), polled(last, handover, [BRAM])])
  })

  test("counts each request by id as the first of twenty: seventeen histories fit beside it and the two kept for names", async () => {
    const late = entry({ toDueDate: "2026-10-30" })
    const rest = (issues: IssueNode[]): RecordedResponse[] => issues.map(({ id }) => further(id, historyOf([late])))
    const eighteen = needy(1, 18)
    const one = connecting([byIds("issues", eighteen), ...rest(eighteen.slice(0, 17))])
    // 51 issues are two requests by id. Seventeen of the first fifty need a request more, and so does the one of the second.
    const [first, second] = [[...needy(1, 17), ...Array.from({ length: 33 }, (_, at) => numbered(18 + at))], needy(51, 1)]
    const two = connecting([byIds("issues", first), ...rest(first.slice(0, 17)), byIds("issues", second), ...rest(second)])

    const cut = await fetched(
      one.connector,
      "issues:t1",
      eighteen.map((_, at) => issueRef(at + 1))
    )
    const whole = await fetched(
      two.connector,
      "issues:t1",
      Array.from({ length: 51 }, (_, at) => issueRef(at + 1))
    )

    expect([cut.events.length, cut.failures]).toEqual([
      17,
      [{ source: "linear", kind: "issue", objectId: `issue:${idOf(18)}`, reason: "history_unread" }]
    ])
    expect(one.platform.http.requests).toHaveLength(18)
    // Counted from the call's first request, the history of the fifty-first issue would be the twentieth request, and left unread.
    expect([whole.events.length, whole.failures]).toEqual([51, []])
    expect(two.platform.http.requests).toHaveLength(20)
  })

  // A reading hands back no time to wait until, as a batch does: the call ends the way a limit of Linear's own ends it.
  test("keeps half of each budget between two requests by id, and ends as rate_limited at the time the half is back", async () => {
    const nodes = Array.from({ length: 51 }, (_, at) => numbered(at + 1))
    const items = nodes.map((_, at) => issueRef(at + 1))
    // A request for issues by id costs 2,985 points: half of 3,000,000 stay with exactly that many more.
    const cases: Array<Partial<typeof SPENT>> = [
      { requests: 1_251 },
      { requests: 1_250 },
      { complexity: 1_502_985 },
      { complexity: 1_502_984 }
    ]

    const outcomes: unknown[] = []
    for (const left of cases) {
      const first = byIds("issues", nodes.slice(0, 50), { headers: { date: DATE, ...budgets(left) } })
      const { platform, connector } = connecting([first, byIds("issues", nodes.slice(50))])
      const failure = await failureOf(fetched(connector, "issues:t1", items))
      const limit = failure instanceof RateLimitedError ? { retryAt: failure.retryAt, resource: failure.resource } : failure
      outcomes.push([platform.http.requests.length, limit])
    }
    // Fifty items are one request by id: there is none to hold back, whatever its reply leaves.
    const single = connecting([byIds("issues", nodes.slice(0, 50), { headers: { date: DATE, ...budgets(SPENT) } })])
    const whole = await fetched(single.connector, "issues:t1", items.slice(0, 50))

    expect(outcomes).toEqual([
      [2, undefined],
      [1, { retryAt: NOW + 1_440, resource: null }],
      [2, undefined],
      [1, { retryAt: NOW + 2, resource: null }]
    ])
    expect(whole.events).toHaveLength(50)
  })

  // The longest a call is held: with nothing left of either budget, a request for issues by id waits half an hour and the
  // share of its own 2,985 points, 1,803,582 ms. Both resets are an hour from the clock, so both remainders were said at it.
  test("asks nothing where an earlier call left less than half of a budget, and reads once the half is back", async () => {
    const spent = { ...budgets(SPENT), "x-ratelimit-complexity-reset": String(NOW + HOUR_MS) }
    const { platform, connector } = connecting([teamsPage([ENG], null, spent), byIds("issues", [numbered(1)])])

    await connector.check(NEVER)
    const outcomes: unknown[] = []
    for (const ms of [0, 1_803_581]) {
      platform.clock.advance(ms)
      const failure = await failureOf(fetched(connector, "issues:t1", [issueRef(1)]))
      outcomes.push([platform.http.requests.length, limitOf(failure)])
    }
    platform.clock.advance(1)
    const reading = await fetched(connector, "issues:t1", [issueRef(1)])

    const held = { retryAt: NOW + 1_803_582, resource: null }
    expect(outcomes).toEqual([
      [1, held],
      [1, held]
    ])
    expect(reading.events).toEqual([polled(numbered(1))])
    expect(platform.http.requests).toHaveLength(2)
  })

  // Fifty items are one request by id: a rule that stood only between two requests of one call would never hold a caller
  // that reads fifty items a call, one call after another.
  test("is refused before it asks for 50 items where the read before left less than half, and reads at the time it was told", async () => {
    const nodes = Array.from({ length: 100 }, (_, at) => numbered(at + 1))
    const items = nodes.map((_, at) => issueRef(at + 1))
    // The first read's reply leaves 1,250 of 2,500 requests: the next request would leave one less than half.
    const short = { date: DATE, ...budgets({ requests: 1_250 }) }
    const { platform, connector } = connecting([byIds("issues", nodes.slice(0, 50), { headers: short }), byIds("issues", nodes.slice(50))])

    const read = await fetched(connector, "issues:t1", items.slice(0, 50))
    const outcomes: unknown[] = []
    for (const ms of [0, 1_439]) {
      platform.clock.advance(ms)
      const failure = await failureOf(fetched(connector, "issues:t1", items.slice(50)))
      outcomes.push([platform.http.requests.length, limitOf(failure)])
    }
    platform.clock.advance(1)
    const readLater = await fetched(connector, "issues:t1", items.slice(50))

    // One request short of half is back 1,440 ms after the reply that left it so.
    const held = { retryAt: NOW + 1_440, resource: null }
    expect(outcomes).toEqual([
      [1, held],
      [1, held]
    ])
    expect([read.events.length, readLater.events.length]).toEqual([50, 50])
    expect(askedOf(platform).map((request) => request.split(" ")[0])).toEqual(["IssuesByIds", "IssuesByIds"])
  })

  test("judges a stream's name before anything is asked", async () => {
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      return Promise.resolve(KEY)
    }
    const { platform, connector } = connecting([byIds("issues", [numbered(1)])], { apiKey })

    const failure = await failureOf(fetched(connector, "issues:t9", [issueRef(1)]))

    expect(failure).toBeInstanceOf(StreamGoneError)
    expect([platform.http.requests, keysAsked]).toEqual([[], 0])
  })

  test("passes on that no key is held, and a stop", async () => {
    const notHeld = new SecretNotHeldError("apiKey")
    const reason = new Error("paused")
    const stopped = new AbortController()
    stopped.abort(reason)
    const keyless = connecting([byIds("issues", [numbered(1)])], { apiKey: () => Promise.reject(notHeld) })
    const calledOff = connecting([byIds("issues", [numbered(1)])])
    // The stop comes as the key is asked for a second time: after the request by id, before the rest of its issue's history.
    const stoppedLater = new AbortController()
    let keysAsked = 0
    const apiKey = (): Promise<string> => {
      keysAsked += 1
      if (keysAsked === 2) stoppedLater.abort(reason)
      return Promise.resolve(KEY)
    }
    const midItems = connecting([byIds("issues", needy(1, 1)), further(idOf(1), historyOf())], { apiKey })

    const failures = [
      await failureOf(fetched(keyless.connector, "issues:t1", [issueRef(1)])),
      await failureOf(fetched(calledOff.connector, "issues:t1", [issueRef(1)], stopped.signal)),
      await failureOf(fetched(midItems.connector, "issues:t1", [issueRef(1)], stoppedLater.signal))
    ]

    expect(failures).toEqual([notHeld, reason, reason])
    expect([keyless.platform.http.requests, calledOff.platform.http.requests]).toEqual([[], []])
    expect(midItems.platform.http.requests).toHaveLength(1)
  })
})
