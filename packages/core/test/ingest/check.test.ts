import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../src/connectors/contract"
import { RateLimitedError, SchemaDriftError, UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS, type ConnectorEntry } from "../../src/connectors/registry"
import { CHECK_JOB, checkHandlers, checkRequest, OTHER_IDENTITY, takeCandidate, type CheckSeams } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import { HostNotAllowedError } from "../../src/platform/http"
import {
  insertAccount,
  insertManagedAccount,
  readAccount,
  readAccountState,
  type AccountIdentity,
  type AccountState,
  type CheckAnswer,
  type SourceAccount
} from "../../src/store"
import { createTestPlatform, ScriptedSource, type ScriptedCheck } from "../../src/testing/index"
import { afterMs, at, MINUTE, openBench, rows, type Bench } from "./support"

// Two ids of the form a core draws for the accounts it connects: a source's secret is named after such an id.
const OWN = "01JE0ACCT0000000000000000A"
const OTHER = "01JE0ACCT0000000000000000B"
const TOKEN = "made-up-quoll-token"
// A token offered in place of the account's own, and the id its offer was answered with.
const OTHER_TOKEN = "made-up-numbat-token"
const OFFER = "01JE0FFER0000000000000000A"
const OWN_ACCOUNT: SourceAccount = {
  id: OWN,
  source: "fixture",
  label: "The tracker",
  config: { containers: [], since: null, options: {} },
  status: "connected",
  createdAt: at(0)
}
const AS_CONNECTED: AccountState = { managed: true, configured: false, streams: [], identity: null, check: null }

// What the tracker says of a credential until a test scripts another answer: who it acts as, and what the account then holds of it.
const SCRIPTED: AccountIdentity = { ref: "linear:user:scripted", name: "Scripted Person" }
const PASSED: CheckAnswer = {
  problem: null,
  missing: [],
  containers: [{ id: "issues", name: "issues", visibility: "public" }],
  expiresAt: null
}

const PRIYA: AccountIdentity = { ref: "linear:user:u-priya", name: "Priya Raman" }
/** Another person who goes by the name of the tracker's own: the id says who somebody is, and a name does not. */
const NAMESAKE: AccountIdentity = { ref: PRIYA.ref, name: SCRIPTED.name }
/** An answer that names another person than the tracker's own, for a credential that lacks a permission and runs out. */
const LACKING: CheckResult = {
  problem: "forbidden",
  identity: PRIYA,
  missing: ["issues:read"],
  containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "private" }],
  expiresAt: at(600)
}

/** What a test of the check job works at: a bench, a tracker in the fixture's place, and the job's seams over both. */
interface Desk {
  bench: Bench
  tracker: ScriptedSource
  seams: CheckSeams
  /** The ids of the accounts the job told of, in order. */
  told: string[]
}

interface QueuedJob {
  kind: string
  key: string
  payload: string
  status: string
  attempts: number
  runAt: string
  lastError: string | null
}

/**
 * A bench that holds an account the core connected itself, of a tracker that offers its issues, with the account's token
 * held. The job's clock, random source and log are the bench's.
 */
function withOwnAccount(stored: Partial<SourceAccount> = {}): Desk {
  const bench = openBench()
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  const told: string[] = []
  const seams: CheckSeams = {
    ...createTestPlatform({ clock: bench.clock, random: bench.random, logger: bench.logger }),
    db: bench.db,
    connectors: { ...CONNECTORS, fixture: tracker.entry },
    settings: () => ({ "sources.endpoints": {} }),
    candidates: new Map(),
    onChanged(accountId) {
      told.push(accountId)
    }
  }
  insertManagedAccount(bench.db, { ...OWN_ACCOUNT, ...stored })
  seams.secrets.set(`source.${OWN}.token`, TOKEN)
  return { bench, tracker, seams, told }
}

/** Asks for a check of an account and runs what is due to its end, as the background work does. */
function check({ bench, seams }: Desk, accountId = OWN): Promise<RunSummary> {
  enqueue(bench, checkRequest(accountId))
  return drain(bench, checkHandlers(seams))
}

function stateOf({ bench }: Desk): AccountState | undefined {
  return readAccountState(bench.db, OWN)
}

/** The jobs the queue holds, whatever their kind and state, oldest first. */
function jobs({ db }: Bench): QueuedJob[] {
  return db.all<QueuedJob>(
    `SELECT kind, key, payload_json AS payload, status, attempts, run_at AS runAt, last_error AS lastError FROM job
     ORDER BY created_at, key`
  )
}

/** The job that empties the database's log file, as the queue holds it when it was asked for so many milliseconds after the start. */
function emptying(askedAfterMs: number): QueuedJob {
  const waiting = { status: "pending", attempts: 0, runAt: afterMs(askedAfterMs + 2_000), lastError: null }
  return { kind: "truncate-log", key: "truncate-log", payload: "{}", ...waiting }
}

/**
 * The record the job writes of a check, with what it says of the outcome. The check is of the account's own credential,
 * unless the outcome says that it was of one offered in its place.
 */
function checkedRecord(outcome: Record<string, string | number | boolean | null>) {
  return { level: "info", scope: "sources", event: "checked", fields: { accountId: OWN, candidate: false, ...outcome } }
}

/** Offers a token in place of the account's own as the method does: held under a name of its own, and marked as being checked. */
function offer({ seams }: Desk, token: string | null = OTHER_TOKEN): void {
  seams.secrets.set(`candidate.${OWN}.token`, token)
  seams.candidates.set(OWN, { offerId: OFFER, state: "checking", problem: null })
}

/** What the job's seams hold in memory: every secret by its name, and how the credential offered for each account stands. */
function held({ seams }: Desk) {
  return { secrets: seams.secrets.names().map((name) => [name, seams.secrets.get(name)]), offers: [...seams.candidates] }
}

/**
 * Has the tracker answer by the token it is shown: for the account's own it passes as its own person, and for the offered
 * one it answers as the test says. Returns the tokens it was shown, in order.
 */
function answeringByToken({ tracker }: Desk, offered: ScriptedCheck): string[] {
  const shown: string[] = []
  tracker.checks((secrets, passed) => {
    shown.push(secrets.token ?? "")
    if (secrets.token !== OTHER_TOKEN) return passed
    return typeof offered === "function" ? offered(secrets, passed) : offered
  })
  return shown
}

describe("checkRequest", () => {
  test("asks for a check under the account's id", () => {
    const bench = openBench()

    enqueue(bench, checkRequest("A"))
    bench.clock.advance(MINUTE)
    enqueue(bench, checkRequest("A"))

    expect(checkRequest("A")).toEqual({ kind: "check", key: "A", payload: { accountId: "A" } })
    expect(jobs(bench)).toEqual([
      { kind: "check", key: "A", payload: '{"accountId":"A"}', status: "pending", attempts: 0, runAt: at(0), lastError: null }
    ])
  })

  test("is of the kind the check job takes", () => {
    expect(CHECK_JOB).toBe("check")
    expect(Object.keys(checkHandlers(withOwnAccount().seams))).toEqual([checkRequest(OWN).kind])
  })
})

describe("the check job", () => {
  test("stores a check that passed: when, who the credential acts as and what can be chosen, and tells once that it ended", async () => {
    const desk = withOwnAccount()
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(1), error: null, answer: PASSED } })
    expect(readAccount(desk.bench.db, OWN)).toEqual(OWN_ACCOUNT)
    expect(desk.told).toEqual([OWN])
    expect(jobs(desk.bench)).toEqual([])
    // Asked once, through a connector built from what the account stores, and with a signal though the runner had none to hand on.
    expect(desk.tracker.builds).toEqual([{ config: OWN_ACCOUNT.config, baseUrl: undefined }])
    expect(desk.tracker.calls).toEqual([{ method: "check", signal: expect.any(AbortSignal) }])
    expect(desk.tracker.calls.map((call) => "signal" in call && call.signal.aborted)).toEqual([false])
  })

  test("dates a check by when its source answered, and stores and tells nothing before", async () => {
    const desk = withOwnAccount()
    desk.tracker.checking({ pauseMs: 1_000 })

    const run = check(desk)
    // The run has to reach its wait before the clock moves: only a timer that is set is run.
    await desk.bench.clock.turn()
    desk.bench.clock.advance(999)
    await desk.bench.clock.turn()
    const meanwhile = { state: stateOf(desk), told: [...desk.told] }
    desk.bench.clock.advance(1)
    const summary = await run

    expect(meanwhile).toEqual({ state: AS_CONNECTED, told: [] })
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)?.check).toEqual({ at: afterMs(1_000), error: null, answer: PASSED })
    expect(desk.told).toEqual([OWN])
  })

  test("tells as the last thing it does: what it stored can be read, and its job is gone before anything else has a turn", async () => {
    const desk = withOwnAccount()
    const { bench } = desk
    const heard: unknown[] = []
    const onChanged = (accountId: string): void => {
      heard.push(readAccountState(bench.db, accountId)?.check?.at, bench.logger.records.length)
      // Whoever hears of the change asks how the account stands in a later turn of the event loop.
      void bench.clock.turn().then(() => heard.push(jobs(bench)))
    }
    enqueue(bench, checkRequest(OWN))

    await drain(bench, checkHandlers({ ...desk.seams, onChanged }))

    expect(heard).toEqual([at(0), 1, []])
  })

  test("stores a credential the source refuses, and keeps who it acted as", async () => {
    const desk = withOwnAccount()
    await check(desk)
    desk.tracker.checks({ problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null })
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)).toEqual({
      ...AS_CONNECTED,
      identity: SCRIPTED,
      check: { at: at(1), error: null, answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null } }
    })
    expect(desk.told).toEqual([OWN, OWN])
  })

  test("stores what a credential lacks, with what the source still told", async () => {
    const desk = withOwnAccount()
    desk.tracker.checks(LACKING)

    await check(desk)

    expect(stateOf(desk)).toEqual({
      ...AS_CONNECTED,
      identity: { ref: "linear:user:u-priya", name: "Priya Raman" },
      check: {
        at: at(0),
        error: null,
        answer: {
          problem: "forbidden",
          missing: ["issues:read"],
          containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "private" }],
          expiresAt: at(600)
        }
      }
    })
  })

  // A person is the same person by their id: the name is what the source calls them today.
  test("takes the account's own person under a new name as the same identity, and shows the new name", async () => {
    const desk = withOwnAccount()
    await check(desk)
    desk.tracker.checks((_secrets, passed) => ({ ...passed, identity: { ref: SCRIPTED.ref, name: "S. Person" } }))
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    expect(stateOf(desk)).toEqual({
      ...AS_CONNECTED,
      identity: { ref: "linear:user:scripted", name: "S. Person" },
      check: { at: at(1), error: null, answer: PASSED }
    })
  })

  // An answer is stored over the one before it, and the database's log file holds the pages as they were until it is emptied.
  test.each<[string, Partial<CheckResult>]>([
    ["offers a container no more", { containers: [] }],
    ["calls a container by another name", { containers: [{ id: "team-quoll", name: "Numbat Yard", visibility: "private" }] }],
    ["offers another container under the name", { containers: [{ id: "team-numbat", name: "Quoll Works", visibility: "private" }] }],
    ["lists a permission as missing no more", { missing: [] }],
    ["calls the account's person by another name", { identity: { ref: PRIYA.ref, name: "P. Raman" } }]
  ])("asks for the log to be emptied with an answer that %s", async (_what, changed) => {
    const desk = withOwnAccount()
    desk.tracker.checks(LACKING)
    await check(desk)
    const first = jobs(desk.bench)
    desk.tracker.checks({ ...LACKING, ...changed })
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    // Nothing was stored before the first answer, so that one erased nothing.
    expect(first).toEqual([])
    expect(jobs(desk.bench)).toEqual([emptying(MINUTE)])
  })

  test.each<[string, Partial<CheckResult>]>([
    ["says what the one before said", {}],
    [
      "names all of it and more",
      {
        missing: ["comments:read", "issues:read"],
        containers: [{ id: "team-numbat", name: "Numbat Yard", visibility: "public" }, ...LACKING.containers]
      }
    ],
    [
      "differs in what is no word of the source",
      { problem: null, expiresAt: null, containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "public" }] }
    ],
    ["names nobody, which leaves the account's person as named", { identity: null }]
  ])("leaves the log as it is with an answer that %s", async (_what, changed) => {
    const desk = withOwnAccount()
    desk.tracker.checks(LACKING)
    await check(desk)
    desk.tracker.checks({ ...LACKING, ...changed })
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    expect(stateOf(desk)?.check?.at).toBe(at(1))
    expect(jobs(desk.bench)).toEqual([])
  })

  test("stores nothing of an answer when the emptying of the log cannot be asked for, and is tried again", async () => {
    const desk = withOwnAccount()
    desk.tracker.checks(LACKING)
    await check(desk)
    const before = rows(desk.bench.db, "source_account")
    desk.tracker.checks({ ...LACKING, containers: [] })
    desk.bench.db.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON job WHEN NEW.kind = 'truncate-log' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 0, failed: 1 })
    // Stored without the request, the answer would leave what it erased in the log's file, with nothing asked to empty it.
    expect(rows(desk.bench.db, "source_account")).toEqual(before)
    const kept = { kind: "check", key: OWN, payload: JSON.stringify({ accountId: OWN }), status: "pending", attempts: 1 }
    expect(jobs(desk.bench)).toEqual([{ ...kept, runAt: afterMs(MINUTE + 30_000), lastError: "ERR_SQLITE_ERROR" }])
    expect(desk.told).toEqual([OWN])
  })

  test.each([
    ["rate_limited", new RateLimitedError(null)],
    ["unavailable", new UnavailableError()],
    ["schema_drift", new SchemaDriftError("data.viewer")],
    ["ENOENT", Object.assign(new Error("no such folder"), { code: "ENOENT" })],
    // What a source's check ends with while none of its hosts is on the allow-list.
    ["HostNotAllowedError", new HostNotAllowedError("a made-up refusal")]
  ])("stores %s as the reason a check could not be made, keeps the last answer, and does not try again", async (code, failure) => {
    const desk = withOwnAccount()
    await check(desk)
    desk.tracker.checks(failure)
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(1), error: code, answer: PASSED } })
    expect(jobs(desk.bench)).toEqual([])
    expect(desk.tracker.calls).toHaveLength(2)
    expect(desk.told).toEqual([OWN, OWN])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ error: code }))
  })

  // An account's source may lose its connector, or come to take other options, with a release: the check says so and goes on.
  test.each<[string, Partial<SourceAccount>, string]>([
    ["whose source has no connector", { source: "quollbase" }, "not_found"],
    ["whose stored configuration its source does not take", { config: { path: "/made-up" } }, "invalid_params"]
  ])("stores why no connector could be built for an account %s, and asks nothing", async (_what, stored, code) => {
    const desk = withOwnAccount(stored)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, check: { at: at(0), error: code, answer: null } })
    expect(desk.tracker.calls).toEqual([])
    expect(desk.told).toEqual([OWN])
  })

  test("with no secret held stores nothing, and still tells that the check ended", async () => {
    const desk = withOwnAccount()
    desk.seams.secrets.set(`source.${OWN}.token`, null)

    const first = await check(desk)
    const neverChecked = stateOf(desk)
    desk.seams.secrets.set(`source.${OWN}.token`, TOKEN)
    await check(desk)
    desk.seams.secrets.set(`source.${OWN}.token`, null)
    desk.bench.clock.advance(MINUTE)
    const later = await check(desk)

    expect([first, later]).toEqual([
      { done: 1, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(neverChecked).toEqual(AS_CONNECTED)
    // The time of the last check is what it was: nothing remembers that this one found no secret.
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(0), error: null, answer: PASSED } })
    expect(desk.told).toEqual([OWN, OWN, OWN])
    expect(jobs(desk.bench)).toEqual([])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ error: "secret_not_held" }))
  })

  test("records a credential that acts as somebody else as other_identity, and keeps the account's identity and its last answer", async () => {
    const desk = withOwnAccount()
    await check(desk)
    // A missing permission beside it is not the reason, and nothing of this answer is kept.
    desk.tracker.checks(LACKING)
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(1), error: "other_identity", answer: PASSED } })
    expect(desk.told).toEqual([OWN, OWN])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ error: "other_identity" }))
    expect(OTHER_IDENTITY).toBe("other_identity")
  })

  test("records it as other_identity too when the somebody else goes by the name of the account's own person", async () => {
    const desk = withOwnAccount()
    await check(desk)
    desk.tracker.checks((_secrets, passed) => ({ ...passed, identity: NAMESAKE }))
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(1), error: "other_identity", answer: PASSED } })
  })

  test("an account whose credential acts as somebody else stays so recorded after a check its source could not be asked for", async () => {
    const desk = withOwnAccount()
    await check(desk)
    desk.tracker.checks(LACKING)
    await check(desk)
    desk.tracker.checking({ fail: new UnavailableError() })
    desk.bench.clock.advance(MINUTE)

    await check(desk)
    const unasked = { check: stateOf(desk)?.check, record: desk.bench.logger.records.at(-1) }
    // Only an answer of the source ends it: here the credential acts as the account's own person again.
    desk.tracker.checks((_secrets, passed) => passed)
    desk.bench.clock.advance(MINUTE)
    await check(desk)

    expect(unasked).toEqual({
      check: { at: at(1), error: "other_identity", answer: PASSED },
      record: checkedRecord({ error: "unavailable" })
    })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(2), error: null, answer: PASSED } })
  })

  test.each<[string, unknown]>([
    ["has an expiry of another form", { ...LACKING, expiresAt: "2027-01-01 00:00:00 UTC" }],
    [
      "offers a container whose visibility is none of the three",
      { ...LACKING, containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "internal" }] }
    ],
    ["has a member too many", { ...LACKING, plan: "enterprise" }],
    ["lacks a member", { problem: null, identity: PRIYA, containers: [], expiresAt: null }],
    ["names a problem no check answers with", { ...LACKING, problem: "rate_limited" }],
    ["names somebody by no id", { ...LACKING, identity: { ref: "", name: "Priya Raman" } }],
    ["says more of somebody than who they are", { ...LACKING, identity: { ...PRIYA, email: "priya@example.test" } }],
    ["offers a container with no id", { ...LACKING, containers: [{ id: "", name: "Quoll Works", visibility: "private" }] }],
    [
      "offers a container with a member too many",
      { ...LACKING, containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "private", kind: "team" }] }
    ],
    ["lists what is missing as one text", { ...LACKING, missing: "issues:read" }],
    ["is no answer at all", undefined]
  ])("stores nothing of an answer that %s", async (_what, answer) => {
    const desk = withOwnAccount()
    desk.tracker.checks(() => answer as CheckResult)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    // Not who it named either: an answer is taken whole or not at all.
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, check: { at: at(0), error: "invalid_result", answer: null } })
    expect(desk.told).toEqual([OWN])
    expect(desk.bench.logger.records).toEqual([checkedRecord({ error: "invalid_result" })])
  })

  // A pause stops reading, not asking: a credential is checked, and replaced, while its account rests.
  test("asks about a paused account as about any other, and stores what the source says", async () => {
    const desk = withOwnAccount({ status: "paused" })

    await check(desk)

    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(0), error: null, answer: PASSED } })
    expect(desk.told).toEqual([OWN])
    expect(readAccount(desk.bench.db, OWN)).toEqual({ ...OWN_ACCOUNT, status: "paused" })
  })

  test.each<[string, (desk: Desk) => string]>([
    [
      "is not the core's own",
      ({ bench, seams }) => {
        // Stored as a loaded workspace's is, though with all the core would need to ask: only whose it is keeps it unasked.
        insertAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER })
        seams.secrets.set(`source.${OTHER}.token`, TOKEN)
        return OTHER
      }
    ],
    ["is not there", () => OTHER],
    [
      "is being removed",
      ({ bench }) => {
        disconnectAccount(bench, OWN)
        return OWN
      }
    ]
  ])("asks nothing about an account that %s", async (_what, arrange) => {
    const desk = withOwnAccount()
    const accountId = arrange(desk)
    const before = rows(desk.bench.db, "source_account")

    const summary = await check(desk, accountId)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(desk.tracker.builds).toEqual([])
    expect(desk.tracker.calls).toEqual([])
    expect(desk.told).toEqual([])
    expect(rows(desk.bench.db, "source_account")).toEqual(before)
    expect(desk.bench.logger.records).toEqual([])
    expect(jobs(desk.bench).filter((job) => job.kind === CHECK_JOB)).toEqual([])
  })

  test("stores and tells nothing when the account is removed while its source is asked", async () => {
    const desk = withOwnAccount()
    desk.tracker.checking({ pauseMs: 1_000 })

    const run = check(desk)
    // The run has to reach its wait before the clock moves: only a timer that is set is run.
    await desk.bench.clock.turn()
    disconnectAccount(desk.bench, OWN)
    const removing = rows(desk.bench.db, "source_account")
    desk.bench.clock.advance(1_000)
    const summary = await run

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(desk.tracker.calls).toHaveLength(1)
    expect(rows(desk.bench.db, "source_account")).toEqual(removing)
    expect(desk.told).toEqual([])
    expect(desk.bench.logger.records).toEqual([])
    expect(jobs(desk.bench).filter((job) => job.kind === CHECK_JOB)).toEqual([])
  })

  test.each<[string, unknown]>([
    ["names no account", { account: OWN }],
    ["says more than which account", { accountId: OWN, candidate: true }],
    ["names an account by no text", { accountId: 7 }]
  ])("a request that %s fails, is kept for another try, and asks nothing", async (_what, payload) => {
    const desk = withOwnAccount()
    enqueue(desk.bench, { kind: CHECK_JOB, key: OWN, payload })

    const summary = await drain(desk.bench, checkHandlers(desk.seams))

    expect(summary).toEqual({ done: 0, failed: 1 })
    const kept = { kind: "check", key: OWN, payload: JSON.stringify(payload), status: "pending", attempts: 1 }
    expect(jobs(desk.bench)).toEqual([{ ...kept, runAt: afterMs(30_000), lastError: "ZodError" }])
    // The account is there and its token is held: the request alone keeps its source from being asked.
    expect([desk.tracker.builds, desk.tracker.calls, desk.told]).toEqual([[], [], []])
    expect(stateOf(desk)).toEqual(AS_CONNECTED)
    expect(desk.bench.logger.records.map(({ scope, event }) => [scope, event])).toEqual([["jobs", "job_failed"]])
  })

  test("throws when it is called off, so that the queue keeps the job", async () => {
    const desk = withOwnAccount()
    const stopping = new AbortController()
    desk.tracker.checking({ pauseMs: 1_000 })
    enqueue(desk.bench, checkRequest(OWN))

    const run = runDue(desk.bench, checkHandlers(desk.seams), { limit: 1, signal: stopping.signal })
    await desk.bench.clock.turn()
    desk.bench.clock.advance(999)
    stopping.abort()
    const summary = await run

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(jobs(desk.bench)).toEqual([
      {
        kind: "check",
        key: OWN,
        payload: JSON.stringify({ accountId: OWN }),
        status: "pending",
        attempts: 1,
        runAt: afterMs(999 + 30_000),
        lastError: "AbortError"
      }
    ])
    // The source was asked with the very signal the runner handed the job.
    expect(desk.tracker.calls).toEqual([{ method: "check", signal: stopping.signal }])
    expect(stateOf(desk)).toEqual(AS_CONNECTED)
    expect(desk.told).toEqual([])
    expect(desk.bench.logger.records.map(({ scope, event }) => [scope, event])).toEqual([["jobs", "job_failed"]])
  })

  test("logs the account, a code and a count, and nothing the source said", async () => {
    const desk = withOwnAccount()
    desk.tracker.stream("comments")
    desk.tracker.checks(LACKING)

    await check(desk)
    desk.tracker.checks((_secrets, passed) => ({ ...passed, identity: PRIYA }))
    await check(desk)

    expect(desk.bench.logger.records).toEqual([
      checkedRecord({ problem: "forbidden", containers: 1 }),
      checkedRecord({ problem: null, containers: 2 })
    ])
    desk.bench.logger.assertNoContent(["Priya Raman", "linear:user:u-priya", "issues:read", "team-quoll", "Quoll Works", TOKEN])
  })
})

describe("the check job, for a credential offered in the account's place", () => {
  const OWN_HELD = [`source.${OWN}.token`, TOKEN]
  const OFFER_HELD = [`candidate.${OWN}.token`, OTHER_TOKEN]
  const standing = (state: string, problem: string | null = null) => [[OWN, { offerId: OFFER, state, problem }]]

  test("takes an offer that acts as the account's own person into use, and keeps its answer as the account's check", async () => {
    const desk = withOwnAccount()
    await check(desk)
    // The person goes by another name by now, and the new credential runs out: both are what the account then says.
    const shown = answeringByToken(desk, (_secrets, passed) => ({
      ...passed,
      identity: { ref: SCRIPTED.ref, name: "S. Person" },
      expiresAt: at(600)
    }))
    offer(desk)
    const offered = held(desk)
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(offered).toEqual({ secrets: [OWN_HELD, OFFER_HELD], offers: standing("checking") })
    // The source was asked once, about the offered token: that one is the account's own from here on, and no offer is held.
    expect(shown).toEqual([OTHER_TOKEN])
    expect(held(desk)).toEqual({ secrets: [[`source.${OWN}.token`, OTHER_TOKEN]], offers: standing("accepted") })
    expect(stateOf(desk)).toEqual({
      ...AS_CONNECTED,
      identity: { ref: "linear:user:scripted", name: "S. Person" },
      check: { at: at(1), error: null, answer: { ...PASSED, expiresAt: at(600) } }
    })
    expect(desk.told).toEqual([OWN, OWN])
    // The name the person went by before is stored no more: an accepted offer's answer is the account's check as any other is.
    expect(jobs(desk.bench)).toEqual([emptying(MINUTE)])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ candidate: true, problem: null, containers: 1 }))
  })

  test("accepts a candidate of the same identity that lacks a permission, and the account's check then says what it lacks", async () => {
    const desk = withOwnAccount()
    await check(desk)
    answeringByToken(desk, { ...LACKING, identity: SCRIPTED })
    offer(desk)
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    expect(held(desk)).toEqual({ secrets: [[`source.${OWN}.token`, OTHER_TOKEN]], offers: standing("accepted") })
    expect(stateOf(desk)).toEqual({
      ...AS_CONNECTED,
      identity: SCRIPTED,
      check: {
        at: at(1),
        error: null,
        answer: {
          problem: "forbidden",
          missing: ["issues:read"],
          containers: [{ id: "team-quoll", name: "Quoll Works", visibility: "private" }],
          expiresAt: at(600)
        }
      }
    })
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ candidate: true, problem: "forbidden", containers: 1 }))
  })

  test("an accepted candidate ends the record of the account's own credential acting as somebody else", async () => {
    const desk = withOwnAccount()
    await check(desk)
    // The account's own token has come to act as another person: only a credential of the account's own person mends that.
    const shown: string[] = []
    desk.tracker.checks((secrets, passed) => {
      shown.push(secrets.token ?? "")
      return secrets.token === OTHER_TOKEN ? passed : { ...passed, identity: PRIYA }
    })
    await check(desk)
    const before = stateOf(desk)?.check
    offer(desk)
    desk.bench.clock.advance(MINUTE)

    await check(desk)

    expect(before).toEqual({ at: at(0), error: "other_identity", answer: PASSED })
    expect(shown).toEqual([TOKEN, OTHER_TOKEN])
    expect(held(desk)).toEqual({ secrets: [[`source.${OWN}.token`, OTHER_TOKEN]], offers: standing("accepted") })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(1), error: null, answer: PASSED } })
  })

  test.each<[string, ScriptedCheck | null, string]>([
    ["that acts as somebody else", (_secrets, passed) => ({ ...passed, identity: PRIYA }), "other_identity"],
    ["that acts as somebody else of the same name", (_secrets, passed) => ({ ...passed, identity: NAMESAKE }), "other_identity"],
    ["whose check names nobody", (_secrets, passed) => ({ ...passed, identity: null }), "other_identity"],
    ["that the source refuses", { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }, "auth_failed"],
    ["that lacks a permission and names nobody", { ...LACKING, identity: null }, "forbidden"],
    // A missing permission beside it is not the reason: whose credential it is comes first.
    ["that acts as somebody else and lacks a permission", LACKING, "other_identity"],
    ["whose source cannot be asked", new UnavailableError(), "unavailable"],
    // Scripted as no answer at all: the source is never shown a token, since none is held for it to be shown.
    ["that offers no secret for a slot the account does not hold either", null, "secret_not_held"],
    ["whose answer does not fit", (_secrets, passed) => ({ ...passed, plan: "enterprise" }) as CheckResult, "invalid_result"]
  ])("refuses a candidate %s, and leaves nothing of it in memory", async (_what, answered, code) => {
    const desk = withOwnAccount()
    await check(desk)
    const before = stateOf(desk)
    const shown = answeringByToken(desk, answered ?? ((_secrets, passed) => passed))
    // Neither is held then: the account's own token is gone from memory, and the offer brings no secret for the slot.
    if (answered === null) desk.seams.secrets.set(`source.${OWN}.token`, null)
    offer(desk, answered === null ? null : OTHER_TOKEN)
    desk.bench.clock.advance(MINUTE)

    const summary = await check(desk)

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(shown).toEqual(answered === null ? [] : [OTHER_TOKEN])
    expect(held(desk)).toEqual({ secrets: answered === null ? [] : [OWN_HELD], offers: standing("refused", code) })
    // Nothing of it is stored: who the account acts as, and what its source last said of its own credential, are what they were.
    expect(before).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: at(0), error: null, answer: PASSED } })
    expect(stateOf(desk)).toEqual(before)
    expect(desk.told).toEqual([OWN, OWN])
    expect(jobs(desk.bench)).toEqual([])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ candidate: true, error: code }))
  })

  // The method refuses such an offer before any check is queued: were one checked all the same, it is held against nobody.
  test.each<[string, ScriptedCheck, string]>([
    ["passes and names somebody", (_secrets, passed) => passed, "other_identity"],
    ["lacks a permission", { ...LACKING, identity: SCRIPTED }, "forbidden"]
  ])("refuses a candidate that %s for an account no check has named anybody for", async (_what, answered, code) => {
    const desk = withOwnAccount()
    answeringByToken(desk, answered)
    offer(desk)

    await check(desk)

    expect(held(desk)).toEqual({ secrets: [OWN_HELD], offers: standing("refused", code) })
    // Not who the candidate named either: an account comes to act as somebody by a check of its own credential alone.
    expect(stateOf(desk)).toEqual(AS_CONNECTED)
    expect(desk.told).toEqual([OWN])
  })

  test("a run that noted no candidate leaves an offer made meanwhile as it is", async () => {
    const desk = withOwnAccount()
    await check(desk)
    // The offered token acts as somebody else: taken on the answer about the account's own, it would never have been asked about.
    const shown = answeringByToken(desk, (_secrets, passed) => ({ ...passed, identity: PRIYA }))
    desk.tracker.checking({ pauseMs: 1_000 })
    desk.bench.clock.advance(MINUTE)
    enqueue(desk.bench, checkRequest(OWN))

    const run = runDue(desk.bench, checkHandlers(desk.seams), { limit: 1 })
    // The run has to reach its wait before the clock moves: only a timer that is set is run.
    await desk.bench.clock.turn()
    offer(desk)
    enqueue(desk.bench, checkRequest(OWN))
    desk.bench.clock.advance(1_000)
    const summary = await run

    expect(summary).toEqual({ done: 1, failed: 0 })
    // That run asked about the account's own token and stored its answer: the offer is held as it was, for a run of its own.
    expect(shown).toEqual([TOKEN])
    expect(held(desk)).toEqual({ secrets: [OWN_HELD, OFFER_HELD], offers: standing("checking") })
    expect(stateOf(desk)?.check).toEqual({ at: afterMs(MINUTE + 1_000), error: null, answer: PASSED })
    expect(desk.told).toEqual([OWN, OWN])
    expect(desk.bench.logger.records.at(-1)).toEqual(checkedRecord({ problem: null, containers: 1 }))
    // Asked for again by the offer while it ran, the job waits to run once more.
    expect(jobs(desk.bench)).toMatchObject([{ kind: "check", key: OWN, status: "pending", runAt: afterMs(MINUTE) }])
  })

  // A real connector asks for its secret at each request: built with the offer, it would show its source a token offered meanwhile.
  test("a run that noted no candidate shows its source the account's own secret alone, whenever it comes to ask for one", async () => {
    const desk = withOwnAccount()
    await check(desk)
    const shown: string[] = []
    // A source whose check has gone some way before it asks for its token, as one that makes a second request has.
    const late: ConnectorEntry<"fixture"> = {
      ...desk.tracker.entry,
      build(options) {
        const connector = desk.tracker.entry.build(options)
        return {
          ...connector,
          async check(signal) {
            await options.clock.sleep(1_000, signal)
            shown.push(await options.secret("token"))
            return connector.check(signal)
          }
        }
      }
    }
    enqueue(desk.bench, checkRequest(OWN))

    const run = runDue(desk.bench, checkHandlers({ ...desk.seams, connectors: { ...CONNECTORS, fixture: late } }), { limit: 1 })
    await desk.bench.clock.turn()
    offer(desk)
    desk.bench.clock.advance(1_000)
    const summary = await run

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(shown).toEqual([TOKEN])
    expect(held(desk)).toEqual({ secrets: [OWN_HELD, OFFER_HELD], offers: standing("checking") })
  })

  test("the run after one that noted no candidate asks about the offer itself", async () => {
    const desk = withOwnAccount()
    await check(desk)
    const shown = answeringByToken(desk, (_secrets, passed) => ({ ...passed, identity: PRIYA }))
    desk.tracker.checking({ pauseMs: 1_000 })
    enqueue(desk.bench, checkRequest(OWN))

    const first = runDue(desk.bench, checkHandlers(desk.seams), { limit: 1 })
    await desk.bench.clock.turn()
    offer(desk)
    enqueue(desk.bench, checkRequest(OWN))
    desk.bench.clock.advance(1_000)
    await first
    const second = runDue(desk.bench, checkHandlers(desk.seams), { limit: 1 })
    await desk.bench.clock.turn()
    desk.bench.clock.advance(1_000)
    const summary = await second

    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(shown).toEqual([TOKEN, OTHER_TOKEN])
    expect(held(desk)).toEqual({ secrets: [OWN_HELD], offers: standing("refused", "other_identity") })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: afterMs(1_000), error: null, answer: PASSED } })
    expect(desk.told).toEqual([OWN, OWN, OWN])
    expect(jobs(desk.bench)).toEqual([])
    expect(desk.bench.logger.records.slice(-2)).toEqual([
      checkedRecord({ problem: null, containers: 1 }),
      checkedRecord({ candidate: true, error: "other_identity" })
    ])
  })

  test.each<[string, AccountIdentity, string | null]>([
    ["accepted", SCRIPTED, null],
    ["refused", PRIYA, "other_identity"]
  ])("an offer that was %s stands so, whatever a later check of the account's own credential comes to", async (state, actsAs, problem) => {
    const desk = withOwnAccount()
    await check(desk)
    answeringByToken(desk, (_secrets, passed) => ({ ...passed, identity: actsAs }))
    offer(desk)
    await check(desk)
    const settled = held(desk).offers
    // One check that could not be made, and then one that passes: neither is of the offer, which was settled before them.
    desk.tracker.checking({ fail: new UnavailableError() })
    await check(desk)
    const unasked = held(desk).offers
    await check(desk)

    expect(settled).toEqual(standing(state, problem))
    expect([unasked, held(desk).offers]).toEqual([settled, settled])
    expect(desk.bench.logger.records.slice(-2)).toEqual([
      checkedRecord({ error: "unavailable" }),
      checkedRecord({ problem: null, containers: 1 })
    ])
  })

  test.each([
    ["its candidate's check waits", true],
    ["a check of its own credential waits, and a candidate is offered meanwhile", false]
  ])("forgets a candidate with its account, removed while %s", async (_when, noted) => {
    const desk = withOwnAccount()
    await check(desk)
    const logged = desk.bench.logger.records.length
    desk.tracker.checking({ pauseMs: 1_000 })
    if (noted) offer(desk)

    const run = check(desk)
    // The run has to reach its wait before the clock moves: only a timer that is set is run.
    await desk.bench.clock.turn()
    if (!noted) offer(desk)
    disconnectAccount(desk.bench, OWN)
    const removing = rows(desk.bench.db, "source_account")
    desk.bench.clock.advance(1_000)
    const summary = await run

    expect(summary).toEqual({ done: 1, failed: 0 })
    // Neither the offered secret nor how the offer stood: the account's own secret is its removal's to forget.
    expect(held(desk)).toEqual({ secrets: [OWN_HELD], offers: [] })
    expect(rows(desk.bench.db, "source_account")).toEqual(removing)
    expect(desk.told).toEqual([OWN])
    expect(desk.bench.logger.records).toHaveLength(logged)
  })

  test("throws when a candidate's check is called off, and leaves the offer held and unsettled", async () => {
    const desk = withOwnAccount()
    await check(desk)
    const before = stateOf(desk)
    const stopping = new AbortController()
    desk.tracker.checking({ pauseMs: 1_000 })
    offer(desk)
    enqueue(desk.bench, checkRequest(OWN))

    const run = runDue(desk.bench, checkHandlers(desk.seams), { limit: 1, signal: stopping.signal })
    await desk.bench.clock.turn()
    desk.bench.clock.advance(999)
    stopping.abort()
    const summary = await run

    expect(summary).toEqual({ done: 0, failed: 1 })
    expect(held(desk)).toEqual({ secrets: [OWN_HELD, OFFER_HELD], offers: standing("checking") })
    expect(stateOf(desk)).toEqual(before)
    expect(desk.told).toEqual([OWN])
    expect(jobs(desk.bench)).toMatchObject([{ kind: "check", key: OWN, status: "pending", attempts: 1, lastError: "AbortError" }])
  })

  // The queue tries a run that threw again: were the offer gone from memory by then, that try would ask with the account's own secret.
  test("an offer whose answer could not be stored stays held and unsettled, and the next try asks about the offer itself", async () => {
    const desk = withOwnAccount()
    await check(desk)
    const before = stateOf(desk)
    const shown = answeringByToken(desk, (_secrets, passed) => passed)
    offer(desk)
    desk.bench.db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const failed = await check(desk)
    const unsettled = { held: held(desk), state: stateOf(desk), told: [...desk.told], jobs: jobs(desk.bench) }
    desk.bench.db.exec("DROP TRIGGER refuse")
    desk.bench.clock.advance(30_000)
    const tried = await drain(desk.bench, checkHandlers(desk.seams))

    expect([failed, tried]).toEqual([
      { done: 0, failed: 1 },
      { done: 1, failed: 0 }
    ])
    const kept = { kind: "check", key: OWN, payload: JSON.stringify({ accountId: OWN }), status: "pending", attempts: 1 }
    expect(unsettled).toEqual({
      held: { secrets: [OWN_HELD, OFFER_HELD], offers: standing("checking") },
      state: before,
      told: [OWN],
      jobs: [{ ...kept, runAt: afterMs(30_000), lastError: "ERR_SQLITE_ERROR" }]
    })
    // The source was asked about the offered token both times, and never about the account's own in its place.
    expect(shown).toEqual([OTHER_TOKEN, OTHER_TOKEN])
    expect(held(desk)).toEqual({ secrets: [[`source.${OWN}.token`, OTHER_TOKEN]], offers: standing("accepted") })
    expect(stateOf(desk)).toEqual({ ...AS_CONNECTED, identity: SCRIPTED, check: { at: afterMs(30_000), error: null, answer: PASSED } })
    expect(desk.told).toEqual([OWN, OWN])
  })

  test("logs of a candidate's check that it was one, a code or a count, and neither secret nor anything the source said", async () => {
    const desk = withOwnAccount()
    desk.tracker.stream("comments")
    await check(desk)
    answeringByToken(desk, LACKING)
    offer(desk)
    await check(desk)
    answeringByToken(desk, (_secrets, passed) => ({ ...passed, identity: { ref: SCRIPTED.ref, name: "Priya Raman" } }))
    offer(desk)

    await check(desk)

    expect(desk.bench.logger.records).toEqual([
      checkedRecord({ problem: null, containers: 2 }),
      checkedRecord({ candidate: true, error: "other_identity" }),
      checkedRecord({ candidate: true, problem: null, containers: 2 })
    ])
    desk.bench.logger.assertNoContent(["Priya Raman", "linear:user", "issues:read", "team-quoll", "Quoll Works", TOKEN, OTHER_TOKEN])
  })
})

describe("takeCandidate", () => {
  test("takes the secrets offered for an account out of memory, and answers each under the name the account's own is held by", () => {
    const { seams } = withOwnAccount()
    seams.secrets.set(`candidate.${OWN}.token`, OTHER_TOKEN)
    seams.secrets.set(`candidate.${OTHER}.token`, "made-up-wombat-token")
    seams.secrets.set("openai.apiKey", "made-up-okapi-key")

    const taken = takeCandidate(seams.secrets, OWN)

    expect(taken).toEqual([[`source.${OWN}.token`, OTHER_TOKEN]])
    // The account's own secret, another account's offer and a model's key are what they were.
    expect(seams.secrets.names().map((name) => [name, seams.secrets.get(name)])).toEqual([
      [`source.${OWN}.token`, TOKEN],
      [`candidate.${OTHER}.token`, "made-up-wombat-token"],
      ["openai.apiKey", "made-up-okapi-key"]
    ])
  })

  test("takes nothing for an account nothing was offered for, and nothing a second time", () => {
    const { seams } = withOwnAccount()
    seams.secrets.set(`candidate.${OWN}.token`, OTHER_TOKEN)

    const taken = [takeCandidate(seams.secrets, OTHER), takeCandidate(seams.secrets, OWN), takeCandidate(seams.secrets, OWN)]

    expect(taken).toEqual([[], [[`source.${OWN}.token`, OTHER_TOKEN]], []])
    expect(seams.secrets.names()).toEqual([`source.${OWN}.token`])
  })
})
