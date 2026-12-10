import { inspect } from "node:util"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, Connector, Cursor, IdPage, ItemRef, Reading } from "../../../src/connectors/contract"
import { GITHUB_RATE_PROFILE } from "../../../src/connectors/github/client"
import { createGithubConnector, githubOptionsSchema, type GithubConnectorOptions } from "../../../src/connectors/github/index"
import { CONNECTORS, createConnector, type ConnectorOptions } from "../../../src/connectors/registry"
import { HostNotAllowedError } from "../../../src/platform/http"
import { createTestPlatform, type RecordedExchange, type TestPlatform } from "../../../src/testing/index"
import {
  askedOf,
  failureOf,
  get,
  json,
  NEVER,
  platformOn,
  REPOSITORY_PATH,
  REPOSITORY_REPLY,
  STAND_IN,
  timeline,
  TOKEN,
  turns,
  wordOf
} from "./scripted"
import { commentRow, issueRow, MAYA, REPOSITORY, reviewCommentRow } from "./support"

/** The address each list is asked at when it is read from its start, a hundred rows a page. */
const ISSUES_LIST = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100"
const COMMENTS_LIST = "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100"
const REVIEW_COMMENTS_LIST = "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100"
/** The address two of the lists are asked at when their streams are listed. */
const ISSUES_LISTING = "/repositories/7001/issues?state=all&sort=created&direction=asc&per_page=100"
const COMMENTS_LISTING = "/repositories/7001/issues/comments?sort=created&direction=asc&per_page=100"
const USER = "/user"
const REPOSITORIES = "/user/repos?per_page=100&sort=full_name"
/** Where the window of a read ends unless a test names another moment: where the tests' clock stands. */
const END = "2026-10-10T10:00:00.000Z"
/** Who the made-up token acts as. */
const ME = { id: 4101, login: "mokafor" }
/** A second repository the made-up token reads, which GitHub lists before the first. */
const BILLING_WEB = { id: 7002, full_name: "tallybrook/billing-web", private: false }
/** A comment on the made-up issue, and the second it was written in as GitHub writes it. */
const COMMENT = commentRow(9001, "2026-10-10T09:01:30Z")
const COMMENTED = "2026-10-10T09:01:30Z"
/** The header in which GitHub says when it sent a reply: a read by id takes its time from it. */
const SENT = { date: "Sat, 10 Oct 2026 10:00:00 GMT" }
/** A made-up text, put where GitHub writes a sentence of its own: nothing of it may be repeated. */
const PLANTED = "sorrel-wharf opens at six"

/** Where a comment on an issue or a pull request is asked for by id. */
function commentAt(id: number): string {
  return `/repositories/7001/issues/comments/${id}`
}

/** The two addresses a check tries a token's permissions at, on the repository of that id. */
function probesOf(repositoryId: number): string[] {
  return [`/repositories/${repositoryId}/issues?state=all&per_page=1`, `/repositories/${repositoryId}/pulls/comments?per_page=1`]
}

/** What GitHub answers a check of a token that reads both repositories and lacks nothing, its permissions tried on `probed`. */
function checkReplies(probed: number, base?: string): RecordedExchange[] {
  return [
    get(USER, json(200, ME), base),
    get(REPOSITORIES, json(200, [BILLING_WEB, REPOSITORY]), base),
    ...probesOf(probed).map((path) => get(path, json(200, []), base))
  ]
}

/** What GitHub answers a first read of a list that holds the one comment: the list, the repository, and the list from the cursor. */
function commentsRead(list = COMMENTS_LIST, base?: string): RecordedExchange[] {
  return [
    get(list, json(200, [COMMENT]), base),
    get(REPOSITORY_PATH, json(200, REPOSITORY), base),
    get(`${list}&since=${COMMENTED}`, json(200, [COMMENT]), base)
  ]
}

interface Built {
  platform: TestPlatform
  connector: Connector
}

/**
 * GitHub's connector on a platform that plays `recordings` back, for an account that holds the made-up token and reads all
 * of the made-up repository, unless `rest` says otherwise.
 */
function connectorOn(recordings: RecordedExchange[], rest: Partial<GithubConnectorOptions> = {}): Built {
  const platform = platformOn(recordings)
  const { http, clock, logger } = platform
  const token = (): Promise<string> => Promise.resolve(TOKEN)
  return { platform, connector: createGithubConnector({ http, clock, logger, token, repositories: ["7001"], since: null, ...rest }) }
}

/** What the registry builds a connector from: a platform's seams, an account's configuration, and the made-up token for any slot. */
function builtFrom({ files, http, sockets, workers, clock, logger }: TestPlatform, config: unknown): ConnectorOptions {
  return { config, files, http, sockets, workers, clock, logger, secret: () => Promise.resolve(TOKEN) }
}

/** An account's configuration: the repositories it chose, no since, and its options. */
function configOf(containers: string[], options: unknown = {}): unknown {
  return { containers, since: null, options }
}

/** Every batch of a read of `stream`, from no cursor and in a window that ends where the clock stands unless told otherwise. */
async function synced(connector: Connector, stream: string, cursor: Cursor | null = null, end = END, signal = NEVER): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of connector.sync(stream, cursor, { end }, signal)) batches.push(batch)
  return batches
}

/** What asking for `items` of `stream` by id comes to. */
async function fetched(connector: Connector, stream: string, items: ItemRef[], signal = NEVER): Promise<Reading> {
  if (connector.fetch === undefined) throw new Error("the connector answers nothing by id")
  return connector.fetch(stream, items, signal)
}

/** Every page of a listing of `stream`. */
async function listed(connector: Connector, stream: string, cursor: Cursor | null = null, signal = NEVER): Promise<IdPage[]> {
  if (connector.listIds === undefined) throw new Error("the connector lists nothing")
  const pages: IdPage[] = []
  for await (const page of connector.listIds(stream, cursor, signal)) pages.push(page)
  return pages
}

/** The ids of what some batches or a reading store, in their order, the people left out. */
function idsOf(events: Batch["events"]): string[] {
  return events.filter((event) => event.kind !== "person").map((event) => event.objectId)
}

/** What a read ends as, in a word: `thrown at the call` where the call itself throws, before there is a promise to reject. */
async function endOf(read: () => PromiseLike<unknown> | undefined): Promise<unknown> {
  let reading: PromiseLike<unknown> | undefined
  try {
    reading = read()
  } catch {
    return "thrown at the call"
  }
  return wordOf(await failureOf(Promise.resolve(reading)))
}

describe("the GitHub connector", () => {
  test("says what it is: its source, what it lists and how often it is polled", () => {
    const { connector } = connectorOn([])

    expect(connector.source).toBe("github")
    expect(connector.capabilities).toStrictEqual({
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["issue", "pull_request", "comment"],
      pollSeconds: 120
    })
    // It answers by id and lists what a stream holds, and nothing is pushed to it.
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["function", "function", "undefined"])
  })

  test("names three streams for each repository it reads, in the order chosen, and asks nothing for them", async () => {
    // A container that is no repository's id gives no stream: only digits ever reach an address.
    const { platform, connector } = connectorOn([], { repositories: ["7002", "tallybrook/ledger-service", "7001"] })

    const streams = await connector.streams()
    const answered = [...streams]
    // The list is the caller's own: emptied, it takes nothing from what the connector reads.
    streams.length = 0

    expect(answered).toEqual([
      "7002/issues",
      "7002/comments",
      "7002/review_comments",
      "7001/issues",
      "7001/comments",
      "7001/review_comments"
    ])
    expect(await connector.streams()).toEqual(answered)
    expect(platform.http.requests).toEqual([])
  })

  test("takes a page size from 1 to 100, and no other option", () => {
    const taken = [{}, { pageSize: 1 }, { pageSize: 3 }, { pageSize: 100 }]
    const refused: Array<[options: unknown, fault: string]> = [
      [{ pageSize: 0 }, "options.pageSize: too_small"],
      [{ pageSize: -3 }, "options.pageSize: too_small"],
      [{ pageSize: 101 }, "options.pageSize: too_big"],
      [{ pageSize: 2.5 }, "options.pageSize: invalid_type"],
      [{ pageSize: "3" }, "options.pageSize: invalid_type"],
      [{ pageSize: null }, "options.pageSize: invalid_type"],
      // No option names an owner or a repository: the token says what an account reads, and the account chooses among that.
      [{ owner: "tallybrook" }, "options: unrecognized_keys"],
      [{ repositories: ["tallybrook/ledger-service"] }, "options: unrecognized_keys"],
      [{ pageSize: 3, perPage: 3 }, "options: unrecognized_keys"]
    ]
    /** What the registry refuses a just-connected account of these options with, or undefined when it builds its connector. */
    const refusalOf = (options: unknown): unknown => {
      try {
        createConnector(CONNECTORS, "github", builtFrom(platformOn([]), configOf([], options)))
      } catch (err) {
        return err
      }
      return undefined
    }

    expect(taken.map((options) => githubOptionsSchema.safeParse(options).success)).toEqual(taken.map(() => true))
    expect(refused.map(([options]) => githubOptionsSchema.safeParse(options).success)).toEqual(refused.map(() => false))
    // The registry holds an account's options to that schema, and says where they broke it, never what they held.
    expect(taken.map(refusalOf)).toEqual(taken.map(() => undefined))
    const refusals = refused.map(([options]) => refusalOf(options))
    expect(refusals.map((refusal) => refusal instanceof RpcError)).toEqual(refused.map(() => true))
    expect(refusals).toMatchObject(
      refused.map(([, fault]) => ({ code: "invalid_params", message: `the github connector's config is invalid: ${fault}` }))
    )
  })

  test("asks its lists by the page size of its options, and a timeline and the repositories by a hundred", async () => {
    const issue = issueRow(1, "2026-10-10T09:00:00Z")
    const list = "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=3"
    const listing = "/repositories/7001/issues/comments?sort=created&direction=asc&per_page=3"
    const small = connectorOn(
      [
        get(list, json(200, [issue])),
        REPOSITORY_REPLY,
        get(timeline(1), json(200, [])),
        get(`${list}&since=2026-10-10T09:00:00Z`, json(200, [issue])),
        get(listing, json(200, [])),
        ...checkReplies(7001)
      ],
      { pageSize: 3 }
    )
    const plain = connectorOn([get(ISSUES_LIST, json(200, [])), get(COMMENTS_LISTING, json(200, []))])

    await synced(small.connector, "7001/issues")
    await listed(small.connector, "7001/comments")
    await small.connector.check(NEVER)
    await synced(plain.connector, "7001/issues")
    await listed(plain.connector, "7001/comments")

    // The size is for the three lists, read or listed. A timeline's page and a page of repositories hold a hundred whatever it is.
    expect(askedOf(small.platform)).toEqual([
      list,
      REPOSITORY_PATH,
      "/repositories/7001/issues/1/timeline?per_page=100",
      `${list}&since=2026-10-10T09:00:00Z`,
      listing,
      USER,
      "/user/repos?per_page=100&sort=full_name",
      ...probesOf(7001)
    ])
    // With no size among its options, a page of a list holds a hundred rows.
    expect(askedOf(plain.platform)).toEqual([ISSUES_LIST, COMMENTS_LISTING])
  })

  test("reads a list from the account's since, cut to its second, and lists a stream whatever that is", async () => {
    const bounded = `${COMMENTS_LIST}&since=2026-06-01T12:30:45Z`
    const { platform, connector } = connectorOn([get(bounded, json(200, [])), get(COMMENTS_LISTING, json(200, []))], {
      since: "2026-06-01T12:30:45.678Z"
    })

    await synced(connector, "7001/comments")
    await listed(connector, "7001/comments")

    // GitHub takes a time in whole seconds. A listing names every object of its stream: one it left out would look missing.
    expect(askedOf(platform)).toEqual([bounded, COMMENTS_LISTING])
  })

  test("ends each read of a stream that is none of its own as stream_gone, by rejecting and never by a throw at the call", async () => {
    const none = [
      "7001/commits",
      "owner/name/issues",
      "",
      "1000000000000000/issues",
      "7001",
      "7001/issues/",
      "/7001/issues",
      "7001/Issues",
      // Of a repository's form, and of none the account chose: what an account reads is its user's to choose.
      "7002/issues",
      "70010/comments"
    ]
    const { platform, connector } = connectorOn([])
    const item: ItemRef = { objectId: "7001#1", kind: "issue" }

    const ends: unknown[][] = []
    for (const stream of none) {
      ends.push([
        await endOf(() => connector.sync(stream, null, { end: END }, NEVER)[Symbol.asyncIterator]().next()),
        await endOf(() => connector.fetch?.(stream, [item], NEVER)),
        // A read by id for no item at all ends the same: the name is read before anything else.
        await endOf(() => connector.fetch?.(stream, [], NEVER)),
        await endOf(() => connector.listIds?.(stream, null, NEVER)[Symbol.asyncIterator]().next())
      ])
    }

    // A caller that catches what a read rejects with is told: a throw where the read is called would pass it by.
    expect(ends).toEqual(none.map(() => ["stream_gone", "stream_gone", "stream_gone", "stream_gone"]))
    expect(platform.http.requests).toEqual([])
    // Once the account has chosen the second repository, its streams are read like the first's.
    const both = connectorOn([get(ISSUES_LIST.replace("7001", "7002"), json(200, []))], { repositories: ["7001", "7002"] })
    await synced(both.connector, "7002/issues")
    expect(askedOf(both.platform)).toEqual([ISSUES_LIST.replace("7001", "7002")])
  })

  test("is built by the registry from a configuration with nothing chosen, and then has no stream", async () => {
    // What a just-connected account holds: its connector is built for the first check of its token.
    const platform = platformOn(checkReplies(7002))

    const connector = createConnector(CONNECTORS, "github", builtFrom(platform, { containers: [], since: null, options: {} }))
    const streams = await connector.streams()
    const check = await connector.check(NEVER)

    expect(connector.source).toBe("github")
    expect(streams).toEqual([])
    // The check offers what the token reads, and tries its permissions on the first of them.
    expect(check).toStrictEqual({
      problem: null,
      identity: { ref: "github:user:4101", name: "mokafor" },
      missing: [],
      containers: [
        { id: "7002", name: "tallybrook/billing-web", visibility: "public" },
        { id: "7001", name: "tallybrook/ledger-service", visibility: "private" }
      ],
      expiresAt: null
    })
    expect(askedOf(platform)).toEqual([USER, REPOSITORIES, ...probesOf(7002)])
    // Beside the connector, the entry declares GitHub's one host, the profile its limits are read by and the options' schema.
    expect(CONNECTORS.github.hosts).toEqual(["api.github.com"])
    expect(CONNECTORS.github.rateProfile).toBe(GITHUB_RATE_PROFILE)
    expect(CONNECTORS.github.optionsSchema).toBe(githubOptionsSchema)
  })

  test("is handed by the registry the repositories an account chose, its since and the page size of its options", async () => {
    const list = "/repositories/7002/issues/comments?sort=updated&direction=asc&per_page=3&since=2026-06-01T00:00:00Z"
    const platform = platformOn([get(list, json(200, []))])
    const config = { containers: ["7002", "7001"], since: "2026-06-01T00:00:00.000Z", options: { pageSize: 3 } }

    const connector = createConnector(CONNECTORS, "github", builtFrom(platform, config))
    await synced(connector, "7002/comments")

    expect(await connector.streams()).toEqual([
      "7002/issues",
      "7002/comments",
      "7002/review_comments",
      "7001/issues",
      "7001/comments",
      "7001/review_comments"
    ])
    expect(askedOf(platform)).toEqual([list])
  })

  test("sends its requests to the address it was handed in place of GitHub's own", async () => {
    // Only the stand-in's host is allowed here, and only its addresses are answered: a request to GitHub's own would be refused.
    const platform = platformOn([...checkReplies(7001, STAND_IN), ...commentsRead(COMMENTS_LIST, STAND_IN)], STAND_IN)

    const connector = createConnector(CONNECTORS, "github", { ...builtFrom(platform, configOf(["7001"])), baseUrl: STAND_IN })
    const check = await connector.check(NEVER)
    const batches = await synced(connector, "7001/comments")

    expect(check.problem).toBeNull()
    expect(idsOf(batches.flatMap((batch) => batch.events))).toEqual(["comment:9001"])
    expect(platform.http.requests.map((request) => request.url)).toEqual(
      [USER, REPOSITORIES, ...probesOf(7001), COMMENTS_LIST, REPOSITORY_PATH, `${COMMENTS_LIST}&since=${COMMENTED}`].map(
        (path) => `http://localhost:4010${path}`
      )
    )
  })

  test("asks its token under the slot token", async () => {
    const platform = platformOn([...checkReplies(7001), ...commentsRead()])
    const asked: string[] = []
    const secret: ConnectorOptions<"github">["secret"] = (slot) => {
      asked.push(slot)
      return Promise.resolve(TOKEN)
    }

    const connector = createConnector(CONNECTORS, "github", { ...builtFrom(platform, configOf(["7001"])), secret })
    // Building a connector asks for no secret: an account is connected before the core is handed its token.
    const atFirst = [...asked]
    await connector.check(NEVER)
    await synced(connector, "7001/comments")

    expect(atFirst).toEqual([])
    // The secret is asked for anew before each request, under the one slot GitHub's accounts have, and sent as a bearer.
    expect(asked).toEqual(Array.from({ length: 7 }, () => "token"))
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual(
      Array.from({ length: 7 }, () => "Bearer made-up-token")
    )
  })

  test("keeps its token out of every log record and every error", async () => {
    const issue = issueRow(1, "2026-10-10T09:00:00Z")
    // A known event in a shape that cannot be read is passed over, and counted in the one log record this connector writes.
    const history = [{ event: "labeled", created_at: "2026-10-10T09:00:00Z", actor: MAYA, label: PLANTED }]
    const { platform, connector } = connectorOn([
      ...checkReplies(7001),
      get(ISSUES_LIST, json(200, [issue])),
      REPOSITORY_REPLY,
      get(timeline(1), json(200, history)),
      get(`${ISSUES_LIST}&since=2026-10-10T09:00:00Z`, json(200, [issue])),
      get("/repositories/7001/issues/1", json(200, issue, SENT)),
      get(timeline(1), json(200, history)),
      get(ISSUES_LISTING, json(200, [issue]))
    ])

    await connector.check(NEVER)
    await synced(connector, "7001/issues")
    await fetched(connector, "7001/issues", [{ objectId: "7001#1", kind: "issue" }])
    await listed(connector, "7001/issues")

    // Every request carried the token. What the reads wrote of themselves is an id and a count.
    expect(platform.http.requests.map((request) => request.headers.authorization)).toEqual(
      Array.from({ length: 11 }, () => "Bearer made-up-token")
    )
    const passedOver = { level: "warn", scope: "github", event: "timeline_events_passed_over", fields: { repository: "7001", count: 1 } }
    expect(platform.logger.records).toEqual([passedOver, passedOver])
    platform.logger.assertNoContent([TOKEN, PLANTED])

    // A token GitHub refuses, a permission it lacks, a source that does not answer and a reply that does not fit.
    const replies = [
      json(401, { message: "Bad credentials" }),
      json(403, { message: PLANTED }),
      json(500, { message: PLANTED }),
      json(200, {}, SENT)
    ]
    const ends: unknown[][] = []
    const said: string[] = []
    for (const reply of replies) {
      const failing = connectorOn([
        get(ISSUES_LIST, reply),
        get("/repositories/7001/issues/1", reply),
        get(ISSUES_LISTING, reply),
        get(USER, reply)
      ])
      const failures = [
        await failureOf(synced(failing.connector, "7001/issues")),
        await failureOf(fetched(failing.connector, "7001/issues", [{ objectId: "7001#1", kind: "issue" }])),
        await failureOf(listed(failing.connector, "7001/issues")),
        await failureOf(failing.connector.check(NEVER))
      ]
      ends.push(failures.map(wordOf))
      said.push(inspect(failures), ...failures.map((failure) => (failure instanceof Error ? `${failure.name}: ${failure.message}` : "")))
      failing.platform.logger.assertNoContent([TOKEN, PLANTED])
      expect(failing.platform.http.requests).toHaveLength(4)
    }
    // A check answers a refused token and a missing permission, and one item's reply that does not fit is that item's failure.
    expect(ends).toEqual([
      ["auth_failed", "auth_failed", "auth_failed", undefined],
      ["forbidden", "forbidden", "forbidden", undefined],
      ["unavailable", "unavailable", "unavailable", "unavailable"],
      ["schema_drift at (root)", undefined, "schema_drift at (root)", "schema_drift at id"]
    ])
    expect(said.filter((text) => text.includes(TOKEN) || text.includes("sorrel"))).toEqual([])
  })

  test("sends nothing while GitHub's host is not allowed, and says so without its token", async () => {
    // No core puts a source's host on its list yet, so this is how every read of an account ends today.
    const platform = createTestPlatform()
    const { http, clock, logger } = platform
    const connector = createGithubConnector({
      http,
      clock,
      logger,
      token: () => Promise.resolve(TOKEN),
      repositories: ["7001"],
      since: null
    })

    const failures = [
      await failureOf(connector.check(NEVER)),
      await failureOf(synced(connector, "7001/issues")),
      await failureOf(fetched(connector, "7001/issues", [{ objectId: "7001#1", kind: "issue" }])),
      await failureOf(listed(connector, "7001/issues"))
    ]

    expect(failures.map((failure) => failure instanceof HostNotAllowedError)).toEqual([true, true, true, true])
    expect(platform.http.requests).toEqual([])
    expect(inspect(failures)).not.toContain(TOKEN)
    platform.logger.assertNoContent([TOKEN])
  })

  test("reads through one row reader: the repository is asked for once by all the reads of a connector", async () => {
    const onDiff = reviewCommentRow(9101, "2026-10-10T09:08:00Z")
    const { platform, connector } = connectorOn([
      ...commentsRead(),
      get(commentAt(9001), json(200, COMMENT, SENT)),
      get(REVIEW_COMMENTS_LIST, json(200, [onDiff])),
      get(`${REVIEW_COMMENTS_LIST}&since=2026-10-10T09:08:00Z`, json(200, [onDiff]))
    ])

    const first = await synced(connector, "7001/comments")
    const reading = await fetched(connector, "7001/comments", [{ objectId: "comment:9001", kind: "comment" }])
    const second = await synced(connector, "7001/review_comments")

    // The one reply that tells of the repository serves the read that asked for it and the two reads after it.
    expect(askedOf(platform)).toEqual([
      COMMENTS_LIST,
      REPOSITORY_PATH,
      `${COMMENTS_LIST}&since=${COMMENTED}`,
      commentAt(9001),
      REVIEW_COMMENTS_LIST,
      `${REVIEW_COMMENTS_LIST}&since=2026-10-10T09:08:00Z`
    ])
    expect([first, second].map((batches) => idsOf(batches.flatMap((batch) => batch.events)))).toEqual([
      ["comment:9001"],
      ["review_comment:9101"]
    ])
    expect(idsOf(reading.events)).toEqual(["comment:9001"])
    // What a sync stores is a backfill until its stream has caught up; what is read by id is a poll.
    expect([first[0]?.events.map((event) => event.via), reading.events.map((event) => event.via)]).toEqual([
      ["backfill", "backfill"],
      ["poll", "poll"]
    ])
  })

  test("checks its token with the repositories the account reads: the permissions are tried on the first of them", async () => {
    const chosen = connectorOn(checkReplies(7001), { repositories: ["7001", "7002"] })
    const unchosen = connectorOn(checkReplies(7002), { repositories: [] })

    const results = [await chosen.connector.check(NEVER), await unchosen.connector.check(NEVER)]

    // GitHub lists the second repository first: the account's own choice stands before it.
    expect(askedOf(chosen.platform)).toEqual([USER, REPOSITORIES, ...probesOf(7001)])
    expect(askedOf(unchosen.platform)).toEqual([USER, REPOSITORIES, ...probesOf(7002)])
    expect(results.map((result) => [result.problem, result.identity?.ref, result.containers.map((container) => container.id)])).toEqual([
      [null, "github:user:4101", ["7002", "7001"]],
      [null, "github:user:4101", ["7002", "7001"]]
    ])
  })

  test("hands each read what it was called with: the cursor, the window, the items and the signal", async () => {
    const later = commentRow(9005, "2026-10-10T09:02:00Z")
    const fromCursor = `${COMMENTS_LIST}&since=${COMMENTED}`
    const resumed = connectorOn([
      get(fromCursor, json(200, [COMMENT, later])),
      REPOSITORY_REPLY,
      get(`${COMMENTS_LIST}&since=2026-10-10T09:02:00Z`, json(200, [later]))
    ])
    const early = connectorOn([get(COMMENTS_LIST, json(200, [COMMENT]))])
    const byId = connectorOn([
      get(commentAt(9005), json(200, later, SENT)),
      REPOSITORY_REPLY,
      get(commentAt(9001), json(200, COMMENT, SENT))
    ])
    const secondPage = `${COMMENTS_LISTING}&page=2`
    const listing = connectorOn([get(secondPage, json(200, [later]))])

    // A stream that has caught up, read from the cursor of its last read: the comment it has seen is not stored again.
    const cursor = { v: 1, from: COMMENTED, seen: [9001], etag: null, caughtUp: true }
    const polled = await synced(resumed.connector, "7001/comments", cursor)
    // A window that ends 4,999 ms after the comment was written: the newest five seconds are left to the next read.
    const tooNew = await synced(early.connector, "7001/comments", null, "2026-10-10T09:01:34.999Z")
    const reading = await fetched(byId.connector, "7001/comments", [
      { objectId: "comment:9005", kind: "comment" },
      { objectId: "comment:9001", kind: "comment" }
    ])
    const pages = await listed(listing.connector, "7001/comments", { v: 1, next: secondPage })

    expect(askedOf(resumed.platform)).toEqual([fromCursor, REPOSITORY_PATH, `${COMMENTS_LIST}&since=2026-10-10T09:02:00Z`])
    expect(polled.map((batch) => [idsOf(batch.events), batch.events.map((event) => event.via)])).toEqual([
      [["comment:9005"], ["poll", "poll"]]
    ])
    expect(askedOf(early.platform)).toEqual([COMMENTS_LIST])
    expect(tooNew.flatMap((batch) => batch.events)).toEqual([])
    expect(askedOf(byId.platform)).toEqual([commentAt(9005), REPOSITORY_PATH, commentAt(9001)])
    expect(idsOf(reading.events)).toEqual(["comment:9005", "comment:9001"])
    expect(askedOf(listing.platform)).toEqual([secondPage])
    expect(pages).toEqual([{ ids: [{ objectId: "comment:9005", kind: "comment" }], cursor: { v: 1, next: null } }])

    // Each read is called off by the signal it was handed, while its first reply has not come.
    const reason = new Error("the account was paused")
    const reads: Array<[path: string, read: (connector: Connector, signal: AbortSignal) => Promise<unknown>]> = [
      [USER, (connector, signal) => connector.check(signal)],
      [COMMENTS_LIST, (connector, signal) => synced(connector, "7001/comments", null, END, signal)],
      [
        commentAt(9001),
        (connector, signal) => fetched(connector, "7001/comments", [{ objectId: "comment:9001", kind: "comment" }], signal)
      ],
      [COMMENTS_LISTING, (connector, signal) => listed(connector, "7001/comments", null, signal)]
    ]
    const ends: unknown[] = []
    for (const [path, read] of reads) {
      const { platform, connector } = connectorOn([get(path, { ...json(200, []), afterMs: 1_000 })])
      const called = new AbortController()
      const ending = failureOf(read(connector, called.signal))
      await turns(platform)
      called.abort(reason)
      ends.push(await ending)
    }
    expect(ends).toEqual(reads.map(() => reason))
  })
})
