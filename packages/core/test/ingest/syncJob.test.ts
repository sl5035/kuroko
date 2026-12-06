import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import * as errors from "../../src/connectors/errors"
import {
  AuthFailedError,
  CONNECTOR_ERROR_CODES,
  ConnectorError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import { failureCode } from "../../src/ingest/encoding"
import {
  createAccountStops,
  InvalidBatchError,
  isRead,
  LIMITED_WAIT_MS,
  LONGEST_PAUSE_MS,
  outcomeOfFailure,
  RUN_BATCHES,
  RUN_LIMIT_MS,
  UNAVAILABLE_SHOWN_FROM,
  UNAVAILABLE_WAITS_MS,
  type RunOutcome
} from "../../src/ingest/syncJob"
import { KurokoError } from "../../src/platform/errors"
import { HostNotAllowedError } from "../../src/platform/http"
import type { AccountCheck, AccountState, SourceAccount } from "../../src/store"
import { ACCOUNT, at, OTHER_ACCOUNT, START } from "./support"

// The moment a read failed at: what a limit's time is held against.
const NOW = START
const DAY = 86_400_000

/** One failure of each class that is an outcome of a run, with the kind of the outcome and the outcome whole. */
const FAILURES: [name: string, kind: RunOutcome["kind"], err: Error, outcome: RunOutcome][] = [
  ["AuthFailedError", "auth_failed", new AuthFailedError(), { kind: "auth_failed" }],
  ["ForbiddenError", "blocked", new ForbiddenError(), { kind: "blocked", code: "forbidden", path: null }],
  ["StreamGoneError", "blocked", new StreamGoneError(), { kind: "blocked", code: "stream_gone", path: null }],
  [
    "SchemaDriftError",
    "blocked",
    new SchemaDriftError("data.nodes.3.title"),
    { kind: "blocked", code: "schema_drift", path: "data.nodes.3.title" }
  ],
  ["UnavailableError", "unavailable", new UnavailableError(), { kind: "unavailable" }],
  // What an expired cursor comes to is the handler's to say, which alone knows where the run began: here it is the outcome of its name.
  ["CursorExpiredError", "cursor_expired", new CursorExpiredError(), { kind: "cursor_expired" }],
  ["SecretNotHeldError", "secret_not_held", new SecretNotHeldError("token"), { kind: "secret_not_held" }],
  ["RateLimitedError", "limited", new RateLimitedError(null), { kind: "limited", until: NOW + 60_000, resource: null }]
]

/** What is thrown in a run and is none of a source's own failures. */
const OTHERS: [what: string, thrown: unknown][] = [
  ["a TypeError", new TypeError("made up")],
  ["a source that has no connector", new RpcError("not_found", "no connector exists for that source; the sources are: fixture")],
  ["a host that is not allowed", new HostNotAllowedError("request to localhost:4010 refused: the host is not on the allow-list")],
  ["a batch that asks for a pause until no moment", new InvalidBatchError()],
  ["an AbortError", AbortSignal.abort().reason],
  // An outcome goes by the error's class: a code that reads like a connector's makes nothing a failure of the source.
  ["an error of the protocol under a connector's code", new RpcError("rate_limited", "made up")],
  ["an error of no class that carries a connector's code", Object.assign(new Error("made up"), { code: "unavailable" })],
  ["a text", "unavailable"],
  ["nothing", undefined]
]

// An account the core connected itself, with what it reads chosen.
const SET_UP: AccountState = { managed: true, configured: true, streams: ["issues"], identity: null, check: null }
const REFUSED: AccountCheck = { at: at(0), error: null, answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null } }
const OF_ANOTHER: AccountCheck = { at: at(0), error: "other_identity", answer: null }
const ACCOUNTS: [read: boolean, what: string, account: Pick<SourceAccount, "status"> | undefined, state: AccountState | undefined][] = [
  [true, "an account the core runs that is set up and connected", { status: "connected" }, SET_UP],
  [false, "one that is paused", { status: "paused" }, SET_UP],
  [false, "one on its way out", { status: "disconnected" }, SET_UP],
  [false, "one that is not set up", { status: "connected" }, { ...SET_UP, configured: false, streams: [] }],
  [false, "one that is not the core's", { status: "connected" }, { ...SET_UP, managed: false }],
  [false, "one that is not there", undefined, undefined],
  [false, "one whose row is not there, whatever is said of how it stands", undefined, SET_UP],
  [false, "one that is there with nothing said of how it stands", { status: "connected" }, undefined],
  [true, "one whose status is error", { status: "error" }, SET_UP],
  // What a check said is not looked at here: such an account's reads are queued all the same, and each run of one asks nothing.
  [true, "one whose credential the source refused", { status: "connected" }, { ...SET_UP, check: REFUSED }],
  [true, "one whose credential acts as somebody else", { status: "connected" }, { ...SET_UP, check: OF_ANOTHER }]
]

/** What a limit that names `retryAt` comes to, for a read that failed at NOW. */
function limitedBy(retryAt: number | null, resource: string | null = null): RunOutcome | undefined {
  return outcomeOfFailure(new RateLimitedError(retryAt, resource), NOW)
}

describe("the limits of a run", () => {
  test("are 5 batches and 20,000 ms, and the waits 60,000 ms, then 60,000, 300,000 and 1,800,000 ms", () => {
    expect(RUN_BATCHES).toBe(5)
    expect(RUN_LIMIT_MS).toBe(20_000)
    expect(LIMITED_WAIT_MS).toBe(60_000)
    expect(UNAVAILABLE_WAITS_MS).toEqual([60_000, 300_000, 1_800_000])
    expect(UNAVAILABLE_SHOWN_FROM).toBe(3)
    expect(LONGEST_PAUSE_MS).toBe(86_400_000)
  })
})

describe("outcomeOfFailure", () => {
  test.each(FAILURES)("takes %s as %s", (_name, _kind, err, outcome) => {
    expect(outcomeOfFailure(err, NOW)).toEqual(outcome)
  })

  // A class a connector throws that had no outcome would fail the job: nothing a source does may.
  test("has an outcome for each of the seven errors a connector throws, and for a secret that is not held", () => {
    const thrown = Object.values(errors).flatMap((exported) =>
      typeof exported === "function" && exported.prototype instanceof ConnectorError ? [exported.name] : []
    )

    expect(thrown).toHaveLength(CONNECTOR_ERROR_CODES.length)
    expect(FAILURES.map(([name]) => name).sort()).toEqual([...thrown, "SecretNotHeldError"].sort())
    expect(FAILURES.map(([, , err]) => err.name)).toEqual(FAILURES.map(([name]) => name))
  })

  test("a limit keeps a time 1 ms on and one 86,400,000 ms on, and waits 60,000 ms for one that is now, past, 86,400,001 ms on or not named", () => {
    const waited = { kind: "limited", until: NOW + 60_000, resource: null }

    expect(limitedBy(NOW + 1)).toEqual({ kind: "limited", until: NOW + 1, resource: null })
    expect(limitedBy(NOW + DAY)).toEqual({ kind: "limited", until: NOW + DAY, resource: null })
    expect(limitedBy(NOW)).toEqual(waited)
    expect(limitedBy(NOW - 1)).toEqual(waited)
    expect(limitedBy(NOW + DAY + 1)).toEqual(waited)
    expect(limitedBy(null)).toEqual(waited)
  })

  // A time a connector worked out of what a source sent may be no moment at all: it is stored as a time, so it must be one.
  test.each([Number.NaN, Infinity, -Infinity])("a limit waits 60,000 ms for a time of %d, which is no moment", (retryAt) => {
    expect(limitedBy(retryAt)).toEqual({ kind: "limited", until: NOW + 60_000, resource: null })
  })

  test("a limit keeps a budget's name of the plain form, and none other", () => {
    expect(limitedBy(null, "core")).toEqual({ kind: "limited", until: NOW + 60_000, resource: "core" })
    expect(limitedBy(NOW + 1, "search_2")).toEqual({ kind: "limited", until: NOW + 1, resource: "search_2" })
    expect(limitedBy(null, "Core")).toMatchObject({ resource: null })
    expect(limitedBy(null, "the launch codes")).toMatchObject({ resource: null })
    expect(limitedBy(null, "")).toMatchObject({ resource: null })
    expect(limitedBy(null)).toMatchObject({ resource: null })
  })

  test.each(OTHERS)("is no outcome for %s", (_what, thrown) => {
    expect(outcomeOfFailure(thrown, NOW)).toBeUndefined()
  })
})

describe("isRead", () => {
  test.each(ACCOUNTS)("is %s for %s", (read, _what, account, state) => {
    expect(isRead(account, state)).toBe(read)
  })
})

describe("createAccountStops", () => {
  test("hands out one signal until the account is stopped, and a new one after", () => {
    const stops = createAccountStops()

    const first = stops.signal(ACCOUNT)
    const again = stops.signal(ACCOUNT)
    stops.stop(ACCOUNT)
    const next = stops.signal(ACCOUNT)

    expect(again).toBe(first)
    expect(next).not.toBe(first)
    expect(stops.signal(ACCOUNT)).toBe(next)
  })

  test("a stop aborts the signal that was taken, and not one taken later", () => {
    const stops = createAccountStops()
    const taken = stops.signal(ACCOUNT)
    const before = taken.aborted

    stops.stop(ACCOUNT)
    const later = stops.signal(ACCOUNT)

    expect(before).toBe(false)
    expect(taken.aborted).toBe(true)
    expect(later.aborted).toBe(false)
  })

  test("stops one account and leaves another", () => {
    const stops = createAccountStops()
    const own = stops.signal(ACCOUNT)
    const other = stops.signal(OTHER_ACCOUNT)

    stops.stop(ACCOUNT)

    expect(own.aborted).toBe(true)
    expect(other.aborted).toBe(false)
    expect(stops.signal(OTHER_ACCOUNT)).toBe(other)
  })

  test("a stop of an account nobody holds does nothing", () => {
    const stops = createAccountStops()

    stops.stop(ACCOUNT)
    const taken = stops.signal(ACCOUNT)
    stops.stop(OTHER_ACCOUNT)

    expect(taken.aborted).toBe(false)
    expect(stops.signal(ACCOUNT)).toBe(taken)
  })

  // A core keeps one set for its reads and one for the checks of accounts on their way out: neither may call the other's off.
  test("a stop in one set leaves the signal another set handed out for the account", () => {
    const reads = createAccountStops()
    const checks = createAccountStops()
    const read = reads.signal(ACCOUNT)
    const check = checks.signal(ACCOUNT)

    checks.stop(ACCOUNT)

    expect(check.aborted).toBe(true)
    expect(read.aborted).toBe(false)
    expect(reads.signal(ACCOUNT)).toBe(read)
  })
})

describe("InvalidBatchError", () => {
  test("has a code that is none of a connector's, and says what is wrong in words of Kuroko's own", () => {
    const invalid = new InvalidBatchError()

    expect(invalid).toBeInstanceOf(KurokoError)
    expect(invalid).not.toBeInstanceOf(ConnectorError)
    expect(invalid.code).toBe("invalid_batch")
    expect(CONNECTOR_ERROR_CODES).not.toContain(invalid.code)
    expect(failureCode(invalid)).toBe("invalid_batch")
    expect(invalid.name).toBe("InvalidBatchError")
    expect(invalid.message).toBe("a batch's resumeAt is no moment of the form YYYY-MM-DDTHH:MM:SS.sssZ")
  })
})
