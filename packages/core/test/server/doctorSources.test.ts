import { type Client, type DoctorCheck, sourceSecretName } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { personRef } from "../../src/connectors/contract"
import { AuthFailedError, ForbiddenError, RateLimitedError, SchemaDriftError, UnavailableError } from "../../src/connectors/errors"
import { sourceChecks } from "../../src/server/doctorSources"
import { type Db, insertManagedAccount, openDatabase, saveLimit, setAccountPaused, setAccountStatus } from "../../src/store/index"
import {
  FakeClock,
  type RecordedExchange,
  ScriptedSource,
  type ScriptedCheck,
  type TestCore,
  type TestCoreOptions
} from "../../src/testing/index"
import { get, json } from "../connectors/github/scripted"
import { MAYA, REPOSITORY, THEO } from "../connectors/github/support"
import { at, HOUR, MINUTE, NEVER, openTrackerBench, START, TRACKER_ACCOUNT, TRACKER_TOKEN, type TrackerBench } from "../ingest/support"
import { checkEnded, clockAfter, ownTestCore, SMALL_WORKSPACE } from "./support"

const TOKEN = "made-up-quoll-token"
const USER = "/user"
/** Where the repositories a token reads are listed, a hundred a page. */
const REPOSITORIES = "/user/repos?per_page=100&sort=full_name"
/** Where a token's permissions are tried on the made-up repository: a row of its issues, then one of the comments on its diffs. */
const PROBES = ["/repositories/7001/issues?state=all&per_page=1", "/repositories/7001/pulls/comments?per_page=1"] as const
/** What GitHub writes under a refusal of a request the token may not make. */
const NOT_ACCESSIBLE = { message: "Resource not accessible by personal access token" }
/** The header in which such a refusal names the permissions its request needs. */
const ACCEPTED = "x-accepted-github-permissions"
/** Somebody a scripted source can say a credential acts as, who is not the person its bench's account acts as. */
const SOMEBODY_ELSE = { ref: personRef("linear", "another"), name: "Another Person" }
/** What an account of a tracker bench reads before it is set up: nothing chosen, from no time on. */
const NOTHING_CHOSEN = { containers: [], since: null, options: {} }

/** The check of an account as the doctor answers with it: its fields always name the account's source. */
function sourceCheck(source: string, accountId: string, status: DoctorCheck["status"], code: string, fields = {}): DoctorCheck {
  return { id: `source.${accountId}`, status, code, fields: { source, ...fields } }
}

/** What GitHub answers a check of a token that acts as `me` and reads no repository. */
function passing(me = MAYA): RecordedExchange[] {
  return [get(USER, json(200, me)), get(REPOSITORIES, json(200, []))]
}

/**
 * A whole core with an account of GitHub that it connected and whose token it checked once, on the replies of `passing`.
 * `replies` are what GitHub answers after those, which is what the doctor's check is answered with.
 */
async function connectedOn(replies: RecordedExchange[], options: TestCoreOptions = {}): Promise<TestCore & { accountId: string }> {
  const testCore = await ownTestCore({ ...options, recordings: [...passing(), ...replies] })
  const { client } = testCore
  await client.subscribe(["sources.changed"])
  const { accountId } = await client.call("sources.connect", { source: "github" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  const ended = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  await ended
  return { ...testCore, accountId }
}

/** The checks a whole core's doctor answered with of the accounts it runs. */
async function checkedSources(client: Client): Promise<DoctorCheck[]> {
  const { checks } = await client.call("doctor.run", {})
  return checks.filter(({ id }) => id.startsWith("source."))
}

/** Whether a call has been answered by the time the core answers another one, made now: it answers each as it ends. */
async function answeredBy(client: Client, call: Promise<unknown>): Promise<boolean> {
  let answered = false
  const mark = (): void => {
    answered = true
  }
  void call.then(mark, mark)
  await client.call("health", {})
  return answered
}

/** A connection of the test's own to a running core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

describe("the doctor's check of an account's credential, at GitHub on a whole core", () => {
  test("is ok for a token GitHub takes as the account's own person's, asked as the account's own check asks", async () => {
    const { client, platform, accountId } = await connectedOn(passing())
    const before = platform.http.requests.length

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, "ok", "source_ok")])
    expect(platform.http.requests.slice(before).map(({ url, headers }) => [url, headers.authorization])).toEqual(
      passing().map(({ request }) => [request.url, `Bearer ${TOKEN}`])
    )
  })

  test.each<[string, RecordedExchange[], DoctorCheck["status"], string, DoctorCheck["fields"]]>([
    [
      "a token GitHub refuses as rejected, never as somebody else's",
      [get(USER, json(401, { message: "Bad credentials" }))],
      "fail",
      "key_rejected",
      {}
    ],
    [
      "a token that may not say who it acts as, by the one permission GitHub names, as restricted",
      [get(USER, json(403, NOT_ACCESSIBLE, { [ACCEPTED]: "issues=read" }))],
      "warn",
      "key_restricted",
      { missing: 1 }
    ],
    [
      "a token that may not list its repositories, with no permission named, as restricted",
      [get(USER, json(200, MAYA)), get(REPOSITORIES, json(403, NOT_ACCESSIBLE))],
      "warn",
      "key_restricted",
      { missing: 0 }
    ],
    [
      "GitHub's limit on how often it is asked, with when it may be asked again",
      [get(USER, { status: 429, headers: { "retry-after": "60" } })],
      "warn",
      "rate_limited",
      { until: "2025-01-01T00:01:00.000Z" }
    ],
    ["a failure on GitHub's side as unavailable", [get(USER, json(500, { message: "Server Error" }))], "unknown", "unavailable", {}]
  ])("answers %s", async (_label, replies, status, code, fields) => {
    const { client, accountId } = await connectedOn(replies)

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, status, code, fields)])
  })

  test("says GitHub did not answer when its reply has not come by 10,000 ms, and logs the check as it ends then", async () => {
    const { client, platform, accountId } = await connectedOn([get(USER, { ...json(200, MAYA), afterMs: 10_000 })])
    const running = client.call("doctor.run", {})
    // The core has asked GitHub by the time it answers a call made after this one.
    await client.call("health", {})
    const asked = platform.http.requests.at(-1)?.url
    platform.clock.advance(9_999)
    const answeredBefore = await answeredBy(client, running)
    platform.clock.advance(1)
    const { checks } = await running

    expect([asked, answeredBefore]).toEqual(["https://api.github.com/user", false])
    expect(checks.at(-1)).toEqual(sourceCheck("github", accountId, "unknown", "no_reply"))
    expect(platform.logger.records).toContainEqual({
      level: "info",
      scope: "doctor",
      event: "checked",
      fields: { id: `source.${accountId}`, status: "unknown", code: "no_reply", ms: 10_000 }
    })
  })

  test("asks GitHub nothing while a limit GitHub set holds, and says until when", async () => {
    const testCore = await connectedOn([])
    const { client, platform, accountId } = testCore
    const until = "2025-01-01T00:01:00.000Z"
    saveLimit(ownConnection(testCore), { accountId, resource: null, until, at: "2025-01-01T00:00:00.000Z" })
    const before = platform.http.requests.length

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, "warn", "rate_limited", { until })])
    expect(platform.http.requests.length).toBe(before)
  })

  test("says the core holds no credential for an account whose token was never set, and asks GitHub nothing", async () => {
    const { client, platform } = await ownTestCore()
    const { accountId } = await client.call("sources.connect", { source: "github" })

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, "unknown", "no_credential")])
    expect(platform.http.requests).toEqual([])
  })

  test("says the token acts as somebody else than the person the account acted as at its first check, and logs neither", async () => {
    const { client, platform, accountId } = await connectedOn(passing(THEO))

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, "warn", "other_identity")])
    platform.logger.assertNoContent([TOKEN, MAYA.login, THEO.login])
  })

  test("stores nothing of what GitHub answers, tells no client of a change, and logs no repository and no permission", async () => {
    const testCore = await connectedOn([
      get(USER, json(200, MAYA)),
      get(REPOSITORIES, json(200, [REPOSITORY])),
      get(PROBES[0], json(200, [])),
      get(PROBES[1], json(403, NOT_ACCESSIBLE, { [ACCEPTED]: "pull_requests=read" }))
    ])
    const { client, platform, accountId } = testCore
    const db = ownConnection(testCore)
    const heard: unknown[] = []
    client.on("sources.changed", (params) => void heard.push(params))
    const stored = (): unknown => db.all("SELECT * FROM source_account")
    const before = { stored: stored(), listed: await client.call("sources.list", {}) }

    const checked = await checkedSources(client)

    expect(checked).toEqual([sourceCheck("github", accountId, "warn", "key_restricted", { missing: 1 })])
    expect({ stored: stored(), listed: await client.call("sources.list", {}) }).toEqual(before)
    expect(heard).toEqual([])
    platform.logger.assertNoContent([TOKEN, MAYA.login, "tallybrook", "ledger-service", "pull_requests"])
  })

  test("asks about no account the core does not run: the one of its meetings, and a loaded workspace's", async () => {
    const { client } = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
    await client.call("session.start", { source: "transcript" })
    await client.call("session.transcriptEvent", {
      kind: "final",
      channel: "system",
      text: "The heron count is in.",
      startMs: 0,
      endMs: 900
    })
    await client.call("session.finish", {})
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    const { accounts } = await client.call("sources.list", {})

    const { checks } = await client.call("doctor.run", {})

    expect(accounts.map(({ accountId, managed }) => ({ accountId, managed }))).toEqual([
      { accountId: "fixture-small", managed: false },
      { accountId: "meetings", managed: false }
    ])
    expect(checks.map(({ id }) => id)).toEqual(["store", "vectors", "clock"])
  })

  test("brings the clock check the time GitHub's reply told in the same run: the clock is read once the source has answered", async () => {
    // A second and a half after the moment GitHub's reply to the doctor tells.
    const clock = new FakeClock(Date.UTC(2026, 11, 8, 14, 0, 1, 500))
    const told = { date: "Tue, 08 Dec 2026 14:00:00 GMT" }
    const { client, platform } = await connectedOn([get(USER, json(200, MAYA, told)), get(REPOSITORIES, json(200, []))], { clock })
    const before = platform.http.serverTime()

    const { checks } = await client.call("doctor.run", {})

    expect(before).toBeNull()
    expect(checks[2]).toEqual({ id: "clock", status: "ok", code: "clock_ok", fields: { host: "api.github.com", macAheadMs: 1_500 } })
  })
})

describe("the doctor's check of an account's credential, on a scripted source", () => {
  /** The doctor's checks of the accounts a tracker bench runs, once each has ended. */
  function checkedOn({ seams }: TrackerBench): Promise<DoctorCheck[]> {
    return Promise.all(sourceChecks(seams, NEVER))
  }

  test("asks about each account the core runs, paused ones too, oldest first, and about none on its way out or not its own", async () => {
    const bench = openTrackerBench(new ScriptedSource({ source: "linear" }))
    const { db, seams } = bench
    const [later, paused, leaving] = ["01JE0ACCT0000000000000000B", "01JE0ACCT0000000000000000C", "01JE0ACCT0000000000000000D"]
    for (const [id, createdAt] of [
      [later, at(30)],
      [paused, at(10)],
      [leaving, at(5)]
    ] as const) {
      insertManagedAccount(db, { id, source: "fixture", label: "The tracker", config: NOTHING_CHOSEN, status: "connected", createdAt })
      seams.secrets.set(sourceSecretName(id, "token"), TRACKER_TOKEN)
    }
    setAccountPaused(db, paused, true)
    setAccountStatus(db, leaving, "disconnected")

    const checked = await checkedOn(bench)

    // The bench's own account, as old as the tracker's, is a loaded workspace's, which the core does not run.
    expect(checked.map(({ id }) => id)).toEqual([TRACKER_ACCOUNT, paused, later].map((id) => `source.${id}`))
  })

  test.each<[string, ScriptedCheck, DoctorCheck["status"], string, DoctorCheck["fields"]]>([
    ["a pass as the account's own person as ok", (_held, passed) => passed, "ok", "source_ok", {}],
    [
      "a pass that names nobody as ok: nobody is no other person",
      (_held, passed) => ({ ...passed, identity: null }),
      "ok",
      "source_ok",
      {}
    ],
    [
      "a refusal as rejected, though it names somebody else",
      (_held, passed) => ({ ...passed, problem: "auth_failed", identity: SOMEBODY_ELSE }),
      "fail",
      "key_rejected",
      {}
    ],
    [
      "somebody else, who lacks a right too, as somebody else",
      (_held, passed) => ({ ...passed, problem: "forbidden", missing: ["issues:read"], identity: SOMEBODY_ELSE }),
      "warn",
      "other_identity",
      {}
    ],
    [
      "two rights lacking as restricted, by their count alone",
      (_held, passed) => ({ ...passed, problem: "forbidden", missing: ["issues:read", "comments:read"] }),
      "warn",
      "key_restricted",
      { missing: 2 }
    ],
    [
      "a right lacking that it does not name as restricted",
      (_held, passed) => ({ ...passed, problem: "forbidden" }),
      "warn",
      "key_restricted",
      { missing: 0 }
    ],
    [
      "a right it names as lacking, though it finds no problem, as restricted",
      (_held, passed) => ({ ...passed, missing: ["issues:read"] }),
      "warn",
      "key_restricted",
      { missing: 1 }
    ],
    ["a throw that it refuses the credential as rejected", new AuthFailedError(), "fail", "key_rejected", {}],
    [
      "a throw that the credential may not read what was asked as restricted",
      new ForbiddenError(),
      "warn",
      "key_restricted",
      { missing: 0 }
    ],
    [
      "a throw that it limits how often it is asked with the time it may be asked again",
      new RateLimitedError(START + HOUR + MINUTE),
      "warn",
      "rate_limited",
      { until: at(61) }
    ],
    ["a throw that it limits how often it is asked, naming no time", new RateLimitedError(null), "warn", "rate_limited", { until: null }],
    ["a throw that it did not answer as unavailable", new UnavailableError(), "unknown", "unavailable", {}],
    [
      "a reply that did not fit its schema as a failed check, by its code",
      new SchemaDriftError("viewer.login"),
      "warn",
      "check_failed",
      { error: "schema_drift" }
    ],
    [
      "an error of no kind it knows as a failed check, by its name",
      new TypeError("made-up failure"),
      "warn",
      "check_failed",
      { error: "TypeError" }
    ]
  ])("answers %s", async (_label, answer, status, code, fields) => {
    const bench = openTrackerBench(new ScriptedSource({ source: "linear" }).checks(answer))

    const checked = await checkedOn(bench)

    expect(checked).toEqual([sourceCheck("fixture", TRACKER_ACCOUNT, status, code, fields)])
  })
})
