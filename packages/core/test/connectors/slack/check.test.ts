import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import type { CheckResult, Container } from "../../../src/connectors/contract"
import { RateLimitedError, SecretNotHeldError } from "../../../src/connectors/errors"
import { checkCredential, CONVERSATION_PAGES } from "../../../src/connectors/slack/check"
import { CHANNEL_SCOPES, DIRECT_MESSAGE_SCOPES } from "../../../src/connectors/slack/manifest"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { askedOf, authTest, clientOf, failureOf, get, json, NEVER, NOW, platformOn, turns, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the pages of auth.test,
// users.conversations and users.info (their examples and error lists), the page on installing with OAuth (the header
// x-oauth-scopes) and the guide to paging. Made up: Maya Okafor of the workspace at tallybrook.slack.com, its people and its
// conversations.

/** The scopes an app made from the manifest without direct messages holds, as Slack's header lists them. */
const CHANNEL_GRANTS = "channels:history,groups:history,channels:read,groups:read,users:read"
/** The scopes of one made from the manifest with them. */
const ALL_GRANTS = `${CHANNEL_GRANTS},im:history,mpim:history,im:read,mpim:read`
/** The first page of conversations a check asks for: of channels alone, and of every kind for an account that reads direct messages. */
const CHANNELS = "users.conversations?types=public_channel%2Cprivate_channel&exclude_archived=true&limit=200"
const EVERY_KIND = "users.conversations?types=public_channel%2Cprivate_channel%2Cmpim%2Cim&exclude_archived=true&limit=200"
/** The second page of conversations of every kind. */
const SECOND = `${EVERY_KIND}&cursor=page-2`
/** Where Theo's name is asked, and Jonas's. */
const THEO_ASKED = "users.info?user=W0456EFGH"
const JONAS_ASKED = "users.info?user=U0789IJKL"
/** A made-up text, put where Slack writes words of its own: nothing of it may reach a log record or an error. */
const PLANTED = "kestrel-quarry opens at nine"

/** What auth.test answers for Maya's token. */
const ME = {
  ok: true,
  url: "https://tallybrook.slack.com/",
  team: "Tallybrook",
  user: "mokafor",
  team_id: "T0123ABCD",
  user_id: "U0123ABCD"
}
/** What users.info answers of Theo. */
const THEO_INFO = {
  ok: true,
  user: {
    id: "W0456EFGH",
    name: "tbrandt",
    deleted: false,
    profile: { real_name: "Theo Brandt", display_name: "Theo Brandt" },
    updated: 1733400100
  }
}
/** And of Jonas, who is shown by the name he chose. */
const JONAS_INFO = {
  ok: true,
  user: {
    id: "U0789IJKL",
    name: "jlinde",
    deleted: false,
    profile: { real_name: "Jonas Linde", display_name: "Jonas" },
    updated: 1733400200
  }
}

/** A channel as users.conversations lists it, public unless `members` say otherwise, with members the check does not read. */
function channel(id: string, name: string, members: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name,
    is_channel: true,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: false,
    is_archived: false,
    is_general: false,
    is_shared: false,
    is_ext_shared: false,
    is_org_shared: false,
    is_pending_ext_shared: false,
    created: 1449252889,
    creator: "U0123ABCD",
    name_normalized: name,
    topic: { value: "", creator: "", last_set: 0 },
    purpose: { value: "", creator: "", last_set: 0 },
    previous_names: [],
    ...members
  }
}
const LEDGER = channel("C0123ABCD", "ledger", { is_private: true })
const GENERAL = channel("C0456EFGH", "general")
const RANDOM = channel("C0789IJKL", "random")
/** A direct message with Theo, as Slack lists one: no name, and none of a channel's flags. */
const WITH_THEO = {
  id: "D0123ABCD",
  created: 1498500348,
  is_im: true,
  is_org_shared: false,
  user: "W0456EFGH",
  is_user_deleted: false,
  priority: 0
}
/** A direct message with Jonas. */
const WITH_JONAS = { ...WITH_THEO, id: "D0789IJKL", user: "U0789IJKL" }
/** A direct message among several people, which Slack names by who is in it. */
const GROUP = channel("G0123ABCD", "mpdm-mokafor--tbrandt--jlinde-1", {
  is_channel: false,
  is_group: true,
  is_mpim: true,
  is_private: true
})

/** How each is offered. */
const OFFERED_LEDGER: Container = { id: "C0123ABCD", name: "ledger", visibility: "private" }
const OFFERED_GENERAL: Container = { id: "C0456EFGH", name: "general", visibility: "public" }
const OFFERED_RANDOM: Container = { id: "C0789IJKL", name: "random", visibility: "public" }
const OFFERED_THEO: Container = { id: "D0123ABCD", name: "Theo Brandt", visibility: "dm" }
const OFFERED_JONAS: Container = { id: "D0789IJKL", name: "Jonas", visibility: "dm" }
const OFFERED_GROUP: Container = { id: "G0123ABCD", name: "mpdm-mokafor--tbrandt--jlinde-1", visibility: "dm" }

const IDENTITY = { ref: "slack:user:U0123ABCD", name: "mokafor" }
/** What a check answers of a token that passes, before its conversations are counted in. */
const PASSED: CheckResult = { problem: null, identity: IDENTITY, missing: [], containers: [], expiresAt: null }
/** What a check answers of a token Slack does not take, or that is no user token: nothing but that. */
const AUTH_FAILED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }

/** A page of users.conversations: these conversations, and the cursor of the next page where one follows. */
function page(channels: unknown[], next?: string): RecordedResponse {
  return json({ ok: true, channels, response_metadata: { next_cursor: next ?? "" } })
}

/** auth.test answering Maya's token, with the scopes Slack's header names; no header where `scopes` is null. */
function me(scopes: string | null = CHANNEL_GRANTS, body: object = ME): RecordedExchange {
  return authTest(json(body, 200, scopes === null ? {} : { "x-oauth-scopes": scopes }))
}

/**
 * What Slack answers at each address a check of an account that reads direct messages asks, in the order it asks, when all
 * is well: two pages of conversations, and the other person of each direct message named between them.
 */
function well(): Map<string, RecordedResponse> {
  return new Map([
    ["auth.test", json(ME, 200, { "x-oauth-scopes": ALL_GRANTS })],
    [EVERY_KIND, page([LEDGER, WITH_THEO, WITH_JONAS], "page-2")],
    [THEO_ASKED, json(THEO_INFO)],
    [JONAS_ASKED, json(JONAS_INFO)],
    [SECOND, page([GROUP])]
  ])
}

/** The exchanges that play `replies` back, each at its address. */
function exchanges(replies: Map<string, RecordedResponse>): RecordedExchange[] {
  return [...replies].map(([sent, response]) => (sent === "auth.test" ? authTest(response) : get(sent, response)))
}

interface Checking {
  platform: TestPlatform
  /** What a check comes to for an account that reads direct messages, or that does not when omitted. */
  check(directMessages?: boolean, signal?: AbortSignal): Promise<CheckResult>
}

/** A check on a platform that plays `recordings` back, with the made-up token unless `token` hands out another. */
function checkOn(recordings: RecordedExchange[], token?: () => Promise<string>): Checking {
  const platform = platformOn(recordings)
  const client = clientOf(platform, token === undefined ? {} : { userToken: token })
  return { platform, check: (directMessages = false, signal = NEVER) => checkCredential(client, { directMessages }, signal) }
}

/**
 * What a check of an account that reads direct messages comes to when the address `step` is answered by each of `responses`
 * in turn and every other well: the problem it names, or what it rejects with in a word.
 */
async function endsOf(step: string, responses: RecordedResponse[]): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const { check } = checkOn(exchanges(well().set(step, response)))
    ends.push(await check(true).then((result) => result.problem, wordOf))
  }
  return ends
}

describe("the check of a Slack token", () => {
  test("says who the token acts as and offers each channel the user is in, by id, name and visibility", async () => {
    const { platform, check } = checkOn([me(), get(CHANNELS, page([LEDGER, GENERAL]))])

    const result = await check()

    expect(result).toStrictEqual({
      problem: null,
      identity: { ref: "slack:user:U0123ABCD", name: "mokafor" },
      missing: [],
      containers: [
        { id: "C0123ABCD", name: "ledger", visibility: "private" },
        { id: "C0456EFGH", name: "general", visibility: "public" }
      ],
      // With rotation off, as the manifest makes the app, a user token does not expire.
      expiresAt: null
    })
    expect(askedOf(platform)).toEqual(["auth.test", CHANNELS])
    // A check says what it found in its answer alone: the client's line for each request is all the log holds.
    expect(platform.logger.records.map(({ event, fields }) => [event, fields])).toEqual([
      ["request", { method: "auth.test", status: 200 }],
      ["request", { method: "users.conversations", status: 200 }]
    ])
    platform.logger.assertNoContent(["mokafor", "U0123ABCD", "C0123ABCD", "ledger", "general", "tallybrook"])
  })

  test("answers auth_failed for a token that is no user token, with no request, and for one Slack refuses at any request", async () => {
    const unformed = ["xoxb-made-up-token", "xoxe.xoxp-made-up-token", "xoxc-made-up-token", "xoxp-made up", ""]
    const refusals = ["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "two_factor_setup_required"]

    const formed: CheckResult[] = []
    const formAsked: string[][] = []
    for (const token of unformed) {
      const { platform, check } = checkOn(exchanges(well()), () => Promise.resolve(token))
      formed.push(await check(true))
      formAsked.push(askedOf(platform))
    }
    // Each of Slack's words for a token it does not take, at the request that says who the token is, at a list's and at a name's.
    const refused: unknown[][] = []
    for (const error of refusals) {
      const answer = json({ ok: false, error, warning: PLANTED })
      refused.push([await endsOf("auth.test", [answer]), await endsOf(EVERY_KIND, [answer]), await endsOf(THEO_ASKED, [answer])])
    }
    const steps = [...well().keys()]
    const results: CheckResult[] = []
    for (const step of steps)
      results.push(await checkOn(exchanges(well().set(step, json({ ok: false, error: "invalid_auth" })))).check(true))

    expect(formed).toStrictEqual(unformed.map(() => AUTH_FAILED))
    expect(formAsked).toEqual(unformed.map(() => []))
    expect(refused).toEqual(refusals.map(() => [["auth_failed"], ["auth_failed"], ["auth_failed"]]))
    // Of a refused token nothing learnt before the refusal is passed on.
    expect(results).toStrictEqual(steps.map(() => AUTH_FAILED))
    // A 401, which Slack sends for no refused token, says the same.
    expect(await endsOf("auth.test", [{ status: 401 }])).toEqual(["auth_failed"])
  })

  test("names the scopes the token lacks in the order the account needs them, and then lists no conversation", async () => {
    const lacking: Array<{ scopes: string | null; directMessages: boolean; missing: string[] }> = [
      { scopes: "channels:history,groups:history,channels:read,users:read", directMessages: false, missing: ["groups:read"] },
      // No header at all, as from a recording that did not keep it: every scope is missing.
      {
        scopes: null,
        directMessages: false,
        missing: ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"]
      },
      { scopes: "", directMessages: false, missing: [...CHANNEL_SCOPES] },
      // Reading direct messages needs their four scopes too, after the channels'.
      { scopes: CHANNEL_GRANTS, directMessages: true, missing: ["im:history", "mpim:history", "im:read", "mpim:read"] },
      { scopes: `${CHANNEL_GRANTS},im:history,im:read`, directMessages: true, missing: ["mpim:history", "mpim:read"] },
      {
        scopes: "users:read,im:read",
        directMessages: true,
        missing: ["channels:history", "groups:history", "channels:read", "groups:read", "im:history", "mpim:history", "mpim:read"]
      },
      { scopes: null, directMessages: true, missing: [...CHANNEL_SCOPES, ...DIRECT_MESSAGE_SCOPES] },
      // A scope is Slack's name for it to the letter.
      { scopes: CHANNEL_GRANTS.replace("channels:history", "Channels:History"), directMessages: false, missing: ["channels:history"] },
      { scopes: CHANNEL_GRANTS.replace("users:read", "users:read.email"), directMessages: false, missing: ["users:read"] },
      { scopes: CHANNEL_GRANTS.replaceAll(",", ";"), directMessages: false, missing: [...CHANNEL_SCOPES] }
    ]

    const results: CheckResult[] = []
    const asked: string[][] = []
    for (const { scopes, directMessages } of lacking) {
      const { platform, check } = checkOn([me(scopes), get(CHANNELS, page([LEDGER])), get(EVERY_KIND, page([LEDGER]))])
      results.push(await check(directMessages))
      asked.push(askedOf(platform))
    }

    // Who the token acts as is said, and nothing is offered: an account with a problem can choose nothing.
    expect(results).toStrictEqual(lacking.map(({ missing }) => ({ ...PASSED, problem: "forbidden", missing })))
    expect(asked).toEqual(lacking.map(() => ["auth.test"]))
    expect([CHANNEL_SCOPES, DIRECT_MESSAGE_SCOPES]).toEqual([
      ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"],
      ["im:history", "mpim:history", "im:read", "mpim:read"]
    ])
  })

  test("takes the scopes in any order and however Slack spaces them, with any more the token holds", async () => {
    const held = [
      CHANNEL_GRANTS,
      ALL_GRANTS,
      "users:read,groups:read,channels:read,groups:history,channels:history",
      "channels:history, groups:history, channels:read, groups:read, users:read",
      ` ${CHANNEL_GRANTS} `,
      `chat:write,${CHANNEL_GRANTS},,identify`
    ]

    const results: CheckResult[] = []
    for (const scopes of held) results.push(await checkOn([me(scopes), get(CHANNELS, page([LEDGER]))]).check())

    expect(results).toStrictEqual(held.map(() => ({ ...PASSED, containers: [OFFERED_LEDGER] })))
  })

  test("reads the conversations page by page in Slack's order, ten pages at most", async () => {
    const address = (number: number): string => (number === 1 ? CHANNELS : `${CHANNELS}&cursor=page-${number}`)
    const conversation = (number: number): Record<string, unknown> =>
      channel(`C${String(7100 + number).padStart(8, "0")}`, `team-${number}`)
    // Eleven pages of one channel each: every page but the last gives the cursor of the next.
    const eleven = Array.from({ length: 11 }, (_, index) => index + 1)
    const long = checkOn([
      me(),
      ...eleven.map((number) => get(address(number), page([conversation(number)], number < 11 ? `page-${number + 1}` : undefined)))
    ])
    // Two pages, the second asked by Slack's own cursor as it gave it.
    const second = `${CHANNELS}&cursor=dGVhbTpDMDYxRkE1UEI%3D`
    const two = checkOn([me(), get(CHANNELS, page([GENERAL], "dGVhbTpDMDYxRkE1UEI=")), get(second, page([LEDGER, RANDOM]))])

    const cut = await long.check()
    const whole = await two.check()

    expect(CONVERSATION_PAGES).toBe(10)
    // The tenth page is asked for and the eleventh is not: a user in more conversations is offered those of the first ten pages.
    expect(askedOf(long.platform)).toEqual(["auth.test", ...eleven.slice(0, 10).map(address)])
    expect(cut).toStrictEqual({
      ...PASSED,
      containers: eleven
        .slice(0, 10)
        .map((number) => ({ id: `C${String(7100 + number).padStart(8, "0")}`, name: `team-${number}`, visibility: "public" }))
    })
    expect(askedOf(two.platform)).toEqual(["auth.test", CHANNELS, second])
    expect(whole.containers).toEqual([OFFERED_GENERAL, OFFERED_LEDGER, OFFERED_RANDOM])
  })

  test("ends the list where Slack's cursor is empty, null or left out, and goes on past a page that holds nothing", async () => {
    const lastPages = [
      json({ ok: true, channels: [LEDGER], response_metadata: { next_cursor: "" } }),
      json({ ok: true, channels: [LEDGER], response_metadata: { next_cursor: null } }),
      json({ ok: true, channels: [LEDGER], response_metadata: {} }),
      json({ ok: true, channels: [LEDGER] })
    ]

    const ends: CheckResult[] = []
    const asked: string[][] = []
    for (const last of lastPages) {
      const { platform, check } = checkOn([me(), get(CHANNELS, last)])
      ends.push(await check())
      asked.push(askedOf(platform))
    }
    // Slack may give fewer conversations than asked for, none at all, while more follow: only its cursor says.
    const empty = checkOn([me(), get(CHANNELS, page([], "page-2")), get(`${CHANNELS}&cursor=page-2`, page([LEDGER]))])

    expect(ends).toStrictEqual(lastPages.map(() => ({ ...PASSED, containers: [OFFERED_LEDGER] })))
    expect(asked).toEqual(lastPages.map(() => ["auth.test", CHANNELS]))
    expect(await empty.check()).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER] })
    expect(askedOf(empty.platform)).toEqual(["auth.test", CHANNELS, `${CHANNELS}&cursor=page-2`])
  })

  test("offers no archived conversation and none shared with another company, of any kind", async () => {
    const archived = channel("C0999MNOP", "launch-2023", { is_archived: true })
    const shared = channel("C0555QRST", "tallybrook-and-partner", { is_ext_shared: true })
    const sharedPrivately = channel("C0666UVWX", "partner-pricing", { is_private: true, is_ext_shared: true })
    const sharedDirectly = { ...WITH_THEO, id: "D0456EFGH", user: "U0555QRST", is_ext_shared: true }
    const archivedGroup = { ...GROUP, id: "G0456EFGH", is_archived: true }
    const sharedGroup = { ...GROUP, id: "G0789IJKL", is_ext_shared: true }

    const channelsOnly = checkOn([me(), get(CHANNELS, page([archived, LEDGER, shared, sharedPrivately]))])
    const everyKind = checkOn([me(ALL_GRANTS), get(EVERY_KIND, page([archived, sharedDirectly, archivedGroup, sharedGroup, LEDGER]))])

    expect(await channelsOnly.check()).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER] })
    expect(await everyKind.check(true)).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER] })
    // Nobody of a conversation that is not offered is asked for.
    expect(askedOf(everyKind.platform)).toEqual(["auth.test", EVERY_KIND])
  })

  // Slack's page of the conversation object: "Best to treat it as if it were a shared channel".
  test("offers no channel waiting for a share with another company to be approved, as one that is shared", async () => {
    const pending = channel("C0444MNOP", "partner-intro", { is_pending_ext_shared: true })
    const pendingPrivately = channel("C0333IJKL", "partner-terms", { is_private: true, is_pending_ext_shared: true })

    const checking = checkOn([me(), get(CHANNELS, page([pending, LEDGER, pendingPrivately, GENERAL]))])

    expect(await checking.check()).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER, OFFERED_GENERAL] })
  })

  test("offers a direct message and a group one only where the account reads them, the first by the other person's name", async () => {
    // Slack lists what the request names; whatever it lists, the account's choice holds.
    const without = checkOn([me(ALL_GRANTS), get(CHANNELS, page([LEDGER, WITH_THEO, GROUP]))])
    const withThem = checkOn(exchanges(well()))
    // Slack's examples give a direct message no name of its own: one that came with one is still shown by its person's.
    const selfNamed = checkOn([
      me(ALL_GRANTS),
      get(EVERY_KIND, page([{ ...WITH_THEO, name: "W0456EFGH" }])),
      get(THEO_ASKED, json(THEO_INFO))
    ])

    expect(await without.check(false)).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER] })
    expect(askedOf(without.platform)).toEqual(["auth.test", CHANNELS])
    expect(await withThem.check(true)).toStrictEqual({
      ...PASSED,
      containers: [OFFERED_LEDGER, OFFERED_THEO, OFFERED_JONAS, OFFERED_GROUP]
    })
    expect(askedOf(withThem.platform)).toEqual(["auth.test", EVERY_KIND, THEO_ASKED, JONAS_ASKED, SECOND])
    expect(await selfNamed.check(true)).toStrictEqual({ ...PASSED, containers: [OFFERED_THEO] })
  })

  test("offers a conversation whose name Slack does not give under its own id", async () => {
    const unnamed = [
      json({ ok: false, error: "user_not_found" }),
      json({ ok: false, error: "user_not_visible" }),
      json({ ok: true, user: { id: "W0456EFGH", profile: { display_name: "", real_name: null } } })
    ]
    const nobody = { ...WITH_THEO, user: undefined }
    const { name: _group, ...groupUnnamed } = GROUP
    const { name: _channel, ...channelUnnamed } = GENERAL

    const results: CheckResult[] = []
    for (const response of unnamed) results.push(await checkOn(exchanges(well().set(THEO_ASKED, response))).check(true))
    const others = checkOn([me(ALL_GRANTS), get(EVERY_KIND, page([nobody, groupUnnamed, channelUnnamed]))])

    const direct: Container = { id: "D0123ABCD", name: "D0123ABCD", visibility: "dm" }
    expect(results).toStrictEqual(unnamed.map(() => ({ ...PASSED, containers: [OFFERED_LEDGER, direct, OFFERED_JONAS, OFFERED_GROUP] })))
    // A direct message Slack lists with no other person is asked of nobody.
    expect(await others.check(true)).toStrictEqual({
      ...PASSED,
      containers: [
        direct,
        { id: "G0123ABCD", name: "G0123ABCD", visibility: "dm" },
        { id: "C0456EFGH", name: "C0456EFGH", visibility: "public" }
      ]
    })
    expect(askedOf(others.platform)).toEqual(["auth.test", EVERY_KIND])
  })

  test("leaves out a conversation it cannot read, and offers the rest", async () => {
    const unread = [
      channel("X0123ABCD", "not-a-conversation-id"),
      channel("C0123", "too-short"),
      { ...GENERAL, is_private: "yes" },
      { ...GENERAL, is_archived: null },
      { ...WITH_THEO, user: "B0123ABCD" },
      { name: "no-id" },
      "C0456EFGH",
      null
    ]

    const { platform, check } = checkOn([me(ALL_GRANTS), get(EVERY_KIND, page([...unread, LEDGER]))])

    expect(await check(true)).toStrictEqual({ ...PASSED, containers: [OFFERED_LEDGER] })
    expect(askedOf(platform)).toEqual(["auth.test", EVERY_KIND])
  })

  test("takes a workspace's address only where Slack's own are, an Enterprise organization's included", async () => {
    const taken = [
      "https://tallybrook.slack.com/",
      "https://tallybrook-eng.slack.com/",
      "https://tallybrook.enterprise.slack.com/",
      "https://7ally.slack.com/"
    ]
    const refused = [
      "https://acme.slack.com.example.test/",
      "http://tallybrook.slack.com/",
      "https://tallybrook.slack.com",
      "https://tallybrook.slack.com/archives/",
      "https://Tallybrook.slack.com/",
      "https://-tallybrook.slack.com/",
      "https://tallybrook.slack.com./",
      "https://slack.com/",
      "https://tallybrook.eng.slack.com/",
      "https://tallybrook.slack.com:8443/",
      "https://maya@tallybrook.slack.com/",
      "https://tallybrook.slack.com/\n",
      "https://tallybrook.slack.community/",
      "https://tallybrook.slack-gov.com/",
      ""
    ]

    const passed: Array<CheckResult["problem"]> = []
    for (const url of taken)
      passed.push((await checkOn([me(CHANNEL_GRANTS, { ...ME, url }), get(CHANNELS, page([LEDGER]))]).check()).problem)
    const ends: unknown[] = []
    const asked: string[][] = []
    for (const url of refused) {
      const { platform, check } = checkOn([me(CHANNEL_GRANTS, { ...ME, url }), get(CHANNELS, page([LEDGER]))])
      ends.push(await failureOf(check()).then(wordOf))
      asked.push(askedOf(platform))
    }
    // Every message's link is built on it: an address elsewhere is no answer Slack gives, before any scope is looked at.
    const lacking = await failureOf(checkOn([me(null, { ...ME, url: "https://acme.slack.com.example.test/" })]).check()).then(wordOf)

    expect(passed).toEqual(taken.map(() => null))
    expect(ends).toEqual(refused.map(() => "schema_drift at url"))
    expect(asked).toEqual(refused.map(() => ["auth.test"]))
    expect(lacking).toBe("schema_drift at url")
  })

  test("answers forbidden where Slack refuses a request the token may not make, saying who the token is where Slack said it", async () => {
    const refusals = [
      json({ ok: false, error: "missing_scope", needed: "channels:read", provided: "users:read" }),
      json({ ok: false, error: "team_access_not_granted" }),
      json({ ok: false, error: "ekm_access_denied", response_metadata: { messages: [PLANTED] } }),
      { status: 403 }
    ]

    const steps = [...well().keys()]
    const results: CheckResult[][] = []
    for (const step of steps) {
      const answered: CheckResult[] = []
      for (const response of refusals) answered.push(await checkOn(exchanges(well().set(step, response))).check(true))
      results.push(answered)
    }

    const unnamed: CheckResult = { problem: "forbidden", identity: null, missing: [], containers: [], expiresAt: null }
    const named: CheckResult = { ...PASSED, problem: "forbidden" }
    // Slack names no scope a request needs in a word the check reads, and nothing listed before the refusal is offered.
    expect(results).toStrictEqual(steps.map((step) => refusals.map(() => (step === "auth.test" ? unnamed : named))))
    expect(steps).toHaveLength(5)
  })

  test("rejects where Slack limits, does not answer, or answers in a shape it cannot read, and repeats nothing it said", async () => {
    const steps = [...well().keys()]
    const limited = [
      { status: 429, headers: { "retry-after": "30" }, body: JSON.stringify({ ok: false, error: "ratelimited", warning: PLANTED }) },
      json({ ok: false, error: "ratelimited", response_metadata: { messages: [PLANTED] } })
    ]
    const down = json({ ok: false, error: PLANTED }, 500)
    const unanswered = [down, { status: 503, body: `<html>${PLANTED}</html>` }, json({ ok: false, error: "internal_error" })]
    const unread = [{ status: 200, body: `<html>${PLANTED}</html>` }, json({ ok: false, error: "kestrel_quarry_closed" }), { status: 302 }]

    const ends: unknown[][] = []
    for (const step of steps)
      ends.push([...(await endsOf(step, limited)), ...(await endsOf(step, unanswered)), ...(await endsOf(step, unread))])
    // A cursor Slack gave a moment ago and then refuses, and replies that are not what each method answers.
    const shapes = [
      ...(await endsOf(SECOND, [json({ ok: false, error: "invalid_cursor" })])),
      ...(await endsOf("auth.test", [json({ ...ME, user_id: undefined }), json({ ...ME, url: 7 })])),
      ...(await endsOf(EVERY_KIND, [json({ ok: true }), json({ ok: true, channels: { C0123ABCD: LEDGER } })])),
      ...(await endsOf(THEO_ASKED, [json({ ok: true }), json({ ok: true, user: { id: 7 } })]))
    ]
    const failures: unknown[] = []
    for (const response of [...limited, ...unanswered, ...unread])
      failures.push(await failureOf(checkOn(exchanges(well().set(THEO_ASKED, response))).check(true)))
    const logged = checkOn(exchanges(well().set(SECOND, down)))
    await failureOf(logged.check(true))

    const words = [
      "rate_limited",
      "rate_limited",
      "unavailable",
      "unavailable",
      "unavailable",
      "schema_drift at (root)",
      "schema_drift at error",
      "schema_drift at status"
    ]
    expect(ends).toEqual(steps.map(() => words))
    expect(shapes).toEqual([
      "unavailable",
      "schema_drift at user_id",
      "schema_drift at url",
      "schema_drift at channels",
      "schema_drift at channels",
      "schema_drift at user",
      "schema_drift at user.id"
    ])
    // The limit counts from the moment its reply came, and names no time where Slack's answer alone told of it.
    expect(failures[0]).toBeInstanceOf(RateLimitedError)
    expect(failures.slice(0, 2)).toMatchObject([{ retryAt: NOW + 30_000 }, { retryAt: null }])
    expect(inspect(failures)).not.toMatch(/kestrel|quarry/i)
    logged.platform.logger.assertNoContent([PLANTED, "kestrel", "quarry", "Theo Brandt", "ledger"])
  })

  test("passes on that no token is held", async () => {
    const notHeld = new SecretNotHeldError("userToken")
    const { platform, check } = checkOn(exchanges(well()), () => Promise.reject(notHeld))

    // That the core holds no token says nothing of a token: it is no answer of Slack's, and nothing is asked.
    expect(await failureOf(check(true))).toBe(notHeld)
    expect(platform.http.requests).toEqual([])
  })

  test("asks one request after another, and ends with the reason its signal was aborted with", async () => {
    const reason = new Error("the account was removed")
    const steps = [...well().keys()]

    const ends: unknown[] = []
    const asked: string[][] = []
    // Each check finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const late of steps) {
      const replies = new Map(
        [...well()].map(([sent, response]): [string, RecordedResponse] => [
          sent,
          sent === late ? { ...response, afterMs: 1_000 } : response
        ])
      )
      const { platform, check } = checkOn(exchanges(replies))
      const called = new AbortController()
      const checking = failureOf(check(true, called.signal))
      for (let waited = 0; waited < steps.length; waited++) await turns(platform)
      called.abort(reason)
      ends.push(await checking)
      asked.push(askedOf(platform))
    }

    expect(ends).toEqual(steps.map(() => reason))
    // No request is made while the one before it has not answered.
    expect(asked).toEqual(steps.map((_, index) => steps.slice(0, index + 1)))
  })
})
