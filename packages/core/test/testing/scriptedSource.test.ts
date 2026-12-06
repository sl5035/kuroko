import { RpcError } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { Batch, CheckResult, Connector } from "../../src/connectors/contract"
import {
  AuthFailedError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import { CONNECTORS, createConnector, type ConnectorEntry } from "../../src/connectors/registry"
import type { RateProfile } from "../../src/platform/http"
import { createTestPlatform, type FakeClock, ScriptedSource, UnscriptedCallError } from "../../src/testing/index"
import { at, issue, NEVER, START } from "../ingest/support"

const TOKEN = "made-up-token"
const WINDOW = { end: at(60) }
const A = issue("a")
const B = issue("b", { createdAt: at(1) })
const C = issue("c", { createdAt: at(2) })

const REFUSED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
const UNDER_PERMITTED: CheckResult = {
  problem: "forbidden",
  identity: { ref: "linear:user:u-1", name: "Theo Brandt" },
  missing: ["read"],
  containers: [],
  expiresAt: at(600)
}

/** An account of a scripted source, as a test holds it. */
interface Account {
  connector: Connector
  /** The clock the connector waits on. */
  clock: FakeClock
  /** What the account holds, by slot. The test may change it at any time: the connector is answered from it as it then stands. */
  secrets: Record<string, string>
}

interface AccountOptions {
  containers?: string[]
  since?: string | null
  options?: unknown
  secrets?: Record<string, string>
  baseUrl?: string
}

/** Builds a connector of the source as the runtime does: through a registry that holds the source in the fixture's place. */
function connect(source: ScriptedSource, account: AccountOptions = {}): Account {
  const { containers = [], since = null, options = {}, secrets = { token: TOKEN }, baseUrl } = account
  const { files, http, sockets, clock, logger } = createTestPlatform()
  const connector = createConnector({ ...CONNECTORS, fixture: source.entry }, "fixture", {
    config: { containers, since, options },
    files,
    http,
    sockets,
    clock,
    logger,
    secret: (slot) => {
      const held = secrets[slot]
      return held === undefined ? Promise.reject(new SecretNotHeldError(slot)) : Promise.resolve(held)
    },
    baseUrl
  })
  return { connector, clock, secrets }
}

/** A read as it is being made: the batches so far, and `ended`, which resolves to what cut the read short or to undefined. */
function reading(batches: AsyncIterable<Batch>): { batches: Batch[]; ended: Promise<unknown> } {
  const read: Batch[] = []
  const all = async (): Promise<void> => {
    for await (const batch of batches) read.push(batch)
  }
  return { batches: read, ended: failureOf(all()) }
}

async function collect(batches: AsyncIterable<Batch>): Promise<Batch[]> {
  const collected: Batch[] = []
  for await (const batch of batches) collected.push(batch)
  return collected
}

/** What the promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

/** What the call throws, or undefined when it returns. */
function refusalOf(call: () => unknown): unknown {
  try {
    call()
  } catch (err) {
    return err
  }
  return undefined
}

describe("ScriptedSource, a sync", () => {
  test("yields what the stream was told to, each batch with the place after it as its cursor", async () => {
    const source = new ScriptedSource()
    const failures = [{ source: "linear", kind: "issue", objectId: "d", reason: "invalid_item" }]
    source.stream("issues").yields([A], { events: [B], failures, resumeAt: at(30) }, { events: [C] })
    const { connector } = connect(source)

    const batches = await collect(connector.sync("issues", null, WINDOW, NEVER))

    // Compared strictly: a step that names no time to resume at comes without the member, not with an empty one.
    expect(batches).toStrictEqual([
      { events: [A], cursor: 1, failures: [] },
      { events: [B], cursor: 2, failures, resumeAt: at(30) },
      { events: [C], cursor: 3, failures: [] }
    ])
  })

  test("yields a batch as the test wrote it, whatever the window, the account's since and the source's own name say", async () => {
    const source = new ScriptedSource({ source: "github" })
    source.stream("issues").yields([A, B])
    const { connector } = connect(source, { since: at(90) })

    const batches = await collect(connector.sync("issues", null, { end: at(-60) }, NEVER))

    expect(batches).toEqual([{ events: [A, B], cursor: 1, failures: [] }])
    expect(batches[0]?.events[0]).toBe(A)
    expect(A).toMatchObject({ source: "linear", via: "poll", occurredAt: at(0) })
  })

  test("goes on after the steps a cursor counts, and yields nothing from a cursor at the last step or past it", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], [B], [C])
    const { connector } = connect(source)

    expect(await collect(connector.sync("issues", 2, WINDOW, NEVER))).toEqual([{ events: [C], cursor: 3, failures: [] }])
    expect(await collect(connector.sync("issues", 3, WINDOW, NEVER))).toEqual([])
    expect(await collect(connector.sync("issues", 99, WINDOW, NEVER))).toEqual([])
  })

  // Each cursor stands in a row of its own: a row is spread, so a bare [2] would be handed in as the count 2.
  test.each([["what"], [-1], [1.5], [{ page: 1 }], [[2]]])(
    "reads from the first step for the cursor %j, which is no count of steps",
    async (cursor) => {
      const source = new ScriptedSource()
      source.stream("issues").yields([A], [B], [C])
      const { connector } = connect(source)

      const batches = await collect(connector.sync("issues", cursor, WINDOW, NEVER))

      expect(batches.map((batch) => batch.cursor)).toEqual([1, 2, 3])
      expect(batches.flatMap((batch) => batch.events)).toEqual([A, B, C])
    }
  )

  test("yields a step added after an earlier read ended, to a read that goes on from that read's cursor", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], [B])
    const { connector } = connect(source)

    const first = await collect(connector.sync("issues", null, WINDOW, NEVER))
    source.stream("issues").yields([C])
    const second = await collect(connector.sync("issues", first.at(-1)?.cursor ?? null, WINDOW, NEVER))

    expect(first.map((batch) => batch.cursor)).toEqual([1, 2])
    expect(second).toEqual([{ events: [C], cursor: 3, failures: [] }])
  })

  test("yields a step added while a read is under way, to that very read", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], { pauseMs: 1_000 })
    const { connector, clock } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    source.stream("issues").yields([B])
    clock.advance(1_000)

    expect(await read.ended).toBeUndefined()
    expect(read.batches).toEqual([
      { events: [A], cursor: 1, failures: [] },
      { events: [B], cursor: 3, failures: [] }
    ])
  })

  test("throws a failure once, in mid-stream, and passes over it afterwards", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(START + 90_000)
    source.stream("issues").yields([A], { fail: limited }, [B])
    const { connector } = connect(source)

    const first = reading(connector.sync("issues", null, WINDOW, NEVER))

    expect(await first.ended).toBe(limited)
    expect(first.batches).toEqual([{ events: [A], cursor: 1, failures: [] }])
    // The batch after a failure that was passed over keeps the cursor of its own place.
    expect(await collect(connector.sync("issues", 1, WINDOW, NEVER))).toEqual([{ events: [B], cursor: 3, failures: [] }])
  })

  test("throws a failure with times: 2 for two reads and lets the third pass, and one with times: Infinity for every read", async () => {
    const source = new ScriptedSource()
    const down = new UnavailableError()
    const gone = new StreamGoneError()
    source.stream("issues").yields({ fail: down, times: 2 }, [A])
    source.stream("comments").yields({ fail: gone, times: Infinity }, [B])
    const { connector } = connect(source)
    const failureOfReading = (stream: string): Promise<unknown> => failureOf(collect(connector.sync(stream, null, WINDOW, NEVER)))

    expect(await failureOfReading("issues")).toBe(down)
    expect(await failureOfReading("issues")).toBe(down)
    expect(await failureOfReading("issues")).toBeUndefined()
    for (let read = 1; read <= 4; read++) expect(await failureOfReading("comments")).toBe(gone)
  })

  test("spends a failure for the source, whichever of its connectors met it", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").yields({ fail: limited }, [A])
    const [first, second] = [connect(source).connector, connect(source).connector]

    expect(await failureOf(collect(first.sync("issues", null, WINDOW, NEVER)))).toBe(limited)
    // What two accounts that chose the same stream see: the failure went to whichever read first.
    expect(await collect(second.sync("issues", null, WINDOW, NEVER))).toEqual([{ events: [A], cursor: 2, failures: [] }])
  })

  test.each([
    ["a refused credential", new AuthFailedError(), { code: "auth_failed" }],
    ["a missing permission", new ForbiddenError(), { code: "forbidden" }],
    ["a limit that names a time", new RateLimitedError(START + 90_000), { code: "rate_limited", retryAt: START + 90_000 }],
    ["a limit that names none", new RateLimitedError(null), { code: "rate_limited", retryAt: null }],
    ["a source that does not answer", new UnavailableError(), { code: "unavailable" }],
    ["a cursor the source no longer takes", new CursorExpiredError(), { code: "cursor_expired" }],
    [
      "a reply that fits no schema",
      new SchemaDriftError("issues.nodes.0.updatedAt"),
      { code: "schema_drift", path: "issues.nodes.0.updatedAt" }
    ],
    ["a stream that is gone", new StreamGoneError(), { code: "stream_gone" }],
    ["a secret that is not held", new SecretNotHeldError("token"), { code: "secret_not_held", slot: "token" }]
  ])("rejects a read with the very error a step holds, unchanged: %s", async (_name, error, kept) => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], { fail: error })
    const { connector } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))

    expect(await read.ended).toBe(error)
    expect(error).toMatchObject(kept)
    expect(read.batches).toHaveLength(1)
  })

  test("holds a read at a pause until the test has moved the connector's clock past it, and not a millisecond sooner", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields({ pauseMs: 2_500 }, [A])
    const { connector, clock } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const duringThePause = read.batches.length
    clock.advance(1)

    expect(await read.ended).toBeUndefined()
    expect(duringThePause).toBe(0)
    expect(read.batches).toEqual([{ events: [A], cursor: 2, failures: [] }])
  })

  test("waits a pause again at every read that reaches it", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields({ pauseMs: 2_500 }, [A])
    const { connector, clock } = connect(source)
    const first = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_500)
    await first.ended

    const second = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const duringThePause = second.batches.length
    clock.advance(1)

    expect(await second.ended).toBeUndefined()
    expect([first.batches.length, duringThePause, second.batches.length]).toEqual([1, 0, 1])
  })

  test("ends a read that is called off with the signal's own reason, inside a pause and before its first step", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], { pauseMs: 2_500 }, [B])
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was paused")

    const underWay = reading(connector.sync("issues", null, WINDOW, caller.signal))
    await clock.turn()
    caller.abort(reason)
    const calledOffBefore = reading(connector.sync("issues", null, WINDOW, AbortSignal.abort(reason)))

    expect(await underWay.ended).toBe(reason)
    expect(underWay.batches).toEqual([{ events: [A], cursor: 1, failures: [] }])
    expect(await calledOffBefore.ended).toBe(reason)
    expect(calledOffBefore.batches).toEqual([])
  })

  test("looks at its signal before each step: a read that is called off between two batches yields no other", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], [B])
    const { connector } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was removed")

    const batches = connector.sync("issues", null, WINDOW, caller.signal)[Symbol.asyncIterator]()
    const first = await batches.next()
    caller.abort(reason)

    await expect(batches.next()).rejects.toBe(reason)
    expect(first).toEqual({ done: false, value: { events: [A], cursor: 1, failures: [] } })
  })

  test("rejects the read of a stream nobody scripted when it is first read, from whichever cursor", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A])
    const { connector } = connect(source)

    const called = connector.sync("comments", null, WINDOW, NEVER)
    const failure = await failureOf(collect(called))

    expect(failure).toBeInstanceOf(UnscriptedCallError)
    expect(failure).toMatchObject({ name: "UnscriptedCallError", message: "no stream of that name is scripted" })
    expect(await failureOf(collect(connector.sync("comments", 1, WINDOW, NEVER)))).toBeInstanceOf(UnscriptedCallError)
  })

  test("reads a stream that was scripted only after the call, as the script stands when the read begins", async () => {
    const source = new ScriptedSource()
    const { connector } = connect(source)

    const called = connector.sync("issues", null, WINDOW, NEVER)
    source.stream("issues").yields([A])

    expect(await collect(called)).toEqual([{ events: [A], cursor: 1, failures: [] }])
  })
})

describe("ScriptedSource, a check", () => {
  test("passes until told otherwise, as one made-up person who is offered every scripted stream", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues")
    source.stream("comments")
    const { connector } = connect(source)

    expect(await connector.check(NEVER)).toEqual({
      problem: null,
      identity: { ref: "linear:user:scripted", name: "Scripted Person" },
      missing: [],
      containers: [
        { id: "issues", name: "issues", visibility: "public" },
        { id: "comments", name: "comments", visibility: "public" }
      ],
      expiresAt: null
    })
  })

  test("answers what it was last told to, from then on", async () => {
    const source = new ScriptedSource()
    const { connector } = connect(source)

    source.checks(REFUSED)
    const refused = [await connector.check(NEVER), await connector.check(NEVER)]
    source.checks(UNDER_PERMITTED)

    expect(refused).toEqual([REFUSED, REFUSED])
    expect(await connector.check(NEVER)).toEqual(UNDER_PERMITTED)
  })

  test("rejects with the very error it was given, at every call", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checks(down)
    const { connector } = connect(source)

    await expect(connector.check(NEVER)).rejects.toBe(down)
    await expect(connector.check(NEVER)).rejects.toBe(down)
  })

  test("answers by the account's secrets, through a function of them and of the answer that passes", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues")
    const other = { ref: "linear:user:u-2", name: "Priya Raman" }
    const down = new UnavailableError()
    const handed: unknown[] = []
    source.checks((secrets, passed) => {
      handed.push(secrets)
      if (secrets.token === "tok-c") return down
      return secrets.token === "tok-b" ? { ...passed, identity: other } : passed
    })
    const holding = (token: string): Connector => connect(source, { secrets: { token } }).connector

    expect(await holding("tok-a").check(NEVER)).toMatchObject({
      identity: { ref: "linear:user:scripted", name: "Scripted Person" },
      containers: [{ id: "issues", name: "issues", visibility: "public" }]
    })
    expect(await holding("tok-b").check(NEVER)).toMatchObject({ problem: null, identity: other })
    await expect(holding("tok-c").check(NEVER)).rejects.toBe(down)
    expect(handed).toEqual([{ token: "tok-a" }, { token: "tok-b" }, { token: "tok-c" }])
  })

  test("never answers a check whose signal was aborted before: it ends with the signal's own reason", async () => {
    const source = new ScriptedSource().checks(REFUSED)
    const { connector } = connect(source)
    const reason = new Error("the account was removed")

    await expect(connector.check(AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(source.calls).toHaveLength(1)
  })
})

describe("ScriptedSource", () => {
  test("keeps one script for each stream, made when the stream is first asked for", () => {
    const source = new ScriptedSource()

    const issues = source.stream("issues").yields([A]).yields({ pauseMs: 400 }, [B])

    expect(source.stream("issues")).toBe(issues)
    expect(issues.syncSteps).toEqual([[A], { pauseMs: 400 }, [B]])
    expect(source.stream("comments").syncSteps).toEqual([])
  })

  test("asks for the account's secret before every read, and passes on what that rejects with", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A])
    const { connector, secrets } = connect(source, { containers: ["issues"], secrets: {} })

    const read = await failureOf(collect(connector.sync("issues", null, WINDOW, NEVER)))
    const check = await failureOf(connector.check(NEVER))

    expect(read).toBeInstanceOf(SecretNotHeldError)
    expect(read).toMatchObject({ code: "secret_not_held", slot: "token" })
    expect(check).toBeInstanceOf(SecretNotHeldError)
    expect(source.calls.map((call) => call.method)).toEqual(["sync", "check"])
    // No request is made for an account's streams, so they are named without a secret.
    expect(await connector.streams()).toEqual(["issues"])
    secrets.token = TOKEN
    expect(await collect(connector.sync("issues", null, WINDOW, NEVER))).toEqual([{ events: [A], cursor: 1, failures: [] }])
    expect(await connector.check(NEVER)).toMatchObject({ problem: null })
  })

  test("asks for the secret before it looks at its script or at its signal: a read without one spends no failure", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").yields({ fail: limited }, [A])
    const { connector, secrets } = connect(source, { secrets: {} })
    const calledOff = AbortSignal.abort(new Error("the account was paused"))

    const failures = [
      await failureOf(collect(connector.sync("issues", null, WINDOW, calledOff))),
      await failureOf(collect(connector.sync("comments", null, WINDOW, NEVER))),
      await failureOf(connector.check(calledOff))
    ]
    secrets.token = TOKEN

    expect(failures.map((failure) => failure instanceof SecretNotHeldError)).toEqual([true, true, true])
    expect(await failureOf(collect(connector.sync("issues", null, WINDOW, NEVER)))).toBe(limited)
  })

  test("offers a connector the scripted streams its account chose, in the script's order", async () => {
    const source = new ScriptedSource()
    source.stream("issues")
    source.stream("comments")

    expect(await connect(source, { containers: ["issues", "gone"] }).connector.streams()).toEqual(["issues"])
    expect(await connect(source, { containers: ["comments", "issues"] }).connector.streams()).toEqual(["issues", "comments"])
    expect(await connect(source, { containers: [] }).connector.streams()).toEqual([])
  })

  test("keeps every call with what it was handed, in the order of the calls, the unscripted ones too", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([A], [B])
    const { connector } = connect(source, { containers: ["issues"] })
    const [checked, read] = [new AbortController().signal, new AbortController().signal]

    await connector.check(checked)
    await connector.streams()
    await collect(connector.sync("issues", 1, WINDOW, read))
    await failureOf(collect(connector.sync("comments", null, { end: at(90) }, NEVER)))

    expect(source.calls).toEqual([
      { method: "check", signal: checked },
      { method: "streams" },
      { method: "sync", stream: "issues", cursor: 1, window: WINDOW, signal: read },
      { method: "sync", stream: "comments", cursor: null, window: { end: at(90) }, signal: NEVER }
    ])
    // Held to identity apart: how a deep comparison tells one signal from another is the test runner's own affair.
    const signals = source.calls.map((call) => (call.method === "streams" ? undefined : call.signal))
    expect(signals[0]).toBe(checked)
    expect(signals[2]).toBe(read)
    expect(signals[3]).toBe(NEVER)
  })

  test("keeps what each connector was built from, in order", () => {
    const source = new ScriptedSource()

    connect(source, { containers: ["issues"], baseUrl: "http://localhost:4010" })
    connect(source)

    expect(source.builds).toStrictEqual([
      { config: { containers: ["issues"], since: null, options: {} }, baseUrl: "http://localhost:4010" },
      { config: { containers: [], since: null, options: {} }, baseUrl: undefined }
    ])
  })

  test("takes no option of an account: a configuration that sets one is refused, and no connector is built", () => {
    const source = new ScriptedSource()

    const refusal = refusalOf(() => connect(source, { options: { depth: 2 } }))

    expect(refusal).toBeInstanceOf(RpcError)
    expect(refusal).toMatchObject({
      code: "invalid_params",
      message: "the fixture connector's config is invalid: options: unrecognized_keys"
    })
    expect(source.builds).toEqual([])
  })

  test("says of itself that it resumes, upserts, is not pushed and lists nothing, unless told otherwise", () => {
    const plain = connect(new ScriptedSource()).connector
    const told = connect(new ScriptedSource({ source: "linear", capabilities: { pollSeconds: 120 } })).connector

    expect(plain.source).toBe("scripted")
    expect(plain.capabilities).toEqual({ incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 })
    expect(told.source).toBe("linear")
    expect(told.capabilities).toEqual({ incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 120 })
    expect(plain.subscribe).toBeUndefined()
  })

  test("declares no host and no rate profile beside its connector, unless given them", () => {
    const rateProfile: RateProfile = {
      budgets: [{ resource: null, remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
      resourceHeader: "x-ratelimit-resource",
      resetUnit: "seconds",
      limitedUntilReset: true
    }

    const plain = new ScriptedSource().entry
    const told = new ScriptedSource({ hosts: ["api.example.test"], rateProfile }).entry

    expect([plain.hosts, plain.rateProfile]).toEqual([[], null])
    expect(told.hosts).toEqual(["api.example.test"])
    expect(told.rateProfile).toBe(rateProfile)
  })

  test("has an entry that fits the fixture's place in a registry", () => {
    expectTypeOf(new ScriptedSource().entry).toEqualTypeOf<ConnectorEntry<"fixture">>()
  })
})
