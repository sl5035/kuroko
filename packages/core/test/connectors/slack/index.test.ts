import { inspect } from "node:util"
import { describeIssues } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { Batch, Connector, Cursor, SourceEvent } from "../../../src/connectors/contract"
import { SecretNotHeldError } from "../../../src/connectors/errors"
import { createSlackConnector, PEOPLE, slackOptionsSchema, type SlackConnectorOptions } from "../../../src/connectors/slack/index"
import { DIRECT_MESSAGE_SCOPES } from "../../../src/connectors/slack/manifest"
import { personEvent } from "../../../src/connectors/slack/mapping"
import { userSchema } from "../../../src/connectors/slack/schemas"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { askedOf, authTest, failureOf, get, json, NEVER, platformOn, TOKEN, turns, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the pages of auth.test,
// users.conversations, conversations.info, conversations.history and users.list, in the forms this connector's other tests
// copy from them. Made up: Maya Okafor of the workspace at tallybrook.slack.com, its channels, and a direct message with Theo.

/** The window's end of every read here, where the tests' clock stands, and the second 5,000 ms before it, where walks stop. */
const END = "2024-12-06T12:00:00.000Z"
const TOP = "1733486395.000000"
/** How far back a walk planned at END reaches: a backfill 90 days, a poll 72 hours; and an account's since ten days before. */
const BACKFILL_OLDEST = "1725710400.000000"
const POLL_OLDEST = "1733227200.000000"
const SINCE = "2024-11-26T12:00:00.000Z"
const SINCE_TS = "1732622400.000000"
/** An address on this Mac in place of Slack's own. */
const STAND_IN = "http://localhost:4010"

const WORKSPACE = "https://tallybrook.slack.com/"
const MAYA = "U0123ABCD"
/** The private channel `ledger`, the public `general`, a direct message with Theo and one among three, by Slack's ids. */
const LEDGER = "C0123ABCD"
const GENERAL = "C0456EFGH"
const WITH_THEO = "D0123ABCD"
const AMONG_THREE = "G0123ABCD"

/** The scopes an app made from the manifest without direct messages holds, as Slack's header lists them. */
const CHANNEL_GRANTS = "channels:history,groups:history,channels:read,groups:read,users:read"
/** The first page of conversations a check asks for, of channels alone. */
const CHANNELS = "users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200"
/** What auth.test answers for Maya's token, with the scopes it holds in its header. */
const ME = json({ ok: true, url: WORKSPACE, team: "Tallybrook", user: "mokafor", team_id: "T0123ABCD", user_id: MAYA }, 200, {
  "x-oauth-scopes": CHANNEL_GRANTS
})
const IDENTITY = { ref: `slack:user:${MAYA}`, name: "mokafor" }
/** Maya as users.list writes a member, after the example on its page. */
const MAYA_MEMBER = {
  id: MAYA,
  team_id: "T0123ABCD",
  name: "mokafor",
  deleted: false,
  real_name: "Maya Okafor",
  profile: { real_name: "Maya Okafor", display_name: "Maya Okafor" },
  is_bot: false,
  updated: 1733400000
}
/** What a poll of the direct message with Theo starts from: it was looked up an hour before END, and walked two minutes before. */
const DIRECT_KNOWN = {
  v: 1,
  place: { name: "Theo Brandt", visibility: "dm", workspaceUrl: WORKSPACE, at: "2024-12-06T11:00:00.000Z" },
  caughtUp: true,
  walkedAt: "2024-12-06T11:58:00.000Z",
  lookedBackAt: "2024-12-06T11:00:00.000Z",
  walk: null,
  messages: {},
  threads: {}
}

/** The connector for an account that holds the made-up token and reads `ledger`, on a platform that plays `recordings` back. */
function connectorOn(
  recordings: RecordedExchange[],
  rest: Partial<SlackConnectorOptions> = {},
  endpoint?: string
): { platform: TestPlatform; connector: Connector } {
  const platform = platformOn(recordings, endpoint)
  const { http, clock, logger } = platform
  const options = {
    http,
    clock,
    logger,
    userToken: () => Promise.resolve(TOKEN),
    conversations: [LEDGER],
    since: null,
    directMessages: false
  }
  return { platform, connector: createSlackConnector({ ...options, ...rest }) }
}

/** What conversations.info answers of a public channel, with members the walk does not read. */
function channelInfo(id: string, name: string): RecordedResponse {
  const flags = {
    is_channel: true,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: false,
    is_archived: false,
    is_general: false
  }
  const shared = { is_shared: false, is_org_shared: false, is_pending_ext_shared: false, is_ext_shared: false }
  return json({ ok: true, channel: { id, name, ...flags, ...shared, created: 1654868334, creator: MAYA } })
}

/** A page of history that holds nothing and is the last. */
function nothingMore(): RecordedResponse {
  return json({ ok: true, messages: [], has_more: false, pin_count: 0, response_metadata: { next_cursor: "" } })
}

/** The address of a conversation's first page of history after `/api/`, asked between a walk's bounds. */
function historyAt(channel: string, oldest: string, limit = 200): string {
  return `conversations.history?channel=${channel}&limit=${limit}&oldest=${oldest}&latest=${TOP}&inclusive=false`
}

/** The last page of users.list, which holds Maya. */
function lastPeoplePage(): RecordedResponse {
  return json({ ok: true, members: [MAYA_MEMBER], cache_ts: 1733486400, response_metadata: { next_cursor: "" } })
}

/** The event a read yields of a member as Slack wrote it. */
function personOf(written: unknown, via: SourceEvent["via"]): SourceEvent {
  return personEvent(userSchema.parse(written), via)
}

interface Run {
  batches: Batch[]
  failure: unknown
}

/** A read of `stream` from `cursor` to its end, in a window that ends where the clock stands, and what it ended with. */
async function read(connector: Connector, stream: string, cursor: Cursor | null = null, signal = NEVER): Promise<Run> {
  const batches: Batch[] = []
  try {
    for await (const batch of connector.sync(stream, cursor, { end: END }, signal)) batches.push(batch)
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
}

/** What a read ends as, in a word: `thrown at the call` where the call itself throws, before there is a promise to reject. */
async function endOf(start: () => PromiseLike<unknown>): Promise<unknown> {
  let reading: PromiseLike<unknown>
  try {
    reading = start()
  } catch {
    return "thrown at the call"
  }
  return wordOf(await failureOf(Promise.resolve(reading)))
}

/** The first step of a read of `stream`: where a read ends as it begins. */
function firstStep(connector: Connector, stream: string): Promise<IteratorResult<Batch>> {
  return connector.sync(stream, null, { end: END }, NEVER)[Symbol.asyncIterator]().next()
}

/** What the walks that ended told of themselves in a platform's log. */
function walksEnded(platform: TestPlatform): unknown[] {
  return platform.logger.records.filter(({ event }) => event === "walk_ended").map(({ fields }) => fields)
}

describe("the Slack connector", () => {
  test("is Slack's, polled every 120 seconds, and lists nothing, reads nothing by id and is pushed nothing", () => {
    const { connector } = connectorOn([])

    expect(connector.source).toBe("slack")
    expect(connector.capabilities).toStrictEqual({ incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 120 })
    // What Slack deleted is found by the walks themselves: no stream of it is swept or read again by id, and no socket is opened.
    expect([typeof connector.fetch, typeof connector.listIds, typeof connector.subscribe]).toEqual(["undefined", "undefined", "undefined"])
  })

  test("has no stream, the people's included, while no conversation of Slack's form is chosen, and asks nothing for it", async () => {
    const chosen = [[], ["general"], ["#ledger"], ["c0123abcd"], ["C1234567"], [MAYA], ["T0123ABCD"], [PEOPLE], [""], [` ${LEDGER}`]]

    const answered: unknown[] = []
    const requests: unknown[] = []
    for (const conversations of chosen) {
      const { platform, connector } = connectorOn([], { conversations })
      answered.push(await connector.streams())
      requests.push(...platform.http.requests)
    }

    expect(answered).toEqual(chosen.map(() => []))
    expect(requests).toEqual([])
  })

  test("names the people first, then each conversation chosen in the order chosen, a container of another form left out", async () => {
    const conversations = [GENERAL, "random", LEDGER, "C1234567", WITH_THEO, MAYA, AMONG_THREE, `${LEDGER}/history`]
    const { platform, connector } = connectorOn([], { conversations })

    const streams = await connector.streams()
    const answered = [...streams]
    // The list is the caller's own: emptied, it takes nothing from what the connector reads.
    streams.length = 0

    expect(answered).toEqual(["people", GENERAL, LEDGER, WITH_THEO, AMONG_THREE])
    expect(await connector.streams()).toEqual(answered)
    expect(platform.http.requests).toEqual([])
  })

  test("takes as an account's options whether direct messages are read and a page size from 1 to 200, and nothing else", () => {
    const taken = [
      {},
      { directMessages: true },
      { directMessages: false },
      { pageSize: 1 },
      { pageSize: 200 },
      { directMessages: true, pageSize: 2 }
    ]
    const refused: Array<[options: unknown, fault: string]> = [
      [{ pageSize: 0 }, "pageSize: too_small"],
      [{ pageSize: 201 }, "pageSize: too_big"],
      [{ pageSize: 2.5 }, "pageSize: invalid_type"],
      [{ pageSize: "3" }, "pageSize: invalid_type"],
      [{ pageSize: null }, "pageSize: invalid_type"],
      [{ directMessages: "yes" }, "directMessages: invalid_type"],
      [{ directMessages: 1 }, "directMessages: invalid_type"],
      [{ directMessages: null }, "directMessages: invalid_type"],
      // No option names a conversation: the token says what an account may read, and the account chooses among that.
      [{ channel: "C1" }, "(root): unrecognized_keys"],
      [{ conversations: [LEDGER] }, "(root): unrecognized_keys"],
      [{ directMessages: true, appToken: "xapp-1" }, "(root): unrecognized_keys"],
      [null, "(root): invalid_type"]
    ]

    expect(taken.map((options) => slackOptionsSchema.safeParse(options).success)).toEqual(taken.map(() => true))
    expect(taken.map((options) => slackOptionsSchema.parse(options))).toEqual(taken)
    expect(
      refused.map(([options]) => {
        const { error } = slackOptionsSchema.safeParse(options)
        return error === undefined ? "taken" : describeIssues(error)
      })
    ).toEqual(refused.map(([, fault]) => fault))
  })

  test("reads a conversation at its share of a pace that the account's conversations of Slack's form alone keep together", async () => {
    const ten = Array.from({ length: 10 }, (_, index) => `C0000000${index}`)
    const lookUp = [authTest(ME), get("conversations.info?channel=C00000009", channelInfo("C00000009", "standup"))]

    const ends: unknown[] = []
    const asked: unknown[] = []
    for (const conversations of [ten, [...ten, "general"], ["general", "#ops", ...ten], [...ten, "C0000000A"]]) {
      const { platform, connector } = connectorOn(lookUp, { conversations })
      const run = await read(connector, "C00000009")
      ends.push([run.failure, run.batches.map(({ events, resumeAt }) => [events, resumeAt])])
      asked.push(askedOf(platform))
    }

    // Ten conversations share 20 requests at once, two each: the page after a first read's look-up of two waits one step of
    // 15,000 ms. A container of another form takes no share, and an eleventh conversation leaves none: 2 × 16,500 ms.
    expect(ends).toEqual([
      [undefined, [[[], "2024-12-06T12:00:15.000Z"]]],
      [undefined, [[[], "2024-12-06T12:00:15.000Z"]]],
      [undefined, [[[], "2024-12-06T12:00:15.000Z"]]],
      [undefined, [[[], "2024-12-06T12:00:33.000Z"]]]
    ])
    expect(asked).toEqual(Array.from({ length: 4 }, () => ["auth.test", "conversations.info?channel=C00000009"]))
  })

  test("ends each read of a stream that is none of its own as stream_gone, by rejecting and never by a throw at the call", async () => {
    let tokensAsked = 0
    const userToken = (): Promise<string> => {
      tokensAsked += 1
      return Promise.resolve(TOKEN)
    }
    const none = [
      "",
      "People",
      "people ",
      `${LEDGER} `,
      `${LEDGER}/history`,
      "c0123abcd",
      // Of a conversation's form, and of none the account chose: what an account reads is its user's to choose.
      GENERAL,
      // Chosen, and of no form of Slack's: it names no stream.
      "general",
      "constructor",
      "__proto__"
    ]
    const chosen = connectorOn([], { conversations: [LEDGER, "general"], userToken })
    // With no conversation chosen, the people are none of the account's streams either.
    const nothingChosen = connectorOn([], { conversations: [], userToken })

    const ends: unknown[] = []
    for (const stream of none) ends.push(await endOf(() => firstStep(chosen.connector, stream)))
    const ofPeople = await endOf(() => firstStep(nothingChosen.connector, PEOPLE))

    // A caller that catches what a read rejects with is told: a throw where the read is called would pass it by.
    expect(ends).toEqual(none.map(() => "stream_gone"))
    expect(ofPeople).toBe("stream_gone")
    expect([chosen.platform.http.requests, nothingChosen.platform.http.requests, tokensAsked]).toEqual([[], [], 0])
  })

  test("reads the people through users.list, a page of the size it was built with, and 200 where it was given none", async () => {
    const sized = connectorOn([get("users.list?limit=3", lastPeoplePage())], { pageSize: 3 })
    const plain = connectorOn([get("users.list?limit=200", lastPeoplePage())])

    const runs = [await read(sized.connector, PEOPLE), await read(plain.connector, PEOPLE)]

    // Everyone is read in one page, which ends the read: the next is due a day after this one was planned.
    expect(runs).toStrictEqual(
      [sized, plain].map(() => ({
        batches: [{ events: [personOf(MAYA_MEMBER, "backfill")], cursor: { v: 1, caughtUp: true, readAt: END, read: null }, failures: [] }],
        failure: undefined
      }))
    )
    expect([askedOf(sized.platform), askedOf(plain.platform)]).toEqual([["users.list?limit=3"], ["users.list?limit=200"]])
  })

  test("reads a conversation from the account's since, pages of the size it was built with, and logs each walk's end", async () => {
    const lookUp = [authTest(ME), get(`conversations.info?channel=${LEDGER}`, channelInfo(LEDGER, "ledger"))]
    const bounded = connectorOn([...lookUp, get(historyAt(LEDGER, SINCE_TS, 3), nothingMore())], { since: SINCE, pageSize: 3 })
    const plain = connectorOn([...lookUp, get(historyAt(LEDGER, BACKFILL_OLDEST), nothingMore())])

    const runs = [await read(bounded.connector, LEDGER), await read(plain.connector, LEDGER)]

    expect(runs.map(({ failure, batches }) => [failure, batches.map(({ events, failures }) => [events, failures])])).toEqual([
      [undefined, [[[], []]]],
      [undefined, [[[], []]]]
    ])
    // The first walk reaches back to the account's since where that is nearer than 90 days.
    expect([askedOf(bounded.platform), askedOf(plain.platform)]).toEqual([
      ["auth.test", `conversations.info?channel=${LEDGER}`, historyAt(LEDGER, SINCE_TS, 3)],
      ["auth.test", `conversations.info?channel=${LEDGER}`, historyAt(LEDGER, BACKFILL_OLDEST)]
    ])
    const ended = { kind: "backfill", pages: 1, threads: 0, upserts: 0, skipped: 0, deletions: 0, held: 0, whole: true }
    expect([walksEnded(bounded.platform), walksEnded(plain.platform)]).toEqual([[ended], [ended]])
  })

  test("reads a direct message only where the account's options say so, and asks nothing where they do not", async () => {
    const poll = get(historyAt(WITH_THEO, POLL_OLDEST), nothingMore())
    const reading = connectorOn([poll], { conversations: [WITH_THEO], directMessages: true })
    const notReading = connectorOn([poll], { conversations: [WITH_THEO] })

    // The direct message with Theo was looked up as one by an earlier walk: a poll of it looks nothing up.
    const polled = await read(reading.connector, WITH_THEO, DIRECT_KNOWN)
    const refused = await read(notReading.connector, WITH_THEO, DIRECT_KNOWN)

    expect(polled.failure).toBeUndefined()
    expect(askedOf(reading.platform)).toEqual([historyAt(WITH_THEO, POLL_OLDEST)])
    expect(polled.batches.map(({ cursor }) => cursor)).toMatchObject([{ place: DIRECT_KNOWN.place, walkedAt: END, walk: null }])
    expect([wordOf(refused.failure), refused.batches, notReading.platform.http.requests]).toEqual(["forbidden", [], []])
  })

  test("checks its token for the scopes of direct messages, and offers those, only where the account's options say so", async () => {
    const reading = connectorOn([authTest(ME)], { directMessages: true })
    const notReading = connectorOn([authTest(ME), get(CHANNELS, json({ ok: true, channels: [], response_metadata: { next_cursor: "" } }))])

    const checks = [await reading.connector.check(NEVER), await notReading.connector.check(NEVER)]

    // The same token lacks what an account that reads direct messages needs, and is all an account that does not needs.
    expect(checks).toStrictEqual([
      { problem: "forbidden", identity: IDENTITY, missing: [...DIRECT_MESSAGE_SCOPES], containers: [], expiresAt: null },
      { problem: null, identity: IDENTITY, missing: [], containers: [], expiresAt: null }
    ])
    expect([askedOf(reading.platform), askedOf(notReading.platform)]).toEqual([["auth.test"], ["auth.test", CHANNELS]])
  })

  test("sends its requests to the address it was handed in place of Slack's own", async () => {
    const api = `${STAND_IN}/api`
    const recordings = [
      authTest(ME, api),
      get(CHANNELS, json({ ok: true, channels: [] }), api),
      get("users.list?limit=200", lastPeoplePage(), api)
    ]
    // Only the stand-in's host is allowed here, and only its addresses are answered: a request to Slack's own would be refused.
    const { platform, connector } = connectorOn(recordings, { baseUrl: STAND_IN }, STAND_IN)

    const check = await connector.check(NEVER)
    const people = await read(connector, PEOPLE)

    expect([check.problem, people.failure]).toEqual([null, undefined])
    expect(platform.http.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${api}/auth.test`,
      `GET ${api}/${CHANNELS}`,
      `GET ${api}/users.list?limit=200`
    ])
  })

  test("asks for its token before each request, sends it as a bearer, and passes on that none is held", async () => {
    let tokensAsked = 0
    const userToken = (): Promise<string> => {
      tokensAsked += 1
      return Promise.resolve(TOKEN)
    }
    const recordings = [authTest(ME), get(CHANNELS, json({ ok: true, channels: [] })), get("users.list?limit=200", lastPeoplePage())]
    const { platform, connector } = connectorOn(recordings, { userToken })
    const notHeld = new SecretNotHeldError("userToken")
    const tokenless = connectorOn([], { userToken: () => Promise.reject(notHeld) })

    const built = tokensAsked
    await connector.check(NEVER)
    await read(connector, PEOPLE)
    const failures = [await failureOf(tokenless.connector.check(NEVER)), (await read(tokenless.connector, PEOPLE)).failure]

    // Building a connector asks for no token: an account is connected before the core is handed one.
    expect([built, tokensAsked]).toEqual([0, 3])
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(Array.from({ length: 3 }, () => `Bearer ${TOKEN}`))
    expect(failures).toEqual([notHeld, notHeld])
    expect(tokenless.platform.http.requests).toEqual([])
    expect(inspect(failures)).not.toContain(TOKEN)
    platform.logger.assertNoContent([TOKEN])
  })

  test("hands each read the signal it was called with, which calls it off while its first reply has not come", async () => {
    const reason = new Error("the account was paused")
    const late = (exchange: RecordedExchange): RecordedExchange => ({ ...exchange, response: { ...exchange.response, afterMs: 1_000 } })
    const reads: Array<[exchange: RecordedExchange, failure: (connector: Connector, signal: AbortSignal) => Promise<unknown>]> = [
      [authTest(ME), (connector, signal) => failureOf(connector.check(signal))],
      [get("users.list?limit=200", lastPeoplePage()), async (connector, signal) => (await read(connector, PEOPLE, null, signal)).failure],
      [authTest(ME), async (connector, signal) => (await read(connector, LEDGER, null, signal)).failure]
    ]

    const ends: unknown[] = []
    for (const [exchange, failure] of reads) {
      const { platform, connector } = connectorOn([late(exchange)])
      const called = new AbortController()
      const ending = failure(connector, called.signal)
      await turns(platform)
      called.abort(reason)
      ends.push(await ending)
    }

    expect(ends).toEqual(reads.map(() => reason))
  })
})
