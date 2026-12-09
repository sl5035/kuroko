import { inspect } from "node:util"
import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../../src/connectors/contract"
import { RateLimitedError, SecretNotHeldError } from "../../../src/connectors/errors"
import { checkCredential, REPOSITORY_PAGES } from "../../../src/connectors/github/check"
import type { RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { API, askedOf, clientOf, failureOf, get, json, left, NEVER, nextPage, NOW, platformOn, turns, wordOf } from "./scripted"
import { REPOSITORY } from "./support"

const USER = "/user"
/** Where the repositories a token reads are listed, a hundred a page, whatever the account's options say. */
const REPOSITORIES = "/user/repos?per_page=100&sort=full_name"
/** The header in which GitHub says when a token stops working. */
const EXPIRATION = "github-authentication-token-expiration"
/** The header in which a refusal names the permissions its request needs. */
const ACCEPTED = "x-accepted-github-permissions"
/** Who the made-up token acts as, as GitHub answers: with members the check does not read. */
const ME = { id: 4101, login: "mokafor", name: "Maya Okafor", email: null, type: "User", html_url: "https://github.example/mokafor" }
/** A second repository of the made-up owner, which anyone may read: by its name it is listed before the first. */
const BILLING_WEB = { id: 7002, full_name: "tallybrook/billing-web", private: false }
/** A made-up text, put where GitHub writes a sentence of its own: nothing of it may be repeated. */
const PLANTED = "tamarind-ferry docks at noon"
/** What GitHub writes under a 403 that limits for a reason no header tells. */
const SECONDARY = "You have exceeded a secondary rate limit. Please wait a few minutes before you try again."

/** What a check answers of that token when GitHub finds nothing wrong with it. */
const PASSED: CheckResult = {
  problem: null,
  identity: { ref: "github:user:4101", name: "mokafor" },
  missing: [],
  containers: [
    { id: "7002", name: "tallybrook/billing-web", visibility: "public" },
    { id: "7001", name: "tallybrook/ledger-service", visibility: "private" }
  ],
  expiresAt: null
}
/** What a check answers of a token GitHub does not take: nothing but that. */
const AUTH_FAILED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }

/** What GitHub is to answer at each address a check asks. */
type Replies = Record<string, RecordedResponse>

/** The two addresses a token's permissions are tried at on one repository: a row of its issues, then one of the comments on its diffs. */
function probesOf(repositoryId: number): [issues: string, reviewComments: string] {
  return [`/repositories/${repositoryId}/issues?state=all&per_page=1`, `/repositories/${repositoryId}/pulls/comments?per_page=1`]
}

/**
 * What GitHub answers a token that reads the two repositories and lacks nothing, in the order a check asks, when the
 * permissions are tried on the repository `probed`: with nothing chosen that is the first one listed.
 */
function well(probed = 7002): Replies {
  const [issues, reviewComments] = probesOf(probed)
  return {
    [USER]: json(200, ME),
    [REPOSITORIES]: json(200, [BILLING_WEB, REPOSITORY]),
    [issues]: json(200, []),
    [reviewComments]: json(200, [])
  }
}

/** GitHub's refusal of a request the token may not make, which names the permissions it needs when `permissions` does. */
function refused(permissions?: string): RecordedResponse {
  const message = "Resource not accessible by personal access token"
  return json(403, { message }, permissions === undefined ? {} : { [ACCEPTED]: permissions })
}

interface Checking {
  platform: TestPlatform
  /** What a check comes to for an account that has chosen the repositories `chosen`, none when omitted. */
  check(chosen?: readonly string[], signal?: AbortSignal): Promise<CheckResult>
}

/** A check on a platform that answers each address as `replies` says, with the made-up token unless `token` hands out another. */
function checkOn(replies: Replies, token?: () => Promise<string>): Checking {
  const platform = platformOn(Object.entries(replies).map(([path, response]) => get(path, response)))
  const client = clientOf(platform, token === undefined ? {} : { token })
  return { platform, check: (chosen = [], signal = NEVER) => checkCredential(client, chosen, signal) }
}

/**
 * What a check comes to when `path` is answered by each of `responses` in turn and every other request well: the
 * problem it names, or what it rejects with in a word.
 */
async function endsOf(path: string, responses: RecordedResponse[], chosen: readonly string[] = []): Promise<unknown[]> {
  const ends: unknown[] = []
  for (const response of responses) {
    const { check } = checkOn({ ...well(Number(chosen[0] ?? 7002)), [path]: response })
    ends.push(await check(chosen).then((result) => result.problem, wordOf))
  }
  return ends
}

describe("the check of a GitHub token", () => {
  test("says who the token acts as and offers each repository it reads, by id, name and visibility", async () => {
    // Each row as GitHub sends it, with members the check does not read: what may read a repository is said by `private` alone.
    const listed = [
      {
        ...BILLING_WEB,
        name: "billing-web",
        html_url: "https://github.example/tallybrook/billing-web",
        visibility: "public",
        archived: true
      },
      { ...REPOSITORY, name: "ledger-service", html_url: "https://github.example/tallybrook/ledger-service", visibility: "internal" }
    ]
    const [issues, reviewComments] = probesOf(7002)
    const { platform, check } = checkOn({ ...well(), [REPOSITORIES]: json(200, listed) })

    const result = await check()

    expect(result).toStrictEqual({
      problem: null,
      identity: { ref: "github:user:4101", name: "mokafor" },
      missing: [],
      containers: [
        { id: "7002", name: "tallybrook/billing-web", visibility: "public" },
        { id: "7001", name: "tallybrook/ledger-service", visibility: "private" }
      ],
      expiresAt: null
    })
    expect(askedOf(platform)).toEqual([USER, REPOSITORIES, issues, reviewComments])
    // A check says what it found in its answer alone: it writes no log record.
    expect(platform.logger.records).toEqual([])
  })

  test("offers the repositories of every owner the token reads", async () => {
    // Nothing here holds an account to one owner: a fine-grained token does, by what it is.
    const elsewhere = { id: 7950, full_name: "quillfeather/field-notes", private: true }
    const { check } = checkOn({ ...well(7001), [REPOSITORIES]: json(200, [elsewhere, BILLING_WEB, REPOSITORY]) })

    const result = await check(["7001"])

    expect(result.containers).toEqual([
      { id: "7950", name: "quillfeather/field-notes", visibility: "private" },
      { id: "7002", name: "tallybrook/billing-web", visibility: "public" },
      { id: "7001", name: "tallybrook/ledger-service", visibility: "private" }
    ])
    expect(result.problem).toBeNull()
  })

  test("reads when the token stops working in either form GitHub writes, and says nothing of a date in another", async () => {
    const read = [
      ["2027-10-10 10:00:00 UTC", "2027-10-10T10:00:00.000Z"],
      ["2027-10-10 12:00:00 +0200", "2027-10-10T10:00:00.000Z"],
      ["2027-10-10 03:30:00 -0630", "2027-10-10T10:00:00.000Z"],
      ["2027-10-10 10:00:00 +0000", "2027-10-10T10:00:00.000Z"],
      ["2027-10-10 10:00:00 -0000", "2027-10-10T10:00:00.000Z"],
      // An offset may lead into another day, and into another year.
      ["2027-01-01 00:30:00 +0100", "2026-12-31T23:30:00.000Z"],
      ["2027-12-31 23:30:00 -0100", "2028-01-01T00:30:00.000Z"],
      // The last day of February in a leap year, and the first and last seconds the form of a time holds.
      ["2028-02-29 23:59:59 UTC", "2028-02-29T23:59:59.000Z"],
      ["0000-01-01 00:00:00 UTC", "0000-01-01T00:00:00.000Z"],
      ["9999-12-31 23:59:59 UTC", "9999-12-31T23:59:59.000Z"]
    ] as const
    const unread = [
      // A zone by another name, or written another way.
      "2027-10-10 10:00:00 PST",
      "2027-10-10 10:00:00 GMT",
      "2027-10-10 10:00:00 utc",
      "2027-10-10 10:00:00 Z",
      "2027-10-10 10:00:00 +02:00",
      "2027-10-10 10:00:00 +02",
      "2027-10-10 10:00:00 UTC+0200",
      "2027-10-10 10:00:00",
      // Another form of a time.
      "2027-10-10T10:00:00Z",
      "2027-10-10T10:00:00 UTC",
      "2027-10-10  10:00:00 UTC",
      "2027-10-1010:00:00 UTC",
      "2027-10-10 10:00:00UTC",
      "2027-10-10 10:00:00+0200",
      "2027-10-10 10:00 UTC",
      "2027-10-10 10:00:00.000 UTC",
      "27-10-10 10:00:00 UTC",
      "10/10/2027 10:00:00 UTC",
      "on 2027-10-10 10:00:00 UTC",
      "2027-10-10 10:00:00 UTC or so",
      "1823421600",
      "never",
      // A date that is none: no month has such a day, no day such an hour, and no zone lies so far off.
      "2027-13-45 10:00:00 UTC",
      "2027-00-10 10:00:00 UTC",
      "2027-02-30 10:00:00 UTC",
      "2027-02-29 10:00:00 UTC",
      "2027-04-31 10:00:00 +0200",
      "2027-10-10 24:00:00 UTC",
      "2027-10-10 23:60:00 UTC",
      "2027-10-10 10:00:00 +2400",
      "2027-10-10 10:00:00 +0060",
      // A time that an offset leads out of the years the form of a time holds.
      "9999-12-31 23:59:59 -0100",
      "0000-01-01 00:00:00 +0100"
    ]
    const expiryOf = async (headers: Record<string, string>): Promise<string | null> =>
      (await checkOn({ [USER]: json(200, ME, headers), [REPOSITORIES]: json(200, []) }).check()).expiresAt

    const taken: Array<string | null> = []
    for (const [written] of read) taken.push(await expiryOf({ [EXPIRATION]: written }))
    const guessed: Array<[string, string | null]> = []
    for (const written of unread) guessed.push([written, await expiryOf({ [EXPIRATION]: written })])

    expect(taken).toEqual(read.map(([, expiresAt]) => expiresAt))
    // A date that cannot be read is no date: a wrong day shown as the token's last would be worse than none.
    expect(guessed).toEqual(unread.map((written) => [written, null]))
    // A token that never expires has no such header.
    expect(await expiryOf({})).toBeNull()
  })

  test("answers auth_failed for a 401, at the first request or a later one, with nothing else said", async () => {
    const unauthorized = json(401, { message: "Bad credentials", documentation_url: "https://docs.github.example/rest", status: "401" })
    const second = `${REPOSITORIES}&page=2`
    // GitHub says who the token is and when it expires, lists a repository, and only then refuses the token.
    const replies: Replies = {
      ...well(),
      [USER]: json(200, ME, { [EXPIRATION]: "2027-10-10 10:00:00 UTC" }),
      [REPOSITORIES]: json(200, [BILLING_WEB], nextPage(second)),
      [second]: json(200, [REPOSITORY])
    }
    const steps = [USER, REPOSITORIES, second, ...probesOf(7002)]

    const results: CheckResult[] = []
    const asked: string[][] = []
    for (const step of steps) {
      const { platform, check } = checkOn({ ...replies, [step]: unauthorized })
      results.push(await check())
      asked.push(askedOf(platform))
    }

    // A refused token is an answer, not a failure, and of such a token nothing learnt before the refusal is passed on.
    expect(results).toStrictEqual(steps.map(() => AUTH_FAILED))
    expect(asked).toEqual(steps.map((_, index) => steps.slice(0, index + 1)))
    // The same replies with no refusal among them are a check that passes.
    expect(await checkOn(replies).check()).toStrictEqual({ ...PASSED, expiresAt: "2027-10-10T10:00:00.000Z" })
  })

  test("answers auth_failed for a token that cannot be sent, with no request", async () => {
    const none = ["made up token", "made-up-token\n", "made-up-tökën", ""]

    const results: CheckResult[] = []
    const asked: string[][] = []
    for (const token of none) {
      const { platform, check } = checkOn(well(), () => Promise.resolve(token))
      results.push(await check())
      asked.push(askedOf(platform))
    }

    expect(results).toStrictEqual(none.map(() => AUTH_FAILED))
    expect(asked).toEqual(none.map(() => []))
  })

  test("reads the repositories page by page, ten pages at most", async () => {
    const page = (number: number): string => (number === 1 ? REPOSITORIES : `${REPOSITORIES}&page=${number}`)
    const repository = (number: number): unknown => ({ id: 7100 + number, full_name: `tallybrook/service-${number}`, private: false })
    const probes = probesOf(7101)
    const rest: Replies = { [USER]: json(200, ME), [probes[0]]: json(200, []), [probes[1]]: json(200, []) }
    // Eleven pages of one repository each: every page but the last says where the next one is.
    const eleven = Array.from({ length: 11 }, (_, index) => index + 1)
    const long = checkOn({
      ...rest,
      ...Object.fromEntries(
        eleven.map((number) => [page(number), json(200, [repository(number)], number < 11 ? nextPage(page(number + 1)) : {})])
      )
    })
    // A list of three pages, the second of which holds nothing.
    const short = checkOn({
      ...rest,
      [page(1)]: json(200, [repository(1)], nextPage(page(2))),
      [page(2)]: json(200, [], nextPage(page(3))),
      [page(3)]: json(200, [repository(3)])
    })

    const cut = await long.check()
    const whole = await short.check()

    expect(REPOSITORY_PAGES).toBe(10)
    // The tenth page is asked for and the eleventh is not: a token that reaches more is offered its first thousand repositories.
    expect(askedOf(long.platform)).toEqual([USER, ...eleven.slice(0, 10).map(page), ...probes])
    expect(cut.containers.map((container) => container.id)).toEqual(eleven.slice(0, 10).map((number) => String(7100 + number)))
    expect(cut.problem).toBeNull()
    // With who the token is and the two probes, a check asks thirteen times at most.
    expect(long.platform.http.requests).toHaveLength(13)
    // A list ends where a reply names no next page, never at a page that holds little: GitHub promises no full page.
    expect(askedOf(short.platform)).toEqual([USER, page(1), page(2), page(3), ...probes])
    expect(whole.containers.map((container) => container.id)).toEqual(["7101", "7103"])
  })

  test("tries the permissions on the first repository the account chose, else on the first offered, and on none when there is none", async () => {
    const tried: Array<{ chosen: string[]; probed: number }> = [
      // The first chosen, wherever the list has it; with nothing chosen, the first the list has.
      { chosen: ["7001", "7002"], probed: 7001 },
      { chosen: ["7002", "7001"], probed: 7002 },
      { chosen: [], probed: 7002 },
      // One the account reads and the token no longer lists is still the account's own.
      { chosen: ["7009"], probed: 7009 },
      // A container that is no repository's id reaches no address: the next one that is an id is tried, or else the first offered.
      { chosen: ["tallybrook/ledger-service", "07", "7001/issues", "7001"], probed: 7001 },
      { chosen: ["tallybrook/ledger-service"], probed: 7002 }
    ]

    const results: CheckResult[] = []
    const asked: string[][] = []
    for (const { chosen, probed } of tried) {
      // Only the probes of the repository expected are answered: a probe of any other would end the check.
      const { platform, check } = checkOn(well(probed))
      results.push(await check(chosen))
      asked.push(askedOf(platform))
    }
    // A token that reads no repository yet, for an account that has chosen none.
    const empty = checkOn({ [USER]: json(200, ME), [REPOSITORIES]: json(200, []) })
    const nothing = await empty.check()

    expect(asked).toEqual(tried.map(({ probed }) => [USER, REPOSITORIES, ...probesOf(probed)]))
    expect(results).toStrictEqual(tried.map(() => PASSED))
    expect(askedOf(empty.platform)).toEqual([USER, REPOSITORIES])
    expect(nothing).toStrictEqual({ ...PASSED, containers: [] })
  })

  test("names the permission a refused probe says it needs", async () => {
    const [issues, reviewComments] = probesOf(7001)
    const refusals: Array<{ replies: Replies; missing: string[] }> = [
      { replies: { [reviewComments]: refused("pull_requests=read") }, missing: ["pull_requests=read"] },
      { replies: { [issues]: refused("issues=read") }, missing: ["issues=read"] },
      // Both probes refused: what each names, in the order asked.
      {
        replies: { [issues]: refused("issues=read"), [reviewComments]: refused("pull_requests=read") },
        missing: ["issues=read", "pull_requests=read"]
      },
      // A name is told once, however often it is named: by both refusals, and twice by one.
      {
        replies: { [issues]: refused("issues=read, pull_requests=read"), [reviewComments]: refused("pull_requests=read,issues=read") },
        missing: ["issues=read", "pull_requests=read"]
      },
      { replies: { [issues]: refused("issues=read,issues=read;issues=read") }, missing: ["issues=read"] },
      // GitHub puts a comma between the permissions of one set and a semicolon between two sets: each name is told for itself.
      { replies: { [reviewComments]: refused("a=read; b=read,c=read") }, missing: ["a=read", "b=read", "c=read"] },
      { replies: { [issues]: refused(" issues=read ,, ;pull_requests=read; ") }, missing: ["issues=read", "pull_requests=read"] },
      // A name is told as GitHub wrote it, with a space inside it too: only the spaces around it are dropped.
      { replies: { [reviewComments]: refused("pull requests=read") }, missing: ["pull requests=read"] }
    ]

    const results: CheckResult[] = []
    const unchosen: CheckResult[] = []
    for (const { replies } of refusals) {
      results.push(await checkOn({ ...well(7001), ...replies }).check(["7001"]))
      // The same refusals on the first repository offered, for an account that has chosen none.
      const elsewhere = Object.fromEntries(Object.entries(replies).map(([path, response]) => [path.replace("7001", "7002"), response]))
      unchosen.push(await checkOn({ ...well(7002), ...elsewhere }).check())
    }

    // Who the token acts as and what it reads are said all the same: only the permission is missing.
    expect(results).toStrictEqual(refusals.map(({ missing }) => ({ ...PASSED, problem: "forbidden", missing })))
    expect(unchosen).toStrictEqual(results)
  })

  test("takes a refusal that names no permission as the token's on a repository the account chose, and as saying nothing on one nobody chose", async () => {
    const [issues, reviewComments] = probesOf(7002)
    // A header that names nothing is as none.
    const silent: Replies[] = [
      { [issues]: refused() },
      { [reviewComments]: refused() },
      { [issues]: refused(), [reviewComments]: refused() },
      { [issues]: refused(" , ; ") }
    ]

    const chosen: CheckResult[] = []
    const unchosen: CheckResult[] = []
    const asked: string[][] = []
    for (const replies of silent) {
      chosen.push(await checkOn({ ...well(), ...replies }).check(["7002"]))
      const { platform, check } = checkOn({ ...well(), ...replies })
      unchosen.push(await check())
      asked.push(askedOf(platform))
    }
    // Of two refusals on a repository nobody chose, the one that names a permission counts, and the other still says nothing.
    const named = await checkOn({ ...well(), [issues]: refused(), [reviewComments]: refused("pull_requests=read") }).check()

    expect(chosen).toStrictEqual(silent.map(() => ({ ...PASSED, problem: "forbidden" })))
    // Such a refusal may be that repository's own, and an account with a problem can choose nothing: both repositories are offered.
    expect(unchosen).toStrictEqual(silent.map(() => PASSED))
    // The second probe is made whatever the first was answered.
    expect(asked).toEqual(silent.map(() => [USER, REPOSITORIES, issues, reviewComments]))
    expect(named).toStrictEqual({ ...PASSED, problem: "forbidden", missing: ["pull_requests=read"] })
  })

  test("takes a probe's 404 as saying nothing, and its 301 and its 410", async () => {
    const [issues, reviewComments] = probesOf(7002)
    const elsewhere = "/repositories/7950/issues?state=all&per_page=1"
    const unseen: RecordedResponse[] = [
      json(404, { message: "Not Found" }),
      { status: 301, headers: { location: `${API}${elsewhere}` } },
      json(410, { message: PLANTED })
    ]

    const results: CheckResult[] = []
    const asked: string[][] = []
    for (const response of unseen) {
      // Where a moved repository went is answered too, with a refusal: a probe that followed there would find a problem.
      const replies = { ...well(), [issues]: response, [reviewComments]: response, [elsewhere]: refused("issues=read") }
      const { platform, check } = checkOn(replies)
      results.push(await check(), await checkOn(replies).check(["7002"]))
      asked.push(askedOf(platform))
    }

    // A repository that cannot be seen at all says nothing of a permission, chosen or not.
    expect(results).toStrictEqual(results.map(() => PASSED))
    expect(results).toHaveLength(6)
    expect(asked).toEqual(unseen.map(() => [USER, REPOSITORIES, issues, reviewComments]))
  })

  test("answers forbidden when GitHub refuses to say who the token is, or what it reads", async () => {
    const expiring = { [EXPIRATION]: "2027-10-10 10:00:00 UTC" }
    const unnamed = checkOn({ ...well(), [USER]: json(403, { message: PLANTED }, expiring) })
    const named = checkOn({ ...well(), [USER]: json(403, { message: PLANTED }, { [ACCEPTED]: "metadata=read" }) })
    const unlisted = checkOn({
      ...well(),
      [USER]: json(200, ME, expiring),
      [REPOSITORIES]: json(403, { message: PLANTED }, { [ACCEPTED]: "metadata=read; contents=read" })
    })

    const results = [await unnamed.check(["7001"]), await named.check(), await unlisted.check(["7001"])]

    expect(results).toStrictEqual([
      // Nothing is said of a token GitHub will not name, not even when it expires.
      { problem: "forbidden", identity: null, missing: [], containers: [], expiresAt: null },
      { problem: "forbidden", identity: null, missing: ["metadata=read"], containers: [], expiresAt: null },
      // Who the token is was said before the refusal, and stands.
      {
        ...PASSED,
        problem: "forbidden",
        missing: ["metadata=read", "contents=read"],
        containers: [],
        expiresAt: "2027-10-10T10:00:00.000Z"
      }
    ])
    // Nothing more is asked after either refusal: no repository is tried.
    expect([unnamed, named, unlisted].map(({ platform }) => askedOf(platform))).toEqual([[USER], [USER], [USER, REPOSITORIES]])
  })

  test("rejects when GitHub limits, does not answer, or answers in a shape it cannot read", async () => {
    const [issues, reviewComments] = probesOf(7002)
    const steps = [USER, REPOSITORIES, issues, reviewComments]
    // A limit the headers tell, one the status tells, and one only the message tells: at a probe none is a missing permission.
    const spent = { status: 403, headers: { ...left(0), [ACCEPTED]: "issues=read" }, body: JSON.stringify({ message: PLANTED }) }
    const slowed = { status: 429, headers: { "retry-after": "30" }, body: JSON.stringify({ message: PLANTED }) }
    const secondary = json(403, { message: SECONDARY }, { [ACCEPTED]: "issues=read" })
    const down = [json(500, { message: PLANTED }), { status: 502, body: `<html>${PLANTED}</html>` }, { status: 503 }]

    const limited: unknown[][] = []
    const unanswered: unknown[][] = []
    const chosen: unknown[][] = []
    for (const step of steps) {
      limited.push(await endsOf(step, [spent, slowed, secondary]))
      unanswered.push(await endsOf(step, down))
      // The same for an account that has chosen a repository, whose probes are made there.
      chosen.push(await endsOf(step.replace("7002", "7001"), [spent, secondary, ...down], ["7001"]))
    }
    expect(limited).toEqual(steps.map(() => ["rate_limited", "rate_limited", "rate_limited"]))
    expect(unanswered).toEqual(steps.map(() => ["unavailable", "unavailable", "unavailable"]))
    expect(chosen).toEqual(steps.map(() => ["rate_limited", "rate_limited", "unavailable", "unavailable", "unavailable"]))
    // The limit is the seam's, with its time and its budget, or names no time where only the message tells of it.
    const failures: unknown[] = []
    for (const response of [spent, slowed, secondary])
      failures.push(await failureOf(checkOn({ ...well(), [reviewComments]: response }).check()))
    expect(failures.map((failure) => failure instanceof RateLimitedError)).toEqual([true, true, true])
    expect(failures).toMatchObject([
      { retryAt: 1_791_630_000_000, resource: "core" },
      { retryAt: NOW + 30_000, resource: null },
      { retryAt: null, resource: null }
    ])
    expect(inspect(failures)).not.toContain("tamarind")

    // Who the token is: a reply that is no such object, and a status that says nothing of a token.
    const noPerson = [
      json(200, { login: "mokafor" }),
      json(200, { id: 4101 }),
      json(200, { id: "4101", login: "mokafor" }),
      json(200, [ME])
    ]
    expect(await endsOf(USER, noPerson)).toEqual([
      "schema_drift at id",
      "schema_drift at login",
      "schema_drift at id",
      "schema_drift at (root)"
    ])
    expect(await endsOf(USER, [{ status: 200, body: PLANTED }, { status: 200 }])).toEqual([
      "schema_drift at (root)",
      "schema_drift at (root)"
    ])
    const unreadStatuses = [301, 302, 304, 400, 404, 410, 422, 451].map((status) => ({ status }))
    expect(await endsOf(USER, unreadStatuses)).toEqual(unreadStatuses.map(() => "schema_drift at status"))

    // What it reads: a page that is no list, a row that is no repository, and a next page that cannot be asked for.
    const noList = [
      json(200, { repositories: [REPOSITORY] }),
      json(200, [{ id: 7001, private: true }]),
      json(200, [REPOSITORY, { ...BILLING_WEB, private: "no" }]),
      json(200, [REPOSITORY, BILLING_WEB, { ...BILLING_WEB, id: 0 }]),
      { status: 200, body: `<html>${PLANTED}</html>` }
    ]
    expect(await endsOf(REPOSITORIES, noList)).toEqual([
      "schema_drift at (root)",
      "schema_drift at 0.full_name",
      "schema_drift at 1.private",
      "schema_drift at 2.id",
      "schema_drift at (root)"
    ])
    expect(await endsOf(REPOSITORIES, unreadStatuses)).toEqual(unreadStatuses.map(() => "schema_drift at status"))
    expect(await endsOf(REPOSITORIES, [json(200, [BILLING_WEB, REPOSITORY], { link: `<${REPOSITORIES}&page=2>; rel="next"` })])).toEqual([
      "schema_drift at headers.link"
    ])

    // A probe: any status but the three of a repository that cannot be seen, and the refusal.
    const unreadOfAProbe = [302, 304, 400, 409, 422, 451].map((status) => ({ status }))
    expect(await endsOf(issues, unreadOfAProbe)).toEqual(unreadOfAProbe.map(() => "schema_drift at status"))
    expect(await endsOf(reviewComments, unreadOfAProbe)).toEqual(unreadOfAProbe.map(() => "schema_drift at status"))
  })

  test("passes on that no secret is held", async () => {
    const notHeld = new SecretNotHeldError("token")
    const { platform, check } = checkOn(well(), () => Promise.reject(notHeld))

    // That the core holds no token says nothing of a token: it is no answer of GitHub's, and nothing is asked.
    expect(await failureOf(check())).toBe(notHeld)
    expect(platform.http.requests).toEqual([])
  })

  test("asks one request after another, and ends with the reason its signal was aborted with", async () => {
    const reason = new Error("the account was removed")
    const replies = Object.entries(well(7001))
    const steps = replies.map(([path]) => path)

    const ends: unknown[] = []
    const asked: string[][] = []
    // Each check finds one reply more on its way than the one before it, and is called off while that reply has not come.
    for (const late of steps) {
      const { platform, check } = checkOn(
        Object.fromEntries(replies.map(([path, response]) => [path, path === late ? { ...response, afterMs: 1_000 } : response]))
      )
      const called = new AbortController()
      const checking = failureOf(check(["7001"], called.signal))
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
