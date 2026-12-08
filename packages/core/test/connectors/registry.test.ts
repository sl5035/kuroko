import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { RpcError, SOURCE_NAMES, type SourceName } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import { PAYLOAD_SCHEMAS, type Batch, type SourceEvent } from "../../src/connectors/contract"
import { SecretNotHeldError } from "../../src/connectors/errors"
import { GOOGLE_RATE_PROFILE } from "../../src/connectors/google/token"
import { LINEAR_RATE_PROFILE } from "../../src/connectors/linear/client"
import {
  allowSource,
  CONNECTORS,
  createConnector,
  sourceReach,
  type BuildOptions,
  type ConnectorOptions,
  type ConnectorRegistry
} from "../../src/connectors/registry"
import { SLACK_RATE_PROFILE } from "../../src/connectors/slack/client"
import { replyError, send } from "../../src/connectors/transport"
import type { Files } from "../../src/platform/files"
import { createAllowList, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import { createTestPlatform, FakeClock, type RecordedExchange, type RecordedResponse, type TestPlatform } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import {
  askedOf,
  commentsChanged,
  commentsPage,
  ended,
  firstReply,
  KEY,
  pageOf,
  platformOn,
  SINCE,
  STAND_IN,
  UNCHANGED,
  UNTIL
} from "./linear/scripted"
import * as slack from "./slack/scripted"

const WINDOW = { end: "9999-12-31T23:59:59.999Z" }
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
// One budget for each resource a response names, whole again when its window ends: a reset in seconds, which is waited for.
const WINDOWED: RateProfile = {
  budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: "x-ratelimit-resource",
  resetUnit: "seconds",
  limitedUntilReset: true
}

/** A made-up document, tombstoned at the given second of a made-up minute. */
function removal(objectId: string, second: number): SourceEvent {
  const occurredAt = new Date(Date.UTC(2026, 2, 2, 9, 0, second)).toISOString()
  return {
    source: "gdrive",
    kind: "document",
    objectId,
    sourceVersion: occurredAt,
    op: "tombstone",
    via: "poll",
    occurredAt,
    actorRef: null,
    visibility: "private",
    payload: null
  }
}

const EVENTS = [removal("doc-1", 1), removal("doc-2", 2), removal("doc-3", 3)]

/** A workspace folder in the test's own temporary folder: its stream `drive` holds EVENTS, and its stream `chat` nothing. */
function workspace(): string {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "drive.jsonl"), EVENTS.map((event) => `${JSON.stringify(event)}\n`).join(""))
  fs.writeFileSync(path.join(folder, "chat.jsonl"), "")
  return folder
}

/** The test platform's files, with a note of every folder they were asked to open. */
function notedFiles(): { files(root: string): Files; opened: string[] } {
  const platform = createTestPlatform()
  const opened: string[] = []
  return {
    opened,
    files(root) {
      opened.push(root)
      return platform.files(root)
    }
  }
}

/** An account's configuration around its source's own options: it reads all of the stream `drive`, unless told which streams. */
function configOf(options: unknown, containers: string[] = ["drive"]): unknown {
  return { containers, since: null, options }
}

/** What a connector is built from: the seams of a test platform, and the secrets of a core that holds none. */
function optionsWith(files: (root: string) => Files, config: unknown): ConnectorOptions {
  const { http, sockets, workers, clock, logger } = createTestPlatform()
  return { config, files, http, sockets, workers, clock, logger, secret: (slot) => Promise.reject(new SecretNotHeldError(slot)) }
}

/** What a connector that asks its source is built from: a platform's seams, and the secrets of a core that holds the account's key. */
function heldOn({ files, http, sockets, workers, clock, logger }: TestPlatform, config: unknown): ConnectorOptions {
  return { config, files, http, sockets, workers, clock, logger, secret: () => Promise.resolve(KEY) }
}

/** A folder of notes in the test's own temporary folder, as a folder on this Mac that an account reads. */
function notes(): string {
  const folder = path.join(ownTempHome().home, "notes")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "plan.md"), "# Plan\n\nShip the folder reader.\n")
  fs.writeFileSync(path.join(folder, "review.md"), "# Review\n\nThe rollout went well.\n")
  return folder
}

// Slack's replies, written from its reference as it stood on 2026-12-06 and not recorded: the private channel `ledger` of the
// made-up workspace at tallybrook.slack.com, read by Maya Okafor's token from ten days before the tests' clock.
const SLACK_LEDGER = "C0123ABCD"
const SLACK_SINCE = "2024-11-26T12:00:00.000Z"
const SLACK_SINCE_TS = "1732622400.000000"
/** The scopes an app made from the manifest without direct messages holds, as Slack's header lists them. */
const SLACK_CHANNEL_SCOPES = "channels:history,groups:history,channels:read,groups:read,users:read"
/** The first page of conversations a check asks for, of channels alone. */
const SLACK_CHANNELS = "users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200"

/** What auth.test answers for Maya's token, which holds the scopes of channels. */
function slackMe(): RecordedResponse {
  const me = {
    ok: true,
    url: "https://tallybrook.slack.com/",
    team: "Tallybrook",
    user: "mokafor",
    team_id: "T0123ABCD",
    user_id: "U0123ABCD"
  }
  return slack.json(me, 200, { "x-oauth-scopes": SLACK_CHANNEL_SCOPES })
}

/** What a walk of `ledger` asks first: who the token acts as and where, and what the channel is. */
function slackLookUp(): RecordedExchange[] {
  const flags = { is_channel: true, is_im: false, is_mpim: false, is_private: true, is_archived: false, is_ext_shared: false }
  return [
    slack.authTest(slackMe()),
    slack.get(
      `conversations.info?channel=${SLACK_LEDGER}`,
      slack.json({ ok: true, channel: { id: SLACK_LEDGER, name: "ledger", ...flags } })
    )
  ]
}

/** The address of `ledger`'s first page of history after `/api/`, from `oldest` to 5,000 ms before the tests' clock. */
function slackHistory(limit: number, oldest: string): string {
  return `conversations.history?channel=${SLACK_LEDGER}&limit=${limit}&oldest=${oldest}&latest=1733486395.000000&inclusive=false`
}

/** A page of history that holds nothing and is the last. */
function slackNothingMore(): RecordedResponse {
  return slack.json({ ok: true, messages: [], has_more: false, response_metadata: { next_cursor: "" } })
}

/** What a check of Maya's token asks, and Slack's answers: the five scopes of channels, and no conversation to offer. */
function slackCheck(api?: string): RecordedExchange[] {
  return [
    slack.authTest(slackMe(), api),
    slack.get(SLACK_CHANNELS, slack.json({ ok: true, channels: [], response_metadata: { next_cursor: "" } }), api)
  ]
}

/** What a Slack connector is built from: a platform's seams, and a core that holds a user token of Slack's form for the account. */
function slackHeldOn({ files, http, sockets, workers, clock, logger }: TestPlatform, config: unknown): ConnectorOptions {
  return { config, files, http, sockets, workers, clock, logger, secret: () => Promise.resolve(slack.TOKEN) }
}

/** A configuration each source's connector can be built from. The compiler asks for one with every new source. */
const BUILDABLE: Record<SourceName, () => unknown> = {
  fixture: () => configOf({ path: workspace() }),
  linear: () => configOf({}, []),
  github: () => configOf({}, []),
  slack: () => configOf({}, []),
  google: () => configOf({}, []),
  notion: () => configOf({}, []),
  localfs: () => configOf({ path: notes() }, ["."])
}

async function collect(batches: AsyncIterable<Batch>): Promise<Batch[]> {
  const collected: Batch[] = []
  for await (const batch of batches) collected.push(batch)
  return collected
}

/** What the call throws, or undefined when it returns. */
function refusalOf(source: string, config: unknown, files: (root: string) => Files): unknown {
  try {
    createConnector(CONNECTORS, source, optionsWith(files, config))
  } catch (err) {
    return err
  }
  return undefined
}

describe("CONNECTORS", () => {
  test("holds an entry for every source the protocol names, and for no other", () => {
    expect(Object.keys(CONNECTORS)).toEqual(SOURCE_NAMES)
  })

  // A source has one name: its accounts are stored under the entry's, and what is read by id under the connector's.
  test.each(SOURCE_NAMES)("the entry of %s builds a connector that carries the entry's name", (source) => {
    const connector = createConnector(CONNECTORS, source, optionsWith(notedFiles().files, BUILDABLE[source]()))

    expect(connector.source).toBe(source)
  })

  // A slot is typed by its source, so the compiler refuses a connector that asks for a secret its source does not have.
  test("lets a connector ask only for a slot of its own source's secrets", () => {
    expectTypeOf<Parameters<BuildOptions<"fixture">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<ConnectorOptions<"fixture">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<BuildOptions<"linear">["secret"]>[0]>().toEqualTypeOf<"apiKey">()
    expectTypeOf<Parameters<ConnectorOptions<"linear">["secret"]>[0]>().toEqualTypeOf<"apiKey">()
    expectTypeOf<Parameters<BuildOptions<"github">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<ConnectorOptions<"github">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<BuildOptions<"slack">["secret"]>[0]>().toEqualTypeOf<"userToken">()
    expectTypeOf<Parameters<ConnectorOptions<"slack">["secret"]>[0]>().toEqualTypeOf<"userToken">()
    expectTypeOf<Parameters<BuildOptions<"google">["secret"]>[0]>().toEqualTypeOf<"clientId" | "clientSecret" | "refreshToken">()
    expectTypeOf<Parameters<ConnectorOptions<"google">["secret"]>[0]>().toEqualTypeOf<"clientId" | "clientSecret" | "refreshToken">()
    expectTypeOf<Parameters<BuildOptions<"notion">["secret"]>[0]>().toEqualTypeOf<"token">()
    expectTypeOf<Parameters<ConnectorOptions<"notion">["secret"]>[0]>().toEqualTypeOf<"token">()
    // A folder holds no credential, so its connector can ask for no secret at all.
    expectTypeOf<Parameters<BuildOptions<"localfs">["secret"]>[0]>().toEqualTypeOf<never>()
  })

  // The fixture reads a folder: it makes no request, so no response of its source tells of a rate limit.
  test("declares no rate profile for the fixture", () => {
    expect(CONNECTORS.fixture.rateProfile).toBeNull()
  })

  // Whoever allows Linear's host allows it with the entry's profile: with none, a reply that limits would name no time to wait until.
  test("declares for Linear the rate profile its replies are read by", () => {
    expect(CONNECTORS.linear.rateProfile).toBe(LINEAR_RATE_PROFILE)
  })

  // Slack's replies tell of no budget: a 429 alone limits, and it is read by the profile Slack's host is allowed with.
  test("declares for Slack the rate profile its replies are read by", () => {
    expect(CONNECTORS.slack.rateProfile).toBe(SLACK_RATE_PROFILE)
  })

  // An earlier `since` restarts no stream of a source that would read nothing older for it.
  test("declares how far back a read reaches at most for Slack alone: 90 days, whatever `since` says", () => {
    const bounded = Object.entries(CONNECTORS).flatMap(([source, entry]) =>
      entry.historyMs === undefined ? [] : [[source, entry.historyMs]]
    )

    expect(bounded).toEqual([["slack", 7_776_000_000]])
  })

  // Google's replies tell of no budget either: a 429 limits, and a time is kept only from a retry-after.
  test("declares for Google the rate profile its replies are read by", () => {
    expect(CONNECTORS.google.rateProfile).toBe(GOOGLE_RATE_PROFILE)
  })
})

describe("createConnector", () => {
  test("builds the fixture connector on the folder its options name, opened through the files it was handed, to read the containers chosen", async () => {
    const folder = workspace()
    const { files, opened } = notedFiles()

    const connector = createConnector(CONNECTORS, "fixture", optionsWith(files, configOf({ path: folder }, ["drive"])))

    expect(opened).toEqual([folder])
    expect(await connector.streams()).toEqual(["drive"])
    expect(await collect(connector.sync("drive", null, WINDOW, NEVER))).toEqual([
      { events: EVENTS, cursor: { line: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }, failures: [] }
    ])
  })

  test("builds from a configuration with nothing chosen yet: the connector has no stream, and its check still offers every stream of the folder", async () => {
    const config = { containers: [], since: null, options: { path: workspace() } }

    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    expect(await connector.streams()).toEqual([])
    expect((await connector.check(NEVER)).containers).toEqual([
      { id: "chat", name: "chat", visibility: "public" },
      { id: "drive", name: "drive", visibility: "public" }
    ])
  })

  test("hands the fixture connector the batch size its options give", async () => {
    const config = configOf({ path: workspace(), batchSize: 2 })
    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    const batches = await collect(connector.sync("drive", null, WINDOW, NEVER))

    expect(batches.map((batch) => batch.events.length)).toEqual([2, 1])
  })

  test("has the fixture connector read its folder whole, whatever the configuration's since says", async () => {
    const config = { containers: ["drive"], since: "2030-01-01T00:00:00.000Z", options: { path: workspace() } }
    const connector = createConnector(CONNECTORS, "fixture", optionsWith(notedFiles().files, config))

    const batches = await collect(connector.sync("drive", null, WINDOW, NEVER))

    expect(batches.flatMap((batch) => batch.events)).toEqual(EVENTS)
  })

  test("builds a folder's connector from an absolute path", async () => {
    const folder = notes()
    const { files, opened } = notedFiles()

    const connector = createConnector(CONNECTORS, "localfs", optionsWith(files, configOf({ path: folder, batchSize: 1 }, ["."])))
    const batches = await collect(connector.sync(".", null, WINDOW, NEVER))

    expect(opened).toEqual([folder])
    expect(await connector.streams()).toEqual(["."])
    // A batch of one file each, and the last says that the scan went through the folder whole.
    expect(batches.map(({ events }) => events.length)).toEqual([1, 1, 0])
    // Each file's address is made of the folder's path, which the connector is handed beside its files.
    expect(batches.flatMap(({ events }) => events.map((event) => PAYLOAD_SCHEMAS.document.parse(event.payload).url))).toEqual([
      pathToFileURL(path.join(folder, "plan.md")).href,
      pathToFileURL(path.join(folder, "review.md")).href
    ])
  })

  test("refuses a relative path, an unknown option and a since that is not null", () => {
    const folder = notes()
    const configs = [
      configOf({ path: "notes" }, ["."]),
      configOf({ path: folder, depth: 3 }, ["."]),
      // An earlier since would clear the stream's cursor, and with it the ids of the files that were moved or saved anew.
      { containers: ["."], since: "2026-01-01T00:00:00.000Z", options: { path: folder } }
    ]
    const tried = configs.map((config) => {
      const { files, opened } = notedFiles()
      return { refusal: refusalOf("localfs", config, files), opened }
    })

    expect(tried.map(({ refusal }) => refusal)).toEqual(configs.map(() => expect.any(RpcError)))
    expect(tried.map(({ refusal }) => refusal)).toMatchObject([
      { code: "invalid_params", message: "the localfs connector's config is invalid: options.path: custom" },
      { code: "invalid_params", message: "the localfs connector's config is invalid: options: unrecognized_keys" },
      { code: "invalid_params", message: "a folder is read whole: its since must be null" }
    ])
    // Each is refused before the folder is opened.
    expect(tried.map(({ opened }) => opened)).toEqual([[], [], []])
  })

  test("builds the Linear connector with nothing chosen: it has no stream", async () => {
    const connector = createConnector(CONNECTORS, "linear", optionsWith(notedFiles().files, configOf({}, [])))

    expect(await connector.streams()).toEqual([])
  })

  test("hands the Linear connector its teams, its since, its page size and its key", async () => {
    const config = { containers: ["t1", "t2"], since: SINCE, options: { pageSize: 3 } }
    const platform = platformOn([firstReply(), pageOf(), pageOf()])

    const connector = createConnector(CONNECTORS, "linear", heldOn(platform, config))
    const read = await ended(connector.sync("comments:t1", null, { end: new Date(platform.clock.now()).toISOString() }, NEVER))

    expect(await connector.streams()).toEqual([
      "people",
      "issues:t1",
      "comments:t1",
      "projects:t1",
      "issues:t2",
      "comments:t2",
      "projects:t2"
    ])
    expect(read.failure).toBeUndefined()
    expect(askedOf(platform)).toEqual([
      commentsChanged(SINCE),
      commentsPage(SINCE, "2026-11-27T00:00:00.000Z", { first: 3 }),
      commentsPage("2026-11-26T23:59:00.000Z", UNTIL, { first: 3 })
    ])
    expect(platform.http.requests.map(({ url, headers }) => [url, headers.authorization])).toEqual(
      Array.from({ length: 3 }, () => ["https://api.linear.app/graphql", KEY])
    )
  })

  test("has the Linear connector ask at the address that replaces Linear's own", async () => {
    const platform = platformOn([firstReply({ list: UNCHANGED })], STAND_IN)

    const connector = createConnector(CONNECTORS, "linear", { ...heldOn(platform, configOf({}, ["t1"])), baseUrl: STAND_IN })
    const read = await ended(connector.sync("comments:t1", null, WINDOW, NEVER))

    expect(read.failure).toBeUndefined()
    expect(platform.http.requests.map(({ url }) => url)).toEqual([`${STAND_IN}/graphql`])
  })

  test("takes a page size of 1 and of 50 among the Linear connector's options, and no option at all", () => {
    const refusals = [{}, { pageSize: 1 }, { pageSize: 50 }].map((options) =>
      refusalOf("linear", configOf(options, []), notedFiles().files)
    )

    expect(refusals).toEqual([undefined, undefined, undefined])
  })

  test.each([
    [{ pageSize: 0 }, "options.pageSize: too_small"],
    [{ pageSize: 51 }, "options.pageSize: too_big"],
    [{ pageSize: 2.5 }, "options.pageSize: invalid_type"],
    [{ teams: [] }, "options: unrecognized_keys"]
  ])("refuses the Linear options %j: a page size is a whole number from 1 to 50, and no other option is known", (options, fault) => {
    const refusal = refusalOf("linear", configOf(options, []), notedFiles().files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the linear connector's config is invalid: ${fault}` })
  })

  test("builds the Slack connector with nothing chosen: it has no stream", async () => {
    const connector = createConnector(CONNECTORS, "slack", optionsWith(notedFiles().files, configOf({}, [])))

    expect(await connector.streams()).toEqual([])
  })

  test("hands the Slack connector its conversations, its since, its page size and its user token", async () => {
    const config = { containers: [SLACK_LEDGER, "C0456EFGH"], since: SLACK_SINCE, options: { pageSize: 3 } }
    const platform = slack.platformOn([...slackLookUp(), slack.get(slackHistory(3, SLACK_SINCE_TS), slackNothingMore()), ...slackCheck()])
    const slots: string[] = []
    const secret: ConnectorOptions<"slack">["secret"] = (slot) => {
      slots.push(slot)
      return Promise.resolve(slack.TOKEN)
    }

    const connector = createConnector(CONNECTORS, "slack", { ...slackHeldOn(platform, config), secret })
    const read = await ended(connector.sync(SLACK_LEDGER, null, { end: new Date(platform.clock.now()).toISOString() }, NEVER))
    const check = await connector.check(NEVER)

    expect(await connector.streams()).toEqual(["people", SLACK_LEDGER, "C0456EFGH"])
    expect([read.failure, check.problem]).toEqual([undefined, null])
    // The first walk reaches back to the account's since, and a check offers no direct message where the options do not say so.
    expect(slack.askedOf(platform)).toEqual([
      "auth.test",
      `conversations.info?channel=${SLACK_LEDGER}`,
      slackHistory(3, SLACK_SINCE_TS),
      "auth.test",
      SLACK_CHANNELS
    ])
    // The token is asked for anew before each request, under the one slot Slack's accounts have, and sent as a bearer.
    expect(slots).toEqual(Array.from({ length: 5 }, () => "userToken"))
    expect(platform.http.requests.map(({ headers }) => headers.authorization)).toEqual(
      Array.from({ length: 5 }, () => `Bearer ${slack.TOKEN}`)
    )
  })

  test("hands the Slack connector that the account reads direct messages where its options say so", async () => {
    const platform = slack.platformOn([slack.authTest(slackMe())])

    const connector = createConnector(CONNECTORS, "slack", slackHeldOn(platform, configOf({ directMessages: true }, [])))
    const check = await connector.check(NEVER)

    // The token was made without the scopes that reading direct messages adds: those are what it lacks.
    expect(check).toMatchObject({ problem: "forbidden", missing: ["im:history", "mpim:history", "im:read", "mpim:read"] })
    expect(slack.askedOf(platform)).toEqual(["auth.test"])
  })

  test("has the Slack connector ask at the address that replaces Slack's own", async () => {
    const api = `${STAND_IN}/api`
    const platform = slack.platformOn(slackCheck(api), STAND_IN)

    const connector = createConnector(CONNECTORS, "slack", { ...slackHeldOn(platform, configOf({}, [])), baseUrl: STAND_IN })
    const check = await connector.check(NEVER)

    expect(check.problem).toBeNull()
    expect(platform.http.requests.map(({ url }) => url)).toEqual([`${api}/auth.test`, `${api}/${SLACK_CHANNELS}`])
  })

  test("takes a page size of 1 and of 200, whether direct messages are read, and no option at all for the Slack connector", () => {
    const refusals = [{}, { pageSize: 1 }, { pageSize: 200 }, { directMessages: true }, { directMessages: false, pageSize: 2 }].map(
      (options) => refusalOf("slack", configOf(options, []), notedFiles().files)
    )

    expect(refusals).toEqual([undefined, undefined, undefined, undefined, undefined])
  })

  test.each([
    [{ pageSize: 0 }, "options.pageSize: too_small"],
    [{ pageSize: 201 }, "options.pageSize: too_big"],
    [{ directMessages: "yes" }, "options.directMessages: invalid_type"],
    [{ channel: "C1" }, "options: unrecognized_keys"]
  ])("refuses the Slack options %j: a page size is a whole number from 1 to 200, and no option names a conversation", (options, fault) => {
    const refusal = refusalOf("slack", configOf(options, []), notedFiles().files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the slack connector's config is invalid: ${fault}` })
  })

  test("hands the Google connector the account's three secrets by their slots, and has it ask at the address that replaces Google's own", async () => {
    const allowList = createAllowList()
    allowSource(allowList, CONNECTORS.google, STAND_IN)
    const refreshed = { access_token: "made-up-access-token", expires_in: 3_599, token_type: "Bearer" }
    const platform = createTestPlatform({
      allowList,
      recordings: [{ request: { method: "POST", url: `${STAND_IN}/token` }, response: { status: 200, body: JSON.stringify(refreshed) } }]
    })
    const slots: string[] = []
    const secret: ConnectorOptions<"google">["secret"] = (slot) => {
      slots.push(slot)
      return Promise.resolve(`made-up-${slot}`)
    }

    const connector = createConnector(CONNECTORS, "google", { ...heldOn(platform, configOf({}, [])), secret, baseUrl: STAND_IN })
    const check = await connector.check(NEVER)

    expect(check.problem).toBeNull()
    expect(slots).toEqual(["clientId", "clientSecret", "refreshToken"])
    expect(platform.http.requests.map(({ url }) => url)).toEqual([`${STAND_IN}/token`])
    expect([...new URLSearchParams(platform.http.requests[0]?.body)]).toEqual([
      ["grant_type", "refresh_token"],
      ["refresh_token", "made-up-refreshToken"],
      ["client_id", "made-up-clientId"],
      ["client_secret", "made-up-clientSecret"]
    ])
  })

  test.each([
    [{ pageSize: 1 }, "options: unrecognized_keys"],
    [{ calendarId: "primary" }, "options: unrecognized_keys"]
  ])("refuses the Google options %j: nothing of a calendar is chosen", (options, fault) => {
    const refusal = refusalOf("google", configOf(options, []), notedFiles().files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the google connector's config is invalid: ${fault}` })
  })

  test("hands a source's builder every seam it was handed, the checked configuration, and the address that replaces the source's own", () => {
    const folder = workspace()
    const handed: BuildOptions[] = []
    // A registry of a test's own is the real one with an entry replaced, so it still compiles when a source is added.
    const registry: ConnectorRegistry = {
      ...CONNECTORS,
      fixture: {
        ...CONNECTORS.fixture,
        build(options) {
          handed.push(options)
          return CONNECTORS.fixture.build(options)
        }
      }
    }
    const options = optionsWith(notedFiles().files, configOf({ path: folder }))

    createConnector(registry, "fixture", { ...options, baseUrl: "http://localhost:4010" })
    createConnector(registry, "fixture", options)

    const [replaced, atItsOwn] = handed
    expect(handed).toHaveLength(2)
    expect(replaced?.files).toBe(options.files)
    expect(replaced?.http).toBe(options.http)
    expect(replaced?.sockets).toBe(options.sockets)
    expect(replaced?.workers).toBe(options.workers)
    expect(replaced?.clock).toBe(options.clock)
    expect(replaced?.logger).toBe(options.logger)
    expect(replaced?.secret).toBe(options.secret)
    expect(replaced?.config).toEqual({ containers: ["drive"], since: null, options: { path: folder } })
    expect(replaced?.baseUrl).toBe("http://localhost:4010")
    expect(atItsOwn?.baseUrl).toBeUndefined()
  })

  test.each(["jira", "Slack", "Fixture", "fixture ", "", "constructor", "toString", "__proto__", "what a client typed"])(
    "refuses the source %j, for which no connector exists, without repeating its name",
    (source) => {
      const { files, opened } = notedFiles()

      const refusal = refusalOf(source, configOf({ path: "/made-up/workspace" }), files)

      expect(refusal).toBeInstanceOf(RpcError)
      expect(refusal).toMatchObject({
        code: "not_found",
        message: "no connector exists for that source; the sources are: fixture, linear, github, slack, google, notion, localfs"
      })
      expect(opened).toEqual([])
    }
  )

  test.each([
    [undefined, "(root): invalid_type"],
    [null, "(root): invalid_type"],
    ["/made-up/workspace", "(root): invalid_type"],
    // The shape a configuration had before it named containers.
    [{ path: "/made-up/workspace" }, "containers: invalid_type; since: invalid_type; options: invalid_type; (root): unrecognized_keys"],
    [configOf({}), "options.path: invalid_type"],
    [configOf({ path: 7 }), "options.path: invalid_type"],
    [configOf({ path: "relative/workspace" }), "options.path: custom"],
    [configOf({ path: "" }), "options.path: custom"],
    [configOf({ path: "/made-up/workspace", batchSize: 0 }), "options.batchSize: too_small"],
    [configOf({ path: "/made-up/workspace", batchSize: 2.5 }), "options.batchSize: invalid_type"],
    [configOf({ path: "/made-up/workspace", batchSize: "10" }), "options.batchSize: invalid_type"],
    [configOf({ path: "/made-up/workspace", depth: 2 }), "options: unrecognized_keys"],
    [{ containers: [], since: null }, "options: invalid_type"],
    [{ containers: "drive", since: null, options: { path: "/made-up/workspace" } }, "containers: invalid_type"],
    [{ containers: [""], since: null, options: { path: "/made-up/workspace" } }, "containers.0: too_small"],
    [{ since: null, options: { path: "/made-up/workspace" } }, "containers: invalid_type"],
    [{ containers: [], since: "yesterday", options: { path: "/made-up/workspace" } }, "since: invalid_format"],
    [{ containers: [], since: "2026-03-02T09:00:00Z", options: { path: "/made-up/workspace" } }, "since: invalid_format"],
    [{ containers: [], options: { path: "/made-up/workspace" } }, "since: invalid_type"],
    [{ containers: [], since: null, options: { path: "/made-up/workspace" }, depth: 2 }, "(root): unrecognized_keys"]
  ])("refuses the fixture config %j, which does not match the schema of a configuration or of the fixture's options", (config, fault) => {
    const { files, opened } = notedFiles()

    const refusal = refusalOf("fixture", config, files)

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({ code: "invalid_params", message: `the fixture connector's config is invalid: ${fault}` })
    expect(opened).toEqual([])
  })

  test("its refusal of a config says where the config broke its schema, never what it held", () => {
    const refusal = refusalOf("fixture", configOf({ path: "what a client typed", batchSize: "what else it typed" }), notedFiles().files)

    expect(refusal).toMatchObject({
      message: "the fixture connector's config is invalid: options.path: custom; options.batchSize: invalid_type"
    })
  })
})

describe("sourceReach", () => {
  test("a source is reached at its own hosts, or at the one host of the address given in their place", () => {
    const entry = { hosts: ["tracker.example.test", "files.example.test"] }

    expect(sourceReach(entry, undefined)).toEqual({ baseUrl: undefined, hosts: ["tracker.example.test", "files.example.test"] })
    // The address is handed on as it was set; its host is as the allow-list takes one, with a port that is not the scheme's own.
    expect(sourceReach(entry, "http://LOCALHOST:4010/graphql")).toEqual({
      baseUrl: "http://LOCALHOST:4010/graphql",
      hosts: ["localhost:4010"]
    })
    expect(sourceReach(entry, "https://localhost/v1")).toEqual({ baseUrl: "https://localhost/v1", hosts: ["localhost"] })
    expect(sourceReach(entry, "http://[::1]:4010")).toEqual({ baseUrl: "http://[::1]:4010", hosts: ["[::1]:4010"] })
    expect(sourceReach(CONNECTORS.fixture, undefined)).toEqual({ baseUrl: undefined, hosts: [] })
  })
})

describe("allowSource", () => {
  /** 2026-12-06T06:53:20.000Z: 2,102 seconds before the reset the recorded refusal names. */
  const START = 1_796_540_000_000

  test("allows a source's own hosts with its profile, and answers them with no address in their place", () => {
    const allowList = createAllowList()
    const entry = { hosts: ["tracker.example.test", "files.example.test"], rateProfile: WINDOWED }

    const reach = allowSource(allowList, entry, undefined)

    expect(reach).toEqual({ baseUrl: undefined, hosts: ["tracker.example.test", "files.example.test"] })
    expect(allowList.hosts()).toEqual(["files.example.test", "tracker.example.test"])
    expect(allowList.profile("tracker.example.test")).toBe(WINDOWED)
    expect(allowList.profile("files.example.test")).toBe(WINDOWED)
  })

  test("a source reached at a stand-in is asked there alone, and the stand-in's replies are read by the source's profile", async () => {
    const entry = { hosts: ["tracker.example.test"], rateProfile: WINDOWED }
    const nothingLeft = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796542102", "x-ratelimit-resource": "core" }
    const platform = createTestPlatform({
      clock: new FakeClock(START),
      recordings: [{ request: { method: "GET", url: "http://localhost:4010/v1/items" }, response: { status: 403, headers: nothingLeft } }]
    })
    // The seam asks the whole list; a source's hosts are allowed in a part of it, which revokes its own alone.
    const part = platform.allowList.part()

    const reach = allowSource(part, entry, "http://localhost:4010")
    const reply = await send(platform, { url: `${reach.baseUrl ?? "https://tracker.example.test"}/v1/items` }, NEVER)

    expect(reach).toEqual({ baseUrl: "http://localhost:4010", hosts: ["localhost:4010"] })
    expect(platform.http.requests.map((request) => request.url)).toEqual(["http://localhost:4010/v1/items"])
    // Without the profile this 403 would be a missing permission, and no time would be known.
    expect(replyError(reply)).toMatchObject({ code: "rate_limited", retryAt: 1_796_542_102_000, resource: "core" })
    expect(platform.allowList.hosts()).toEqual(["localhost:4010"])
    await expect(send(platform, { url: "https://tracker.example.test/v1/items" }, NEVER)).rejects.toThrow(HostNotAllowedError)
    for (const host of reach.hosts) part.revoke(host)
    expect(platform.allowList.hosts()).toEqual([])
  })

  // Only its caller knows where the source was reached before: a stand-in's host is in no entry.
  test("takes no host off the list when it is asked again: its caller first revokes the hosts it was answered", () => {
    const entry = { hosts: ["tracker.example.test"], rateProfile: WINDOWED }
    const askedTwice = createAllowList()
    const revokedBetween = createAllowList()

    allowSource(askedTwice, entry, undefined)
    allowSource(askedTwice, entry, "http://localhost:4010")
    const before = allowSource(revokedBetween, entry, undefined)
    for (const host of before.hosts) revokedBetween.revoke(host)
    allowSource(revokedBetween, entry, "http://localhost:4010")

    expect(askedTwice.hosts()).toEqual(["localhost:4010", "tracker.example.test"])
    expect(revokedBetween.hosts()).toEqual(["localhost:4010"])
  })

  test("a source with no profile has its hosts allowed with none", () => {
    const allowList = createAllowList()

    allowSource(allowList, { hosts: ["tracker.example.test"], rateProfile: null }, undefined)

    expect(allowList.hosts()).toEqual(["tracker.example.test"])
    expect(allowList.profile("tracker.example.test")).toBeNull()
  })
})
