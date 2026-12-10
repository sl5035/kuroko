import { inspect } from "node:util"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, Connector, Cursor, IdPage, ItemRef, Reading } from "../../../src/connectors/contract"
import { NOTION_RATE_PROFILE } from "../../../src/connectors/notion/client"
import { createNotionConnector, notionOptionsSchema, type NotionConnectorOptions } from "../../../src/connectors/notion/index"
import { CONNECTORS, createConnector, type ConnectorOptions } from "../../../src/connectors/registry"
import { HostNotAllowedError } from "../../../src/platform/http"
import { createTestPlatform, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../../src/testing/index"
import {
  asked,
  AT_TOP,
  cursorOf,
  dashed,
  documents,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownOf,
  markdownPath,
  MAYA,
  meReply,
  NEVER,
  NOW,
  objects,
  pageAt,
  pageReply,
  PEOPLE,
  platformOn,
  PRIYA,
  searchAt,
  TOKEN,
  TRASH_SEARCH,
  turns,
  wordOf
} from "./support"

// The handbook is the chosen page, at the top of the workspace, with nothing under it. The planning page is another top page.

const PLANNING = "3e7b06bf94d14bb2aa4c89828a37f950"
/** Notion's own address, and the address on this Mac a test hands the connector in its place. */
const NOTION = "https://api.notion.com"
const STAND_IN = "http://localhost:4010"
/** When the made-up pages were last edited. */
const EDITED = "2026-10-10T09:00:00.000Z"
/** Later than every made-up page's last edit: an account that reads from then stores none of them. */
const SINCE = "2026-10-10T09:30:00.000Z"
/** Where the window of a read ends unless a test names another moment: where the tests' clock stands. */
const END = new Date(NOW).toISOString()
/** A made-up text, put where Notion writes a sentence of its own: nothing of it may be repeated. */
const PLANTED = "heron-ledger closes at noon"

/** The handbook as Notion answers for it by its id, and its Markdown, which shows nothing under it. */
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)
const HANDBOOK_TEXT = markdownOf(HANDBOOK, `What the team keeps, said ${PLANTED}.`)
/** What Notion answers a first read of the handbook with: the page, its Markdown and the two people it names. */
const FIRST_READ = [HANDBOOK_PAGE, HANDBOOK_TEXT, ...PEOPLE]
/** What Notion answers a check of Maya's token with: who it acts as, the handbook at the top, and a chosen page's Markdown. */
const CHECKED = [
  get("/v1/users/me", json(200, meReply("person"))),
  searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)]))),
  HANDBOOK_TEXT
]
/** The paths of those requests, in the order they are asked. */
const CHECK_PATHS = ["/v1/users/me", "/v1/search", markdownPath(HANDBOOK)]
const READ_PATHS = [`/v1/pages/${HANDBOOK}`, markdownPath(HANDBOOK), `/v1/users/${MAYA}`, `/v1/users/${PRIYA}`]
/** The handbook, asked for by id. */
const THE_HANDBOOK: ItemRef = { objectId: `page:${HANDBOOK}`, kind: "document" }

interface Built {
  platform: TestPlatform
  connector: Connector
}

/**
 * Notion's connector on a platform that plays `recordings` back, for an account that holds the made-up token and chose the
 * handbook, unless `rest` says otherwise.
 */
function connectorOn(recordings: RecordedExchange[], rest: Partial<NotionConnectorOptions> = {}): Built {
  const platform = platformOn(recordings)
  const { http, clock, logger } = platform
  const token = (): Promise<string> => Promise.resolve(TOKEN)
  return { platform, connector: createNotionConnector({ http, clock, logger, token, pages: [HANDBOOK], since: null, ...rest }) }
}

/** What the registry builds a connector from: a platform's seams, an account's configuration, and the made-up token for any slot. */
function builtFrom({ files, http, sockets, workers, clock, logger }: TestPlatform, config: unknown): ConnectorOptions {
  return { config, files, http, sockets, workers, clock, logger, secret: () => Promise.resolve(TOKEN) }
}

/** An account's configuration: the pages it chose, no since, and its options. */
function configOf(containers: string[], options: unknown = {}): unknown {
  return { containers, since: null, options }
}

/** The same requests, at the stand-in's address in place of Notion's own. */
function atStandIn(recordings: RecordedExchange[]): RecordedExchange[] {
  return recordings.map(({ request, response }) => ({ request: { ...request, url: request.url.replace(NOTION, STAND_IN) }, response }))
}

/** The two searches of a poll that finds nothing new, each asked `pageSize` results a page: the handbook as read, and an empty trash. */
function searchShowingTheHandbook(pageSize?: number): RecordedExchange[] {
  return [
    searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)])), { pageSize }),
    searchAt(json(200, listReply([])), { trash: true, pageSize })
  ]
}

/** Every batch of a read of `stream`, from no cursor and in a window that ends where the clock stands unless told otherwise. */
async function synced(connector: Connector, stream: string, cursor: Cursor | null = null, signal = NEVER): Promise<Batch[]> {
  const batches: Batch[] = []
  for await (const batch of connector.sync(stream, cursor, { end: END }, signal)) batches.push(batch)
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

describe("the Notion connector", () => {
  test("says what it is: its source, what it lists and how often it is polled", () => {
    const { connector } = connectorOn([])

    expect(connector.source).toBe("notion")
    expect(connector.capabilities).toStrictEqual({
      incremental: true,
      fidelity: "upsert",
      push: false,
      listed: ["document"],
      pollSeconds: 300
    })
    // It answers by id and lists what a stream holds, and nothing is pushed to it.
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["function", "function", "undefined"])
  })

  test("names a stream for each page chosen by the id Kuroko keeps, in the order chosen, and asks nothing for them", async () => {
    // A container in any other form names no stream: only 32 lower-case digits ever reach an address.
    const chosen = [PLANNING, dashed(HANDBOOK), HANDBOOK.toUpperCase(), "Engineering handbook", HANDBOOK]
    const { platform, connector } = connectorOn([], { pages: chosen })

    const streams = await connector.streams()
    const answered = [...streams]
    // The list is the caller's own: emptied, it takes nothing from what the connector reads.
    streams.length = 0

    expect(answered).toEqual([PLANNING, HANDBOOK])
    expect(await connector.streams()).toEqual(answered)
    expect(platform.http.requests).toEqual([])
  })

  test("takes a page size from 1 to 100, and no other option", () => {
    const taken = [{}, { pageSize: 1 }, { pageSize: 100 }]
    const refused: Array<[options: unknown, fault: string]> = [
      [{ pageSize: 0 }, "options.pageSize: too_small"],
      [{ pageSize: 101 }, "options.pageSize: too_big"],
      [{ pageSize: 2.5 }, "options.pageSize: invalid_type"],
      // No option names a page: the token says what an account can read, and the account chooses among that.
      [{ root: "x" }, "options: unrecognized_keys"]
    ]
    /** What the registry refuses a just-connected account of these options with, or undefined when it builds its connector. */
    const refusalOf = (options: unknown): unknown => {
      try {
        createConnector(CONNECTORS, "notion", builtFrom(platformOn([]), configOf([], options)))
      } catch (err) {
        return err
      }
      return undefined
    }

    expect(taken.map((options) => notionOptionsSchema.safeParse(options).success)).toEqual(taken.map(() => true))
    expect(refused.map(([options]) => notionOptionsSchema.safeParse(options).success)).toEqual(refused.map(() => false))
    // The registry holds an account's options to that schema, and says where they broke it, never what they held.
    expect(taken.map(refusalOf)).toEqual(taken.map(() => undefined))
    const refusals = refused.map(([options]) => refusalOf(options))
    expect(refusals.map((refusal) => refusal instanceof RpcError)).toEqual(refused.map(() => true))
    expect(refusals).toMatchObject(
      refused.map(([, fault]) => ({ code: "invalid_params", message: `the notion connector's config is invalid: ${fault}` }))
    )
  })

  test("ends each read of a stream that is none of its own as stream_gone, by rejecting and never by a throw at the call", async () => {
    // Of a page's form and chosen by nobody, or of no page's form: what an account reads is its user's to choose.
    const none = ["abc", PLANNING, "", HANDBOOK.toUpperCase(), `${HANDBOOK}/`, `page:${HANDBOOK}`]
    const { platform, connector } = connectorOn([])

    const ends: unknown[][] = []
    for (const stream of none) {
      ends.push([
        await endOf(() => connector.sync(stream, null, { end: END }, NEVER)[Symbol.asyncIterator]().next()),
        await endOf(() => connector.fetch?.(stream, [THE_HANDBOOK], NEVER)),
        // A read by id for no item at all ends the same: the name is read before anything else.
        await endOf(() => connector.fetch?.(stream, [], NEVER)),
        await endOf(() => connector.listIds?.(stream, null, NEVER)[Symbol.asyncIterator]().next())
      ])
    }

    // A caller that catches what a read rejects with is told: a throw where the read is called would pass it by.
    expect(ends).toEqual(none.map(() => ["stream_gone", "stream_gone", "stream_gone", "stream_gone"]))
    expect(platform.http.requests).toEqual([])
    // Once the account has chosen the planning page too, its stream is read, answered for by id and listed as the handbook's is,
    // down from the planning page: the handbook is asked nothing.
    const planning = [pageAt(PLANNING, "Planning", AT_TOP), markdownOf(PLANNING, "What is planned."), ...PEOPLE]
    const both = connectorOn([...planning, ...planning, markdownOf(PLANNING, "What is planned.")], { pages: [HANDBOOK, PLANNING] })
    const thePlanning: ItemRef = { objectId: `page:${PLANNING}`, kind: "document" }
    const read = await synced(both.connector, PLANNING)
    const reading = await fetched(both.connector, PLANNING, [thePlanning])
    const pages = await listed(both.connector, PLANNING)
    expect([documents(read), reading.events.at(-1)?.objectId, reading.gone]).toEqual([[`page:${PLANNING}`], `page:${PLANNING}`, []])
    expect(pages.map(({ ids }) => ids)).toEqual([[thePlanning]])
  })

  test("reads a stream down from its chosen page from no cursor, and polls it from the cursor of a read that ended", async () => {
    const reading = connectorOn(FIRST_READ)
    const polling = connectorOn([HANDBOOK_PAGE, ...searchShowingTheHandbook()])

    const read = await synced(reading.connector, HANDBOOK)
    const polled = await synced(polling.connector, HANDBOOK, read.at(-1)?.cursor ?? null)

    // From no cursor, the chosen page is read first, then its Markdown and the people it names, and the stream is read through.
    expect(asked(reading.platform)).toEqual(READ_PATHS.map((path) => `GET ${path}`))
    expect(objects(read)).toEqual([`notion:user:${MAYA}`, `notion:user:${PRIYA}`, `page:${HANDBOOK}`])
    expect(read.flatMap(({ events }) => events.map(({ via }) => via))).toEqual(["backfill", "backfill", "backfill"])
    expect(cursorOf(read.at(-1)).through).toBe(END)
    // From its cursor, the chosen page is asked for first, then search and the trash, and nothing changed is found.
    expect(asked(polling.platform)).toEqual([`GET /v1/pages/${HANDBOOK}`, "POST /v1/search", TRASH_SEARCH])
    expect(polled).toStrictEqual([{ events: [], cursor: cursorOf(read.at(-1)), failures: [] }])
  })

  test("is built by the registry from a configuration with nothing chosen, and then has no stream and asks nothing", async () => {
    // What a just-connected account holds: its connector is built for the first check of its token.
    const platform = platformOn([...CHECKED.slice(0, 2), HANDBOOK_PAGE])

    const connector = createConnector(CONNECTORS, "notion", builtFrom(platform, configOf([])))
    const streams = await connector.streams()
    const before = platform.http.requests.length
    const check = await connector.check(NEVER)

    expect(connector.source).toBe("notion")
    expect([streams, before]).toEqual([[], 0])
    // The check offers what the token sees at the top, and reads nothing of a page nobody chose: only the page, never its Markdown.
    expect(check).toStrictEqual({
      problem: null,
      identity: { ref: `notion:user:${MAYA}`, name: "Maya Okafor" },
      missing: [],
      containers: [{ id: HANDBOOK, name: "Engineering handbook", visibility: "private" }],
      expiresAt: null
    })
    expect(asked(platform)).toEqual(["GET /v1/users/me", "POST /v1/search", `GET /v1/pages/${HANDBOOK}`])
    // Beside the connector, the entry declares Notion's one host, the profile its limits are read by and the options' schema.
    expect(CONNECTORS.notion.hosts).toEqual(["api.notion.com"])
    expect(CONNECTORS.notion.rateProfile).toBe(NOTION_RATE_PROFILE)
    expect(CONNECTORS.notion.optionsSchema).toBe(notionOptionsSchema)
  })

  test("is handed by the registry the pages an account chose, its since and the page size of its options", async () => {
    // The handbook was last edited before the account's since: it is read for what lies under it, and stored as nothing.
    const platform = platformOn([HANDBOOK_PAGE, HANDBOOK_TEXT, HANDBOOK_PAGE, ...searchShowingTheHandbook(2)])
    const config = { containers: [HANDBOOK, PLANNING], since: SINCE, options: { pageSize: 2 } }

    const connector = createConnector(CONNECTORS, "notion", builtFrom(platform, config))
    const read = await synced(connector, HANDBOOK)
    const polled = await synced(connector, HANDBOOK, read.at(-1)?.cursor ?? null)

    expect(await connector.streams()).toEqual([HANDBOOK, PLANNING])
    expect(objects([...read, ...polled])).toEqual([])
    expect(cursorOf(read.at(-1)).known).toEqual({ [HANDBOOK]: [EDITED, null] })
    // Each search asks for two results a page: a body that asked for another number would be answered by no recording.
    expect(asked(platform)).toEqual([
      `GET /v1/pages/${HANDBOOK}`,
      `GET ${markdownPath(HANDBOOK)}`,
      `GET /v1/pages/${HANDBOOK}`,
      "POST /v1/search",
      TRASH_SEARCH
    ])
  })

  test("sends its requests to the address it was handed in place of Notion's own", async () => {
    // Only the stand-in's host is allowed here, and only its addresses are answered: a request to Notion's own would be refused.
    const platform = platformOn(atStandIn([...CHECKED, ...FIRST_READ]), STAND_IN)

    const connector = createConnector(CONNECTORS, "notion", { ...builtFrom(platform, configOf([HANDBOOK])), baseUrl: STAND_IN })
    const check = await connector.check(NEVER)
    const batches = await synced(connector, HANDBOOK)

    expect(check.problem).toBeNull()
    expect(documents(batches)).toEqual([`page:${HANDBOOK}`])
    expect(platform.http.requests.map(({ url }) => url)).toEqual([...CHECK_PATHS, ...READ_PATHS].map((path) => `${STAND_IN}${path}`))
  })

  test("asks its token under the slot token, anew before each request, and not while it is built", async () => {
    const platform = platformOn([...CHECKED, ...FIRST_READ])
    const slots: string[] = []
    const secret: ConnectorOptions<"notion">["secret"] = (slot) => {
      slots.push(slot)
      return Promise.resolve(TOKEN)
    }

    const connector = createConnector(CONNECTORS, "notion", { ...builtFrom(platform, configOf([HANDBOOK])), secret })
    // An account is connected before the core is handed its token: building its connector asks for none.
    const atFirst = [...slots]
    await connector.check(NEVER)
    await synced(connector, HANDBOOK)

    expect(atFirst).toEqual([])
    // Asked for under the one slot Notion's accounts have, and sent as a bearer.
    expect(slots).toEqual(Array.from({ length: 7 }, () => "token"))
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(Array.from({ length: 7 }, () => `Bearer ${TOKEN}`))
  })

  test("keeps its token out of every log record and every error", async () => {
    const { platform, connector } = connectorOn([...CHECKED, ...FIRST_READ, HANDBOOK_PAGE, HANDBOOK_TEXT, ...PEOPLE, HANDBOOK_TEXT])

    await connector.check(NEVER)
    await synced(connector, HANDBOOK)
    const reading = await fetched(connector, HANDBOOK, [THE_HANDBOOK])
    const pages = await listed(connector, HANDBOOK)

    expect(reading.events.filter(({ kind }) => kind === "document").map(({ objectId }) => objectId)).toEqual([`page:${HANDBOOK}`])
    expect(pages.map(({ ids }) => ids)).toEqual([[THE_HANDBOOK]])
    // Every request carried the token. What the reads wrote of themselves is which read each request was, and its status.
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(Array.from({ length: 12 }, () => `Bearer ${TOKEN}`))
    const reads = ["me", "search", "markdown", "page", "markdown", "user", "user", "page", "markdown", "user", "user", "markdown"]
    expect(platform.logger.records).toEqual(
      reads.map((read) => ({ level: "debug", scope: "notion", event: "request", fields: { read, status: 200 } }))
    )
    platform.logger.assertNoContent([TOKEN, PLANTED])

    // A token Notion refuses, a permission it lacks, a limit and a source that does not answer, each in Notion's own words.
    const replies: RecordedResponse[] = [
      json(401, errorReply(401, "unauthorized", PLANTED)),
      json(403, errorReply(403, "restricted_resource", PLANTED)),
      json(429, errorReply(429, "rate_limited", PLANTED), { "retry-after": "7" }),
      json(500, errorReply(500, "internal_server_error", PLANTED))
    ]
    const ends: unknown[][] = []
    const said: string[] = []
    for (const reply of replies) {
      const failing = connectorOn([
        get(`/v1/pages/${HANDBOOK}`, reply),
        get(`/v1/pages/${HANDBOOK}`, reply),
        get(markdownPath(HANDBOOK), reply),
        get("/v1/users/me", reply)
      ])
      const failures = [
        await failureOf(synced(failing.connector, HANDBOOK)),
        await failureOf(fetched(failing.connector, HANDBOOK, [THE_HANDBOOK])),
        await failureOf(listed(failing.connector, HANDBOOK)),
        await failureOf(failing.connector.check(NEVER))
      ]
      ends.push(failures.map(wordOf))
      said.push(inspect(failures), ...failures.map((failure) => (failure instanceof Error ? `${failure.name}: ${failure.message}` : "")))
      failing.platform.logger.assertNoContent([TOKEN, PLANTED])
      expect(failing.platform.http.requests).toHaveLength(4)
    }
    // A check answers a refused token and a missing permission; a limit and a source that does not answer end every read.
    expect(ends).toEqual([
      ["auth_failed", "auth_failed", "auth_failed", undefined],
      ["forbidden", "forbidden", "forbidden", undefined],
      ["rate_limited", "rate_limited", "rate_limited", "rate_limited"],
      ["unavailable", "unavailable", "unavailable", "unavailable"]
    ])
    expect(said.filter((text) => text.includes(TOKEN) || text.includes("heron"))).toEqual([])
  })

  test("sends nothing while Notion's host is not allowed, and says so without its token", async () => {
    // A core puts a source's host on its list only while an account of the source holds a credential.
    const platform = createTestPlatform()
    const { http, clock, logger } = platform
    const connector = createNotionConnector({ http, clock, logger, token: () => Promise.resolve(TOKEN), pages: [HANDBOOK], since: null })

    const failures = [
      await failureOf(connector.check(NEVER)),
      await failureOf(synced(connector, HANDBOOK)),
      await failureOf(fetched(connector, HANDBOOK, [THE_HANDBOOK])),
      await failureOf(listed(connector, HANDBOOK))
    ]

    expect(failures.map((failure) => failure instanceof HostNotAllowedError)).toEqual([true, true, true, true])
    expect(platform.http.requests).toEqual([])
    expect(inspect(failures)).not.toContain(TOKEN)
    platform.logger.assertNoContent([TOKEN])
  })

  test("hands each read the signal it was called with, which calls it off while its first reply has not come", async () => {
    const reason = new Error("the account was paused")
    const reads: Array<[path: string, read: (connector: Connector, signal: AbortSignal) => Promise<unknown>]> = [
      ["/v1/users/me", (connector, signal) => connector.check(signal)],
      [`/v1/pages/${HANDBOOK}`, (connector, signal) => synced(connector, HANDBOOK, null, signal)],
      [`/v1/pages/${HANDBOOK}`, (connector, signal) => fetched(connector, HANDBOOK, [THE_HANDBOOK], signal)],
      [markdownPath(HANDBOOK), (connector, signal) => listed(connector, HANDBOOK, null, signal)]
    ]

    const ends: unknown[] = []
    for (const [path, read] of reads) {
      const { platform, connector } = connectorOn([get(path, { ...json(200, {}), afterMs: 1_000 })])
      const called = new AbortController()
      const ending = failureOf(read(connector, called.signal))
      await turns(platform)
      called.abort(reason)
      ends.push(await ending)
    }

    expect(ends).toEqual(reads.map(() => reason))
  })
})
