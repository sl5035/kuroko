import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../src/connectors/contract"
import { RateLimitedError, SchemaDriftError, UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS } from "../../src/connectors/registry"
import { CHECK_JOB, checkHandlers, checkRequest, OTHER_IDENTITY, type CheckSeams } from "../../src/ingest/check"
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
import { createTestPlatform, ScriptedSource } from "../../src/testing/index"
import { afterMs, at, MINUTE, openBench, rows, type Bench } from "./support"

// Two ids of the form a core draws for the accounts it connects: a source's secret is named after such an id.
const OWN = "01JE0ACCT0000000000000000A"
const OTHER = "01JE0ACCT0000000000000000B"
const TOKEN = "made-up-quoll-token"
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
 * held. The job's clock and log are the bench's.
 */
function withOwnAccount(stored: Partial<SourceAccount> = {}): Desk {
  const bench = openBench()
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  const told: string[] = []
  const seams: CheckSeams = {
    ...createTestPlatform({ clock: bench.clock, logger: bench.logger }),
    db: bench.db,
    connectors: { ...CONNECTORS, fixture: tracker.entry },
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

/** The record the job writes of a check, with what it says of the outcome. */
function checkedRecord(outcome: Record<string, string | number | null>) {
  return { level: "info", scope: "sources", event: "checked", fields: { accountId: OWN, ...outcome } }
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
    ["whose source has no connector", { source: "slack" }, "not_found"],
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
