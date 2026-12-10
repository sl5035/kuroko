import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../../src/connectors/contract"
import { ForbiddenError, RateLimitedError, SecretNotHeldError } from "../../../src/connectors/errors"
import { CHECK_PAGES, checkCredential, READ_CONTENT } from "../../../src/connectors/notion/check"
import { readOf } from "../../../src/connectors/notion/client"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import {
  asked,
  AT_TOP,
  BOT,
  cappedReply,
  clientOf,
  dashed,
  errorReply,
  failureOf,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownPath,
  markdownReply,
  MAYA,
  meReply,
  NEVER,
  NOW,
  ON_CALL,
  pageReply,
  personReply,
  platformOn,
  RELEASE,
  ROW,
  rowReply,
  searchAt,
  TOGGLE,
  TOKEN,
  turns,
  underBlock,
  underPage,
  wordOf
} from "./support"

// The token sees the engineering handbook and the planning page at the top of the workspace, the release process in the
// handbook, a row of its roadmap, the on-call rota in a toggle, the design reviews under a page it cannot see, and an agent's notes.

const ME = "/v1/users/me"
/** Another page at the top of the workspace. */
const PLANNING = "e01853dab05248338f85826b61884659"
/** The design reviews: a page shared with a connection under a page the connection cannot see. */
const DESIGN = "6acc66ae59404bb092b365ff356be2ee"
/** The page that holds the design reviews, which no reply shows. */
const PRODUCT = "4c24ff5122624ed5b3e8002b96c22f45"
/** Notes an agent keeps, and the agent: a page whose parent is of a kind no read follows. */
const AGENT_NOTES = "5c776e546e4f4837b0c2fce1c6af70e7"
const AGENT = "ea12bf60ae65489a87c6701a6e4f7085"
/** A cursor of the form Notion gives, for the reply of a search that comes second. */
const CURSOR = "3f4a1c2e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"
/** A made-up text, put where Notion writes a sentence of its own: nothing of it may be repeated. */
const PLANTED = "lanternfish ledger at dawn"
/** The made-up workspace's name, as Notion gives it beside a token's bot. */
const WORKSPACE_NAME = "Tallybrook"

/** Search's request, as `asked` writes it: a reply of search is told from another by its body alone. */
const SEARCH = "POST /v1/search"

/** The request for a page alone, as `asked` writes it. */
function pageAsked(id: string): string {
  return `GET /v1/pages/${id}`
}

/** The request for a page's Markdown, as `asked` writes it. */
function markdownAsked(id: string): string {
  return `GET ${markdownPath(id)}`
}

/**
 * Each page search shows the token, the newest edit first, as Notion answers on its version of 2026-12-01, with each page's
 * title its only property: of these, the handbook and the planning page alone lie at the top of the workspace.
 */
const SHOWN = [
  pageReply(RELEASE, "Release process", underPage(HANDBOOK)),
  pageReply(HANDBOOK, "Engineering handbook", AT_TOP),
  rowReply(ROW, "Ship the importer", {}),
  pageReply(DESIGN, "Design reviews", underPage(PRODUCT)),
  pageReply(ON_CALL, "On call", underBlock(TOGGLE)),
  pageReply(AGENT_NOTES, "Agent notes", { type: "agent_id", agent_id: dashed(AGENT) }),
  pageReply(PLANNING, "Planning", AT_TOP)
]

/** What a check answers of Maya's personal access token when Notion finds nothing wrong with it. */
const PASSED: CheckResult = {
  problem: null,
  identity: { ref: `notion:user:${MAYA}`, name: "Maya Okafor" },
  missing: [],
  containers: [
    { id: HANDBOOK, name: "Engineering handbook", visibility: "private" },
    { id: PLANNING, name: "Planning", visibility: "private" }
  ],
  expiresAt: null
}
/** What a check answers of a token Notion does not take: nothing but that. */
const AUTH_FAILED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }

/** A reply of the check's search: a hundred pages asked, from the start or from where the reply before it ended. */
function searchReply(response: RecordedResponse, startCursor: string | null = null): RecordedExchange {
  return searchAt(response, { pageSize: 100, startCursor })
}

/** The two ways a check may probe a page, each answered well: the page alone, and its Markdown. */
function probesOf(id: string, title: string): RecordedExchange[] {
  return [
    get(`/v1/pages/${id}`, json(200, pageReply(id, title, AT_TOP))),
    get(markdownPath(id), json(200, markdownReply(id, "What the team keeps here.")))
  ]
}

/**
 * What Notion answers a check of the token `me` names, Maya's personal one unless it says otherwise, when it lacks nothing:
 * search in one reply, and each probe of the handbook and of the planning page the check may make.
 */
function well(me: unknown = meReply("person")): RecordedExchange[] {
  return [
    get(ME, json(200, me)),
    searchReply(json(200, listReply(SHOWN))),
    ...probesOf(HANDBOOK, "Engineering handbook"),
    ...probesOf(PLANNING, "Planning")
  ]
}

/** `GET /v1/users/me` of a token whose bot `owner` owns, named `botName`, in a workspace of that name: undefined leaves it out. */
function meOf(owner: Record<string, unknown>, botName: string | null, workspaceName: string | null | undefined): unknown {
  const bot = { owner, ...(workspaceName === undefined ? {} : { workspace_name: workspaceName }) }
  return { ...meReply("person"), name: botName, bot }
}

/** The owner of a personal access token's bot: Maya, named as given, or by her id alone where the name is undefined. */
function ownedByMaya(name: string | null | undefined): Record<string, unknown> {
  return { type: "user", user: name === undefined ? { object: "user", id: dashed(MAYA) } : personReply(MAYA, name) }
}

/** The owner of an internal connection's bot. */
const OWNED_BY_WORKSPACE = { type: "workspace", workspace: true }

interface Checking {
  platform: TestPlatform
  /** What a check comes to for an account that has chosen the pages `chosen`, none when omitted. */
  check(chosen?: readonly string[], signal?: AbortSignal): Promise<CheckResult>
}

/**
 * A check on a platform that plays `recordings` back, with the made-up token unless `token` hands out another. A recording
 * listed first answers its request before a later one that answers the same.
 */
function checkOn(recordings: RecordedExchange[], token?: () => Promise<string>): Checking {
  const platform = platformOn(recordings)
  const client = clientOf(platform, token === undefined ? {} : { token })
  return { platform, check: (chosen = [], signal = NEVER) => checkCredential(client, chosen, signal) }
}

/** What a check rejects with, in a word, when `first` answers its request and every other is answered well; undefined where it answers. */
async function endOf(first: RecordedExchange, chosen: readonly string[] = []): Promise<unknown> {
  return wordOf(await failureOf(checkOn([first, ...well()]).check(chosen)))
}

/** Each of the eight reads a check made, by its name, in order. */
function readsOf(platform: TestPlatform): unknown[] {
  return platform.http.requests.map(({ method, url }) => readOf(method, new URL(url).pathname))
}

describe("the check of a Notion token", () => {
  test("says that a personal access token acts as its owner, and offers the pages at the top of the workspace by id and title", async () => {
    const { platform, check } = checkOn(well())

    const result = await check()

    // Of pages at the top, a page in one, a row, a page under a page out of sight, one in a toggle and one an agent keeps, a token
    // that sees what its owner sees is offered those at the top of the workspace alone.
    expect(result).toStrictEqual(PASSED)
    expect(asked(platform)).toEqual([`GET ${ME}`, SEARCH, pageAsked(HANDBOOK)])
    // A check says what it found in its answer alone: its log holds the client's lines, which name a read and a status.
    expect(platform.logger.records.map(({ scope, event }) => `${scope}/${event}`)).toEqual([
      "notion/request",
      "notion/request",
      "notion/request"
    ])
    platform.logger.assertNoContent(["Engineering handbook", "Maya Okafor", WORKSPACE_NAME, "Handbook reader", TOKEN])
  })

  test("says that an internal connection acts as its own bot, and offers it too a page shared under one no reply shows", async () => {
    const holder = pageReply(PRODUCT, "Product", AT_TOP)
    const once = checkOn(well(meReply("workspace")))
    // The page that holds the design reviews comes on search's second reply: no reply leaves it unseen.
    const later = checkOn([
      searchReply(json(200, listReply(SHOWN, CURSOR))),
      searchReply(json(200, listReply([holder])), CURSOR),
      ...well(meReply("workspace"))
    ])

    const results = [await once.check(), await later.check()]

    const connection = { ref: `notion:user:${BOT}`, name: "Handbook reader" }
    const design = { id: DESIGN, name: "Design reviews", visibility: "private" }
    const product = { id: PRODUCT, name: "Product", visibility: "private" }
    // A connection sees only what is shared with it: a page under one it cannot see is at the top of what it sees, in the order
    // search showed it. A page in a toggle of such a page is not: search never shows a block, and asking for one would answer 404.
    expect(results).toStrictEqual([
      { ...PASSED, identity: connection, containers: [PASSED.containers[0], design, PASSED.containers[1]] },
      { ...PASSED, identity: connection, containers: [...PASSED.containers, product] }
    ])
    expect(asked(later.platform)).toEqual([`GET ${ME}`, SEARCH, SEARCH, pageAsked(HANDBOOK)])
  })

  test("names who the token acts as by the workspace's name where Notion gives theirs as none or as blanks, and else as Notion", async () => {
    const cases: Array<{ me: unknown; ref: string; name: string }> = [
      // A personal token's: its owner's name, never its bot's.
      { me: meOf(ownedByMaya(null), "Handbook reader", WORKSPACE_NAME), ref: MAYA, name: WORKSPACE_NAME },
      { me: meOf(ownedByMaya(undefined), "Handbook reader", WORKSPACE_NAME), ref: MAYA, name: WORKSPACE_NAME },
      { me: meOf(ownedByMaya(" \n "), "Handbook reader", WORKSPACE_NAME), ref: MAYA, name: WORKSPACE_NAME },
      { me: meOf(ownedByMaya(null), "Handbook reader", null), ref: MAYA, name: "Notion" },
      { me: meOf(ownedByMaya(undefined), "Handbook reader", undefined), ref: MAYA, name: "Notion" },
      { me: meOf(ownedByMaya(""), "Handbook reader", "  "), ref: MAYA, name: "Notion" },
      // A connection's: its bot's own name.
      { me: meOf(OWNED_BY_WORKSPACE, null, WORKSPACE_NAME), ref: BOT, name: WORKSPACE_NAME },
      { me: meOf(OWNED_BY_WORKSPACE, "", WORKSPACE_NAME), ref: BOT, name: WORKSPACE_NAME },
      { me: meOf(OWNED_BY_WORKSPACE, null, null), ref: BOT, name: "Notion" },
      { me: meOf(OWNED_BY_WORKSPACE, null, undefined), ref: BOT, name: "Notion" },
      // Named as Notion writes the name, spaces and all.
      { me: meOf(ownedByMaya(" Maya Okafor "), "Handbook reader", WORKSPACE_NAME), ref: MAYA, name: " Maya Okafor " }
    ]

    const identities: unknown[] = []
    for (const { me } of cases) identities.push((await checkOn(well(me)).check()).identity)

    expect(identities).toStrictEqual(cases.map(({ ref, name }) => ({ ref: `notion:user:${ref}`, name })))
  })

  test("names nobody for a token Notion says a person owns without saying who, and says the rest", async () => {
    // Taken for its bot, such a token would be refused as somebody else once Notion names its owner: who it acts as is left unsaid.
    const unowned = checkOn(well(meOf({ type: "user" }, "Handbook reader", WORKSPACE_NAME)))
    // An owner of a kind Notion may add is taken for a connection's, but offered only what lies at the top of the workspace.
    const elsewhere = checkOn(well(meOf({ type: "organization" }, "Handbook reader", WORKSPACE_NAME)))

    const results = [await unowned.check(), await elsewhere.check()]

    expect(results).toStrictEqual([
      { ...PASSED, identity: null },
      { ...PASSED, identity: { ref: `notion:user:${BOT}`, name: "Handbook reader" } }
    ])
  })

  test("offers an untitled page under its id", async () => {
    const untitled = [pageReply(HANDBOOK, "", AT_TOP), pageReply(PLANNING, " \t ", AT_TOP)]
    const { check } = checkOn([searchReply(json(200, listReply(untitled))), ...well()])

    const result = await check()

    expect(result.containers).toStrictEqual([
      { id: HANDBOOK, name: HANDBOOK, visibility: "private" },
      { id: PLANNING, name: PLANNING, visibility: "private" }
    ])
  })

  test("reads search reply by reply, fifty replies at most, and offers each page once, where it was first shown", async () => {
    const pageId = (reply: number): string => `c4ec${reply.toString(16).padStart(28, "0")}`
    const cursorAfter = (reply: number): string => `5d1f3b7e-2c4a-4e6f-8a0b-${reply.toString(16).padStart(12, "0")}`
    const replies = Array.from({ length: 51 }, (_, reply) => reply)
    // Fifty-one replies of one top page each: every reply but the last says where the next one starts.
    const long = checkOn([
      get(ME, json(200, meReply("person"))),
      ...replies.map((reply) =>
        searchReply(
          json(200, listReply([pageReply(pageId(reply), `Notes ${reply}`, AT_TOP)], reply < 50 ? cursorAfter(reply) : null)),
          reply === 0 ? null : cursorAfter(reply - 1)
        )
      ),
      ...probesOf(pageId(0), "Notes 0")
    ])
    // A search of three replies, the second of which holds nothing, and the third the handbook again under another title: an
    // edit while the check read moved it.
    const renamed = pageReply(HANDBOOK, "Handbook, renamed", AT_TOP)
    const short = checkOn([
      searchReply(json(200, listReply(SHOWN.slice(0, 3), cursorAfter(0)))),
      searchReply(json(200, listReply([], cursorAfter(1))), cursorAfter(0)),
      searchReply(json(200, listReply([...SHOWN.slice(3), renamed])), cursorAfter(1)),
      ...well()
    ])

    const cut = await long.check()
    const whole = await short.check()

    expect(CHECK_PAGES).toBe(50)
    // The forty-ninth reply's cursor is followed and the fiftieth's is not: each reply is asked with the cursor before it.
    expect(asked(long.platform)).toEqual([`GET ${ME}`, ...replies.slice(0, 50).map(() => SEARCH), pageAsked(pageId(0))])
    expect(cut.containers.map(({ id }) => id)).toEqual(replies.slice(0, 50).map(pageId))
    expect(cut.problem).toBeNull()
    // A search ends where a reply says it has no more, never at a reply that holds little.
    expect(asked(short.platform)).toEqual([`GET ${ME}`, SEARCH, SEARCH, SEARCH, pageAsked(HANDBOOK)])
    expect(whole).toStrictEqual(PASSED)
  })

  test("takes a reply that says Notion cut its results short as any other", async () => {
    // Notion marks every reply of a result it cut at its cap, the last too; fifty replies never reach the cap of 10,000.
    const marked = checkOn([
      searchReply(json(200, cappedReply(SHOWN.slice(0, 4), CURSOR))),
      searchReply(json(200, cappedReply(SHOWN.slice(4))), CURSOR),
      ...well()
    ])

    const result = await marked.check()

    expect(result).toStrictEqual(PASSED)
    expect(asked(marked.platform)).toEqual([`GET ${ME}`, SEARCH, SEARCH, pageAsked(HANDBOOK)])
  })

  test("tries the content of the first page the account chose, else asks for the first page offered alone, and else for nothing", async () => {
    const tried: Array<{ chosen: string[]; probe: string }> = [
      { chosen: [HANDBOOK, PLANNING], probe: markdownAsked(HANDBOOK) },
      { chosen: [PLANNING, HANDBOOK], probe: markdownAsked(PLANNING) },
      // One the account reads and search no longer shows is still the account's own.
      { chosen: [PRODUCT], probe: markdownAsked(PRODUCT) },
      // A container in another form than ids are kept in reaches no address: the next one in that form is tried, else the first offered.
      { chosen: ["handbook", dashed(HANDBOOK), HANDBOOK.toUpperCase(), PLANNING], probe: markdownAsked(PLANNING) },
      { chosen: [dashed(PLANNING)], probe: pageAsked(HANDBOOK) },
      // With nothing chosen, the first page offered is asked for alone: its Markdown would read a page nobody chose.
      { chosen: [], probe: pageAsked(HANDBOOK) }
    ]

    const results: CheckResult[] = []
    const probes: string[][] = []
    for (const { chosen } of tried) {
      const { platform, check } = checkOn([...probesOf(PRODUCT, "Product"), ...well()])
      results.push(await check(chosen))
      probes.push(asked(platform))
    }
    // A token that sees no page yet, for an account that has chosen none, and for one that has chosen the handbook.
    const empty = [get(ME, json(200, meReply("person"))), searchReply(json(200, listReply([]))), ...probesOf(HANDBOOK, "Handbook")]
    const nothing = checkOn(empty)
    const unseen = checkOn(empty)

    const none = await nothing.check()
    const unshared = await unseen.check([HANDBOOK])

    expect(probes).toEqual(tried.map(({ probe }) => [`GET ${ME}`, SEARCH, probe]))
    expect(results).toStrictEqual(tried.map(() => PASSED))
    expect(asked(nothing.platform)).toEqual([`GET ${ME}`, SEARCH])
    expect(asked(unseen.platform)).toEqual([`GET ${ME}`, SEARCH, markdownAsked(HANDBOOK)])
    expect([none, unshared]).toStrictEqual([
      { ...PASSED, containers: [] },
      { ...PASSED, containers: [] }
    ])
  })

  test("makes only reads of the eight, each naming Notion's version and the token", async () => {
    const chosen = checkOn(well())
    const unchosen = checkOn(well(meReply("workspace")))
    const paged = checkOn([
      searchReply(json(200, listReply(SHOWN.slice(0, 4), CURSOR))),
      searchReply(json(200, listReply(SHOWN.slice(4))), CURSOR),
      ...well()
    ])

    await chosen.check([PLANNING])
    await unchosen.check()
    await paged.check()

    expect([chosen, unchosen, paged].map(({ platform }) => readsOf(platform))).toEqual([
      ["me", "search", "markdown"],
      ["me", "search", "page"],
      ["me", "search", "search", "page"]
    ])
    const sent = [chosen, unchosen, paged].flatMap(({ platform }) => platform.http.requests)
    expect(sent.map(({ headers }) => [headers["notion-version"], headers.authorization])).toEqual(
      sent.map(() => ["2026-12-01", `Bearer ${TOKEN}`])
    )
  })

  test("answers auth_failed for a 401, at the first request or a later one, with nothing else said", async () => {
    const unauthorized = json(401, errorReply(401, "unauthorized", "API token is invalid."))
    const replies = [
      get(ME, json(200, meReply("person"))),
      searchReply(json(200, listReply(SHOWN.slice(0, 4), CURSOR))),
      searchReply(json(200, listReply(SHOWN.slice(4))), CURSOR),
      ...probesOf(HANDBOOK, "Engineering handbook")
    ]
    // The token refused at each request in turn, after good answers to all before it: who it is, either reply of search, either probe.
    const steps: Array<{ refused: RecordedExchange; chosen: string[] }> = [
      { refused: get(ME, unauthorized), chosen: [] },
      { refused: searchReply(unauthorized), chosen: [] },
      { refused: searchReply(unauthorized, CURSOR), chosen: [] },
      { refused: get(`/v1/pages/${HANDBOOK}`, unauthorized), chosen: [] },
      { refused: get(markdownPath(HANDBOOK), unauthorized), chosen: [HANDBOOK] }
    ]

    const results: CheckResult[] = []
    const requests: string[][] = []
    for (const { refused, chosen } of steps) {
      const { platform, check } = checkOn([refused, ...replies])
      results.push(await check(chosen))
      requests.push(asked(platform))
    }

    // A refused token is an answer, not a failure, and of such a token nothing learnt before the refusal is passed on.
    expect(results).toStrictEqual(steps.map(() => AUTH_FAILED))
    expect(requests).toEqual([
      [`GET ${ME}`],
      [`GET ${ME}`, SEARCH],
      [`GET ${ME}`, SEARCH, SEARCH],
      [`GET ${ME}`, SEARCH, SEARCH, pageAsked(HANDBOOK)],
      [`GET ${ME}`, SEARCH, SEARCH, markdownAsked(HANDBOOK)]
    ])
    // The same replies with no refusal among them are a check that passes.
    expect(await checkOn(replies).check()).toStrictEqual(PASSED)
  })

  test("answers auth_failed for a token that cannot be sent, with no request", async () => {
    const none = ["made up token", "made-up-token\n", "made-up-tökën", ""]

    const results: CheckResult[] = []
    const requests: string[][] = []
    for (const token of none) {
      const { platform, check } = checkOn(well(), () => Promise.resolve(token))
      results.push(await check([HANDBOOK]))
      requests.push(asked(platform))
    }

    expect(results).toStrictEqual(none.map(() => AUTH_FAILED))
    expect(requests).toEqual(none.map(() => []))
  })

  test("answers forbidden, missing Read content, where Notion refuses to say who the token is, to search, or to show the page probed", async () => {
    const restricted = json(403, errorReply(403, "restricted_resource", PLANTED))
    const refusals: Array<{ refused: RecordedExchange; chosen: string[] }> = [
      { refused: get(ME, restricted), chosen: [HANDBOOK] },
      { refused: searchReply(restricted), chosen: [HANDBOOK] },
      { refused: get(markdownPath(HANDBOOK), restricted), chosen: [HANDBOOK] },
      { refused: get(`/v1/pages/${HANDBOOK}`, restricted), chosen: [] }
    ]
    // A refusal on search's second reply, after the first showed every page.
    const later = checkOn([searchReply(json(200, listReply(SHOWN, CURSOR))), searchReply(restricted, CURSOR), ...well()])

    const results: CheckResult[] = []
    const requests: string[][] = []
    for (const { refused, chosen } of refusals) {
      const { platform, check } = checkOn([refused, ...well()])
      results.push(await check(chosen))
      requests.push(asked(platform))
    }
    results.push(await later.check([HANDBOOK]))

    expect(READ_CONTENT).toBe("Read content")
    expect(results).toStrictEqual([
      // Nothing is said of a token Notion will not name.
      { problem: "forbidden", identity: null, missing: ["Read content"], containers: [], expiresAt: null },
      // Who the token acts as was said before the refusal, and stands; a search cut short by a refusal offers nothing.
      { ...PASSED, problem: "forbidden", missing: ["Read content"], containers: [] },
      // Who it acts as and what it sees are said all the same: only the permission is missing.
      { ...PASSED, problem: "forbidden", missing: ["Read content"] },
      { ...PASSED, problem: "forbidden", missing: ["Read content"] },
      { ...PASSED, problem: "forbidden", missing: ["Read content"], containers: [] }
    ])
    // Nothing more is asked after a refusal: no page is probed after a refused search.
    expect(requests).toEqual([
      [`GET ${ME}`],
      [`GET ${ME}`, SEARCH],
      [`GET ${ME}`, SEARCH, markdownAsked(HANDBOOK)],
      [`GET ${ME}`, SEARCH, pageAsked(HANDBOOK)]
    ])
    expect(asked(later.platform)).toEqual([`GET ${ME}`, SEARCH, SEARCH])
    expect(inspect(results)).not.toContain("lanternfish")
  })

  test("offers nothing and names no problem where search answers 404, and still tries the content of a chosen page", async () => {
    // A connection that no page has been shared with yet may be answered so.
    const unshared = json(404, errorReply(404, "object_not_found", PLANTED))
    const unchosen = checkOn([searchReply(unshared), ...well()])
    const chosen = checkOn([searchReply(unshared), ...well()])
    const later = checkOn([searchReply(json(200, listReply(SHOWN, CURSOR))), searchReply(unshared, CURSOR), ...well()])

    const results = [await unchosen.check(), await chosen.check([HANDBOOK]), await later.check()]

    expect(results).toStrictEqual(results.map(() => ({ ...PASSED, containers: [] })))
    expect(asked(unchosen.platform)).toEqual([`GET ${ME}`, SEARCH])
    expect(asked(chosen.platform)).toEqual([`GET ${ME}`, SEARCH, markdownAsked(HANDBOOK)])
    expect(asked(later.platform)).toEqual([`GET ${ME}`, SEARCH, SEARCH])
  })

  test("takes a probe's 404 as saying nothing", async () => {
    const gone = json(404, errorReply(404, "object_not_found", PLANTED))

    const results = [
      await checkOn([get(markdownPath(HANDBOOK), gone), ...well()]).check([HANDBOOK]),
      await checkOn([get(`/v1/pages/${HANDBOOK}`, gone), ...well()]).check()
    ]

    // A page deleted, or closed to the token, says nothing of what the token may read.
    expect(results).toStrictEqual([PASSED, PASSED])
  })

  test("rejects when Notion limits, does not answer, or answers in a shape it cannot read", async () => {
    const steps: Array<{ answering: (response: RecordedResponse) => RecordedExchange; chosen: string[] }> = [
      { answering: (response) => get(ME, response), chosen: [] },
      { answering: (response) => searchReply(response), chosen: [] },
      { answering: (response) => get(`/v1/pages/${HANDBOOK}`, response), chosen: [] },
      { answering: (response) => get(markdownPath(HANDBOOK), response), chosen: [HANDBOOK] }
    ]
    const slowed = json(429, errorReply(429, "rate_limited", PLANTED, { rate_limit_reason: "public_api_request_rate_limit" }), {
      "retry-after": "30"
    })
    // A connection Notion has restricted is told so by a 429 that is not to be asked again: no wait lifts it.
    const blocked = json(429, errorReply(429, "rate_limited", PLANTED, { rate_limit_reason: "public_api_request_blocked" }))
    const down = [
      json(500, errorReply(500, "internal_server_error", PLANTED)),
      { status: 502, body: `<html>${PLANTED}</html>` },
      json(503, errorReply(503, "service_unavailable", PLANTED)),
      json(529, errorReply(529, "service_overload", PLANTED), { "retry-after": "30" })
    ]
    const unread = [400, 301, 409].map((status) => json(status, errorReply(status, "validation_error", PLANTED)))

    const ends: unknown[][] = []
    for (const { answering, chosen } of steps) {
      const step: unknown[] = []
      for (const response of [slowed, blocked, ...down, ...unread]) step.push(await endOf(answering(response), chosen))
      ends.push(step)
    }
    const limit = await failureOf(checkOn([get(ME, slowed), ...well()]).check())
    const block = await failureOf(checkOn([searchReply(blocked), ...well()]).check())

    const expected = [
      ...["rate_limited", "forbidden"],
      ...["unavailable", "unavailable", "unavailable", "unavailable"],
      ...["schema_drift at status", "schema_drift at status", "schema_drift at status"]
    ]
    expect(ends).toEqual(steps.map(() => expected))
    // The limit is the seam's, with its time. A connection Notion blocked lacks no permission a check could name: it rejects, as reads do.
    expect(limit).toBeInstanceOf(RateLimitedError)
    expect(limit).toMatchObject({ retryAt: NOW + 30_000, resource: null })
    expect(block).toBeInstanceOf(ForbiddenError)
    // Who the token is cannot be missing: a 404 there is a status nobody reads.
    expect(await endOf(get(ME, json(404, errorReply(404, "object_not_found", PLANTED))))).toBe("schema_drift at status")

    // Who the token is: a reply that is no bot of Notion's.
    const noBot = [
      json(200, { ...meReply("person"), id: "me" }),
      json(200, { ...meReply("person"), bot: {} }),
      json(200, { ...meReply("person"), bot: { owner: { type: "user", user: { object: "user", id: "maya" } } } }),
      json(200, [meReply("person")]),
      { status: 200, headers: { date: new Date(NOW).toUTCString() }, body: PLANTED }
    ]
    const noBotEnds: unknown[] = []
    for (const response of noBot) noBotEnds.push(await endOf(get(ME, response)))
    expect(noBotEnds).toEqual([
      "schema_drift at id",
      "schema_drift at bot.owner",
      "schema_drift at bot.owner.user.id",
      "schema_drift at (root)",
      "schema_drift at (root)"
    ])

    // What search shows: a reply that is no list, a result that is no page, and a next reply that cannot be asked for.
    const noList = [
      json(200, { ...listReply(SHOWN), results: PLANTED }),
      json(200, listReply([SHOWN[0], { ...SHOWN[1], in_trash: undefined }])),
      json(200, listReply([{ ...SHOWN[0], id: PLANTED }])),
      json(200, { ...listReply(SHOWN), has_more: true }),
      json(200, { ...listReply(SHOWN), has_more: true, next_cursor: "" }),
      { status: 200, headers: { date: new Date(NOW).toUTCString() }, body: `<html>${PLANTED}</html>` }
    ]
    const noListEnds: unknown[] = []
    for (const response of noList) noListEnds.push(await endOf(searchReply(response)))
    expect(noListEnds).toEqual([
      "schema_drift at results",
      "schema_drift at results.1.in_trash",
      "schema_drift at results.0.id",
      "schema_drift at next_cursor",
      "schema_drift at next_cursor",
      "schema_drift at (root)"
    ])
    expect(inspect([limit, block])).not.toContain("lanternfish")
  })

  test("passes on that no secret is held", async () => {
    const notHeld = new SecretNotHeldError("token")
    const { platform, check } = checkOn(well(), () => Promise.reject(notHeld))

    // That the core holds no token says nothing of a token: it is no answer of Notion's, and nothing is asked.
    expect(await failureOf(check())).toBe(notHeld)
    expect(platform.http.requests).toEqual([])
  })

  test("asks one request after another, and ends with the reason its signal was aborted with", async () => {
    const reason = new Error("the account was removed")
    const answers: Array<[request: string, answer: RecordedExchange]> = [
      [`GET ${ME}`, get(ME, json(200, meReply("person")))],
      [SEARCH, searchReply(json(200, listReply(SHOWN)))],
      [markdownAsked(HANDBOOK), get(markdownPath(HANDBOOK), json(200, markdownReply(HANDBOOK, "What the team keeps here.")))]
    ]
    const steps = answers.map(([request]) => request)

    const ends: unknown[] = []
    const requests: string[][] = []
    // Each check finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const [, { request, response }] of answers) {
      const { platform, check } = checkOn([{ request, response: { ...response, afterMs: 1_000 } }, ...answers.map(([, answer]) => answer)])
      const called = new AbortController()
      const checking = failureOf(check([HANDBOOK], called.signal))
      for (let waited = 0; waited < steps.length; waited++) await turns(platform)
      called.abort(reason)
      ends.push(await checking)
      requests.push(asked(platform))
    }

    expect(ends).toEqual(steps.map(() => reason))
    // No request is made while the one before it has not answered.
    expect(requests).toEqual(steps.map((_, place) => steps.slice(0, place + 1)))
  })
})
